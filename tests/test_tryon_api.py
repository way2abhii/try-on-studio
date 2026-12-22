"""API tests for AI try-on. The model is a stand-in that paints a plain square,
so these tests prove the web addresses, checks and job flow. They do not prove
that a real model makes realistic clothing (see tests/smoke_real_tryon.py)."""
import io
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.main import app
from backend.tryon.garments import CatalogPhotos
from backend.tryon.jobs import JobStore
from backend.tryon.providers import Provider, ProviderError
from backend.tryon.service import TryOnService, get_service

client = TestClient(app)


class StandIn(Provider):
    label = "Test stand-in, not a model"

    def __init__(self, id="stand-in", ready=True, behaviour=None, remote=True):
        self.id, self.ready, self.remote = id, ready, remote
        self.behaviour = behaviour or (lambda request, progress: square((0, 200, 0)))
        self.requests = []

    def where(self):
        return "Sent to the test stand-in."

    def readiness(self):
        return ({"ready": True, "reason": "test"} if self.ready
                else {"ready": False, "reason": "Add TEST_API_KEY to .env."})

    def generate(self, request, progress):
        self.requests.append(request)
        return self.behaviour(request, progress)


def square(color=(120, 80, 40), size=(400, 600)):
    return Image.new("RGB", size, color)


def png_bytes(image=None, fmt="PNG"):
    out = io.BytesIO()
    (image or square()).save(out, format=fmt)
    return out.getvalue()


@pytest.fixture
def setup(tmp_path):
    fetched = []

    def catalog_photo(request):
        fetched.append(str(request.url))
        return httpx.Response(200, content=png_bytes(square((5, 5, 5), (500, 500)), "WEBP"))

    providers = {"stand-in": StandIn(), "offline": StandIn("offline", ready=False)}
    store = JobStore(tmp_path / "jobs", workers=1, waiting=0, timeout=5)
    photos = CatalogPhotos(httpx.Client(transport=httpx.MockTransport(catalog_photo)))
    service = TryOnService(providers, "stand-in", store, photos)
    app.dependency_overrides[get_service] = lambda: service
    yield service, fetched
    app.dependency_overrides.clear()
    store.shutdown()


def generate(files=None, **form):
    files = files if files is not None else {
        "person": ("me.jpg", png_bytes(fmt="JPEG"), "image/jpeg"),
        "garment": ("shirt.png", png_bytes(square((0, 0, 255))), "image/png")}
    form.setdefault("consent", "true")
    return client.post("/api/tryon/generate", files=files, data=form)


def wait(job_id, statuses=("completed", "failed", "cancelled")):
    for _ in range(500):
        body = client.get(f"/api/tryon/jobs/{job_id}").json()
        if body["status"] in statuses:
            return body
        time.sleep(0.01)
    raise AssertionError(body)


def test_full_flow_from_upload_to_deletion(setup):
    response = generate()
    assert response.status_code == 202
    job = response.json()
    assert job["status"] in ("queued", "preparing", "processing") and job["model"]
    assert response.headers["cache-control"] == "no-store"
    done = wait(job["id"])
    assert done["status"] == "completed" and done["error"] is None
    picture = client.get(done["result_url"])
    assert picture.status_code == 200
    assert picture.headers["content-type"] == "image/png"
    assert picture.headers["cache-control"] == "no-store"
    assert Image.open(io.BytesIO(picture.content)).getpixel((1, 1)) == (0, 200, 0)
    download = client.get(done["result_url"] + "?download=true")
    assert download.headers["content-disposition"].startswith("attachment")
    assert client.delete(f"/api/tryon/jobs/{job['id']}").status_code == 204
    assert client.get(f"/api/tryon/jobs/{job['id']}").status_code == 404
    assert client.get(done["result_url"]).status_code == 404


def test_photos_are_not_sent_without_consent(setup):
    service, _ = setup
    response = generate(consent="false")
    assert response.status_code == 400
    assert "Sent to the test stand-in." in response.json()["detail"]
    assert service.providers["stand-in"].requests == []


def test_bad_uploads_are_refused(setup):
    text = {"person": ("me.png", b"not a picture", "image/png"),
            "garment": ("g.png", png_bytes(), "image/png")}
    response = generate(text)
    assert response.status_code == 422 and "photo of you" in response.json()["detail"]
    tiny = {"person": ("me.png", png_bytes(square(size=(100, 100))), "image/png"),
            "garment": ("g.png", png_bytes(), "image/png")}
    assert "too small" in generate(tiny).json()["detail"]
    huge = {"person": ("me.png", b"\0" * (10 * 1024 * 1024 + 10), "image/png"),
            "garment": ("g.png", png_bytes(), "image/png")}
    assert generate(huge).status_code == 413
    no_person = {"garment": ("g.png", png_bytes(), "image/png")}
    assert generate(no_person).status_code == 422
    no_garment = {"person": ("me.png", png_bytes(), "image/png")}
    assert "garment photo or choose a product" in generate(no_garment).json()["detail"]


def test_catalog_products_supply_their_own_photo(setup):
    service, fetched = setup
    person = {"person": ("me.png", png_bytes(), "image/png")}
    job = generate(person, product_id="gray-dress").json()
    assert wait(job["id"])["status"] == "completed"
    assert fetched[0].endswith("/gray-dress/1.webp")       # the large photo
    request = service.providers["stand-in"].requests[0]
    assert request.category == "one-pieces"                # a dress


def test_products_the_ai_cannot_wear_are_refused(setup):
    person = {"person": ("me.png", png_bytes(), "image/png")}
    response = generate(person, product_id="sneaker-a")
    assert response.status_code == 422 and "not for this product" in response.json()["detail"]
    # A drawn product has no photo, so the page must send its picture.
    response = generate(person, product_id="blue-oxford")
    assert response.status_code == 422 and "no photo" in response.json()["detail"]
    assert generate(person, product_id="no-such-thing").status_code == 404


def test_missing_credentials_are_reported_not_hidden(setup):
    response = generate(provider="offline")
    assert response.status_code == 503
    assert "TEST_API_KEY" in response.json()["detail"]
    assert generate(provider="made-up").status_code == 422


def test_a_busy_server_says_so(setup):
    service, _ = setup
    import threading
    gate = threading.Event()
    service.providers["stand-in"].behaviour = lambda r, p: (gate.wait(2), square())[1]
    first = generate()
    assert first.status_code == 202
    second = generate()
    assert second.status_code == 429
    gate.set()
    wait(first.json()["id"])


def test_cancel_and_failure_states(setup):
    service, _ = setup
    import threading
    started = threading.Event()

    def slow(request, progress):
        started.set()
        while True:
            progress.check()
            time.sleep(0.01)

    service.providers["stand-in"].behaviour = slow
    job = generate().json()
    assert started.wait(2)
    assert client.post(f"/api/tryon/jobs/{job['id']}/cancel").json()["status"] == "cancelled"
    assert client.get(f"/api/tryon/jobs/{job['id']}/result").status_code == 409

    def broken(request, progress):
        raise ProviderError("The demo is asleep.", "unreachable")

    service.providers["stand-in"].behaviour = broken
    failed = wait(generate().json()["id"])
    assert failed["status"] == "failed"
    assert failed["error"] == {"code": "unreachable", "message": "The demo is asleep."}
    assert client.post(f"/api/tryon/jobs/{failed['id']}/cancel").status_code == 409


def test_capabilities_and_health(setup):
    body = client.get("/api/tryon/capabilities").json()
    assert body["default_provider"] == "stand-in"
    offline = next(p for p in body["providers"] if p["id"] == "offline")
    assert offline["ready"] is False and "TEST_API_KEY" in offline["reason"]
    assert body["modes"]["live_ai"]["available"] is False
    assert body["privacy"]["consent_required_for_remote"] is True
    assert client.get("/api/health").json() == {
        "status": "ok", "tryon": {"provider": "stand-in", "ready": True, "reason": "test"}}


def test_products_say_which_ones_the_ai_can_wear():
    products = {p["id"]: p for p in client.get("/api/products").json()}
    assert products["blue-oxford"]["ai_category"] == "tops"
    assert products["gray-dress"]["ai_category"] == "one-pieces"
    assert products["sneaker-a"]["ai_category"] is None
