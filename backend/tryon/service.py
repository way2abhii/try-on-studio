"""Puts the AI try-on parts together, using the settings in .env.
Every setting is described in docs/AI_TRYON.md."""
import logging
import os
import shutil
import tempfile
import threading
from pathlib import Path

from . import images
from .garments import CatalogPhotos
from .jobs import JobStore
from .providers import CATEGORIES, PHOTO_TYPES, Provider, from_environment

log = logging.getLogger("tryon")


def _number(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, default))
    except ValueError:
        log.warning("%s is not a number; using %s", name, default)
        return default


class TryOnService:
    def __init__(self, providers: dict[str, Provider], default_id: str, store: JobStore,
                 photos: CatalogPhotos):
        self.providers, self.default_id = providers, default_id
        self.store, self.photos = store, photos

    def choose(self, provider_id: str | None) -> Provider:
        return self.providers[provider_id or self.default_id]     # KeyError if unknown

    def capabilities(self) -> dict:
        return {
            "default_provider": self.default_id,
            "providers": [provider.describe() for provider in self.providers.values()],
            "categories": list(CATEGORIES),
            "photo_types": list(PHOTO_TYPES),
            "modes": {
                "photo": {"available": True, "label": "Photo try-on",
                          "detail": "Upload a photo or take one, choose a garment, generate."},
                "capture": {"available": True, "label": "Capture and generate",
                            "detail": "Line up in the live camera and take one photo. Only "
                                      "that photo is sent, and only after you agree."},
                "live_ai": {"available": False, "label": "Live AI try-on",
                            "detail": "Not offered: each AI photo takes many seconds on a "
                                      "cloud GPU, and live video needs about 25 a second. "
                                      "The live camera shows a drawn preview instead."},
            },
            "limits": {"max_upload_mb": images.MAX_BYTES // (1024 * 1024),
                       "min_side_px": images.MIN_SIDE,
                       "formats": ["JPEG", "PNG", "WebP"],
                       "timeout_seconds": self.store.timeout},
            "privacy": {"retention_minutes": round(self.store.keep / 60, 1),
                        "uploads_deleted": "as soon as the model answers",
                        "consent_required_for_remote": True,
                        "logged": "Photos are never written to logs.",
                        "training": "This shop never trains on your photos."},
        }


_lock = threading.Lock()
_service: TryOnService | None = None


def get_service() -> TryOnService:
    """Made on first use, so importing the app creates no folders or threads."""
    global _service
    with _lock:
        if _service is None:
            root = Path(os.getenv("TRYON_STORAGE_DIR")
                        or Path(tempfile.gettempdir()) / "tryon-studio")
            shutil.rmtree(root / "downloads", ignore_errors=True)   # left from a crash
            store = JobStore(root,
                             workers=max(1, int(_number("TRYON_MAX_CONCURRENT", 1))),
                             waiting=max(0, int(_number("TRYON_MAX_WAITING", 4))),
                             timeout=_number("TRYON_TIMEOUT_SECONDS", 240),
                             keep_minutes=_number("TRYON_RETENTION_MINUTES", 30))
            providers = from_environment(root / "downloads")
            default = os.getenv("TRYON_PROVIDER", "fashn-vton")
            if default not in providers:
                log.warning("TRYON_PROVIDER=%s is unknown; using fashn-vton", default)
                default = "fashn-vton"
            _service = TryOnService(providers, default, store, CatalogPhotos())
        return _service


def shutdown() -> None:
    """Delete every photo when the server stops."""
    with _lock:
        if _service is not None:
            _service.store.shutdown()
