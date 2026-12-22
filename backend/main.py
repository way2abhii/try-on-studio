"""Web server: serves the shop page and the JSON API."""
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, File, Form, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import agent, catalog, config, sizing
from .tryon import garments, images as tryon_images, service as tryon_service
from .tryon.jobs import Busy
from .tryon.service import TryOnService, get_service


@asynccontextmanager
async def lifespan(app):
    yield
    tryon_service.shutdown()        # delete every try-on photo when the server stops


app = FastAPI(title="TryOn Studio", lifespan=lifespan)
FRONTEND = Path(__file__).resolve().parent.parent / "frontend"


@app.middleware("http")
async def check_for_changes(request, call_next):
    """Tell browsers to ask for a newer copy of page files before using a saved
    one, so an edited CSS or JS file shows up without a hard refresh."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    elif request.url.path.startswith("/api/tryon/"):
        response.headers["Cache-Control"] = "no-store"     # never keep copies of photos
    return response


class SizeRequest(BaseModel):
    product_id: str
    chest_cm: float
    fit: Literal["slim", "regular", "loose"] = "regular"
    shoulder_cm: float | None = None


class Turn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=2000)


class ChatRequest(BaseModel):
    product_id: str
    message: str = Field(min_length=1, max_length=500)
    history: list[Turn] = Field(default_factory=list, max_length=20)


def _product_or_404(product_id: str) -> dict:
    product = catalog.get_product(product_id)
    if product is None:
        raise HTTPException(404, "Unknown product")
    return product


@app.get("/api/products")
def products():
    return [{**p, "ai_category": garments.ai_category(p)} for p in catalog.list_products()]


@app.post("/api/recommend-size")
def recommend(req: SizeRequest):
    try:
        return sizing.recommend_size(_product_or_404(req.product_id), req.chest_cm,
                                     req.fit, req.shoulder_cm)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@app.post("/api/chat")
def chat(req: ChatRequest):
    _product_or_404(req.product_id)
    return agent.chat(req.message, [t.model_dump() for t in req.history],
                      req.product_id, config.llm_settings())


# ------------------------------------------------------------ AI try-on
# The model itself runs elsewhere (see backend/tryon/providers.py).

@app.get("/api/health")
def health(service: TryOnService = Depends(get_service)):
    provider = service.choose(None)
    return {"status": "ok", "tryon": {"provider": provider.id, **provider.readiness()}}


@app.get("/api/tryon/capabilities")
def tryon_capabilities(service: TryOnService = Depends(get_service)):
    return service.capabilities()


def _read_photo(upload: UploadFile, what: str):
    # Read at most one byte past the limit, so a huge upload is not held in memory.
    return tryon_images.load_photo(upload.file.read(tryon_images.MAX_BYTES + 1), what)


@app.post("/api/tryon/generate", status_code=202)
def tryon_generate(
    person: UploadFile = File(..., description="A photo of the shopper"),
    garment: UploadFile | None = File(None, description="A garment photo; or give product_id"),
    product_id: str | None = Form(None),
    category: Literal["tops", "bottoms", "one-pieces"] | None = Form(None),
    photo_type: Literal["flat-lay", "model"] = Form("flat-lay"),
    provider: str | None = Form(None),
    consent: bool = Form(False),
    seed: int | None = Form(None, ge=0, le=2**31 - 1),
    service: TryOnService = Depends(get_service),
):
    try:
        chosen = service.choose(provider)
    except KeyError:
        raise HTTPException(422, "Unknown AI model.") from None
    status = chosen.readiness()
    if not status["ready"]:
        raise HTTPException(503, f"{chosen.label} is not available: {status['reason']}")
    if chosen.remote and not consent:
        raise HTTPException(400, "Please agree to send the two photos first. "
                                 + chosen.where())
    product = _product_or_404(product_id) if product_id else None
    if product is not None:
        if garments.ai_category(product) is None:
            raise HTTPException(422, "AI try-on works for tops, bottoms and dresses, "
                                     "not for this product.")
        category = category or garments.ai_category(product)
    category = category or "tops"
    if category not in chosen.categories:
        raise HTTPException(422, f"{chosen.label} cannot try on {category}.")
    try:
        person_photo = _read_photo(person, "photo of you")
        if garment is not None:
            garment_photo = _read_photo(garment, "garment photo")
        elif product is not None:
            data = service.photos.get(product)
            if data is None:
                raise HTTPException(422, "This product has no photo. Send its picture as "
                                         "the garment photo.")
            garment_photo = tryon_images.load_photo(data, "product photo")
        else:
            raise HTTPException(422, "Add a garment photo or choose a product.")
    except tryon_images.ImageProblem as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except garments.GarmentProblem as exc:
        raise HTTPException(502, str(exc)) from None
    try:
        job = service.store.create(chosen, person_photo, garment_photo, category, photo_type,
                                   seed if seed is not None else secrets.randbelow(2**31))
    except Busy:
        raise HTTPException(429, "Busy making other photos. Please try again in a minute.") \
            from None
    return service.store.view(job)


def _job_or_404(service: TryOnService, job_id: str):
    job = service.store.get(job_id)
    if job is None:
        raise HTTPException(404, "This try-on was not found. It may have been deleted.")
    return job


@app.get("/api/tryon/jobs/{job_id}")
def tryon_job(job_id: str, service: TryOnService = Depends(get_service)):
    return service.store.view(_job_or_404(service, job_id))


@app.post("/api/tryon/jobs/{job_id}/cancel")
def tryon_cancel(job_id: str, service: TryOnService = Depends(get_service)):
    job = _job_or_404(service, job_id)
    if job.status in ("completed", "failed"):
        raise HTTPException(409, "This try-on has already finished.")
    return service.store.view(service.store.cancel(job_id))


@app.delete("/api/tryon/jobs/{job_id}", status_code=204)
def tryon_delete(job_id: str, service: TryOnService = Depends(get_service)):
    if not service.store.delete(job_id):
        raise HTTPException(404, "This try-on was not found. It may have been deleted.")
    return Response(status_code=204)


@app.get("/api/tryon/jobs/{job_id}/result")
def tryon_result(job_id: str, download: bool = False,
                 service: TryOnService = Depends(get_service)):
    job = _job_or_404(service, job_id)
    if job.status != "completed" or not job.result.exists():
        raise HTTPException(409, "The photo is not ready.")
    return FileResponse(job.result, media_type="image/png", filename="tryon-result.png",
                        content_disposition_type="attachment" if download else "inline")


app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")
