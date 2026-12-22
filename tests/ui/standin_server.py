"""UI test server: the real app, but the AI model is swapped for a stand-in
that stamps "UI TEST STAND-IN - NOT AI" on the photo. It exists only for the
browser test in this folder: the shop itself has no way to pick it.

    .venv\\Scripts\\python.exe tests\\ui\\standin_server.py 8781
"""
import sys
import tempfile
import time
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT))

import uvicorn  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

from backend.main import app  # noqa: E402
from backend.tryon.garments import CatalogPhotos  # noqa: E402
from backend.tryon.jobs import JobStore  # noqa: E402
from backend.tryon.providers import Provider, ProviderError  # noqa: E402
from backend.tryon.service import TryOnService, get_service  # noqa: E402


class StandIn(Provider):
    remote = True
    licence = "UI test only."
    cost = "Free (UI test)."

    def __init__(self, id, label, fail=False, ready=True):
        self.id, self.label, self.fail, self.ready = id, label, fail, ready

    def where(self):
        return "UI test only: nothing leaves this computer."

    def readiness(self):
        return ({"ready": True, "reason": "UI test stand-in."} if self.ready
                else {"ready": False, "reason": "Add FASHN_API_KEY to .env to use this. "
                                                "It is paid: about US$0.075 per photo."})

    def generate(self, request, progress):
        progress.report("Waiting for a free GPU", 2, 12.0)
        for _ in range(15):
            progress.check()
            time.sleep(0.1)
        progress.report("The AI model is generating your photo")
        for _ in range(15):
            progress.check()
            time.sleep(0.1)
        if self.fail:
            raise ProviderError("Stand-in failure for the UI test.", "provider_error")
        image = Image.open(request.person).convert("RGB")
        garment = Image.open(request.garment).convert("RGB")
        garment.thumbnail((image.width // 3, image.height // 3))
        image.paste(garment, (image.width - garment.width - 10, image.height - garment.height - 10))
        draw = ImageDraw.Draw(image)
        draw.rectangle((0, 0, image.width, 46), fill=(200, 30, 30))
        draw.text((12, 14), "UI TEST STAND-IN - NOT AI", fill=(255, 255, 255))
        return image


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8781
    providers = {p.id: p for p in [
        StandIn("stand-in", "UI test stand-in (not a model)"),
        StandIn("stand-in-fail", "UI test stand-in that fails", fail=True),
        StandIn("not-ready", "Paid API without a key", ready=False),
    ]}
    store = JobStore(Path(tempfile.mkdtemp(prefix="tryon-ui-")), workers=1, waiting=2, timeout=30)
    service = TryOnService(providers, "stand-in", store, CatalogPhotos())
    app.dependency_overrides[get_service] = lambda: service
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
