"""Who runs the AI model.

Every provider takes the same two prepared photos and returns one new photo,
or raises ProviderError with a message a shopper can read. Each one also says
where the photos are processed, its licence, its cost and whether it is ready.

There is deliberately no pretend provider in this file. The stand-in used by
the tests lives in tests/, so the shop can never show a fake result as real.
"""
import base64
import io
import os
import shutil
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

import httpx
from PIL import Image

CATEGORIES = ("tops", "bottoms", "one-pieces")
PHOTO_TYPES = ("flat-lay", "model")   # a product shot on its own, or worn by a model


class ProviderError(Exception):
    """The model could not make a photo. `code` is short and stable for the page."""

    def __init__(self, message: str, code: str = "provider_error"):
        super().__init__(message)
        self.message, self.code = message, code


class Stopped(Exception):
    """Raised inside a provider when the job was cancelled or ran out of time."""


@dataclass
class TryOnRequest:
    person: Path            # prepared PNG files written by the job runner
    garment: Path
    category: str           # one of CATEGORIES
    photo_type: str         # one of PHOTO_TYPES
    seed: int


class Progress:
    """What a provider may tell the job while it works. `check()` raises Stopped
    when the shopper cancelled or the time limit passed."""

    def check(self) -> None: ...

    def report(self, stage: str, queue_position: int | None = None,
               eta_seconds: float | None = None, fraction: float | None = None) -> None:
        """`fraction` (0 to 1) only when the model itself reports progress."""


class Provider:
    id = ""
    label = ""              # the model, as shoppers see it
    remote = True           # photos leave this computer
    commercial_use = False
    licence = ""
    cost = ""
    categories = CATEGORIES

    def where(self) -> str:
        """Plain words for the consent box: where the photos go."""
        raise NotImplementedError

    def readiness(self) -> dict:
        """{"ready": bool, "reason": str}. Must be quick; cache network checks."""
        raise NotImplementedError

    def generate(self, request: TryOnRequest, progress: Progress) -> Image.Image:
        raise NotImplementedError

    def describe(self) -> dict:
        return {"id": self.id, "label": self.label, "where": self.where(),
                "remote": self.remote, "commercial_use": self.commercial_use,
                "licence": self.licence, "cost": self.cost,
                "categories": list(self.categories), **self.readiness()}


def _open_result(data_or_path) -> Image.Image:
    image = Image.open(data_or_path)
    image.load()
    return image.convert("RGB")


# ---------------------------------------------------------------- Gradio apps

def _is_url(src: str) -> bool:
    return "://" in src


class GradioAppProvider(Provider):
    """A model published as a Gradio app: a free Hugging Face Space, or the same
    app running on your own GPU (give its web address instead of a Space name)."""

    api_name = ""
    space_owner = ""        # who runs the public demo, for the consent text
    check_every = 60        # seconds between Space status checks
    poll_seconds = 0.5

    def __init__(self, src: str, token: str | None, downloads: Path,
                 client_factory=None, http: httpx.Client | None = None):
        self.src, self.token, self.downloads = src, token or None, downloads
        self._client_factory = client_factory      # tests pass a fake client here
        self.http = http or httpx.Client(timeout=4)
        self._client = None
        self._client_lock = threading.Lock()
        self._status: tuple[float, dict] | None = None

    # -- where and whether

    def where(self) -> str:
        if _is_url(self.src):
            host = urlparse(self.src).hostname or self.src
            if host in ("localhost", "127.0.0.1"):
                return (f"Sent to your own copy of the {self.label} app at {self.src}: on this "
                        "computer, or through a tunnel to your own GPU server.")
            return f"Sent to your own server at {host}, which runs the {self.label} app."
        return (f"Sent to Hugging Face, where a public demo run by {self.space_owner} "
                f"({self.src}) runs {self.label} on a shared GPU. That demo's owner, "
                "not this shop, decides how long it keeps uploads.")

    def _fetch_status(self) -> dict:
        if _is_url(self.src):
            response = self.http.get(self.src.rstrip("/") + "/config")
            return ({"ready": True, "reason": "Your app is answering."} if response.is_success
                    else {"ready": False, "reason": f"Your app answered {response.status_code}."})
        response = self.http.get(f"https://huggingface.co/api/spaces/{self.src}")
        if response.status_code == 404:
            return {"ready": False, "reason": f"The demo {self.src} does not exist."}
        stage = (response.json().get("runtime") or {}).get("stage", "UNKNOWN")
        if stage == "RUNNING":
            return {"ready": True, "reason": "The demo is running."}
        if stage in ("SLEEPING", "PAUSED_ON_IDLE"):
            return {"ready": True, "reason": "The demo is asleep and takes a minute to wake up."}
        return {"ready": False,
                "reason": f"The demo is not working right now (Hugging Face says {stage})."}

    def readiness(self) -> dict:
        try:
            import gradio_client  # noqa: F401
        except ImportError:
            return {"ready": False, "reason": "Run: pip install -r requirements.txt"}
        now = time.monotonic()
        if self._status and now - self._status[0] < self.check_every:
            return self._status[1]
        try:
            status = self._fetch_status()
        except (httpx.HTTPError, ValueError) as exc:
            status = {"ready": False,
                      "reason": f"Could not reach {self.src} ({type(exc).__name__}). "
                                "Check the internet connection."}
        self._status = (now, status)
        return status

    # -- making the photo

    def _get_client(self):
        with self._client_lock:
            if self._client is None:
                if self._client_factory:
                    self._client = self._client_factory()
                else:
                    from gradio_client import Client
                    self.downloads.mkdir(parents=True, exist_ok=True)
                    self._client = Client(self.src, token=self.token, verbose=False,
                                          analytics_enabled=False,
                                          download_files=str(self.downloads))
            return self._client

    def arguments(self, request: TryOnRequest) -> list:
        raise NotImplementedError

    def pick_output(self, output):
        return output

    def generate(self, request: TryOnRequest, progress: Progress) -> Image.Image:
        progress.report("Connecting to the AI model")
        try:
            client = self._get_client()
        except Exception as exc:  # the client raises many kinds while connecting
            raise ProviderError(f"Could not connect to {self.src}: {_short(exc)}",
                                "unreachable") from None
        try:
            job = client.submit(*self.arguments(request), api_name=self.api_name)
        except Exception as exc:
            self._client = None          # connect afresh next time
            raise _gradio_error(exc) from None
        try:
            while not job.done():
                progress.check()
                self._report(job, progress)
                time.sleep(self.poll_seconds)
        except Stopped:
            job.cancel()   # only stops it if the demo has not started yet
            raise
        try:
            output = job.result(timeout=10)
        except Exception as exc:
            self._client = None
            raise _gradio_error(exc) from None
        try:
            found = self.pick_output(output)
            path = Path(found["path"] if isinstance(found, dict) else found)
        except (TypeError, KeyError, IndexError):
            raise ProviderError("The AI demo answered in an unexpected way. "
                                "Its interface may have changed.") from None
        try:
            return _open_result(path)
        except OSError:
            raise ProviderError("The AI model sent back something that is not an image.") from None
        finally:
            _remove_download(path, self.downloads)

    @staticmethod
    def _report(job, progress: Progress) -> None:
        status = job.status()
        code = getattr(status.code, "name", "")
        if code in ("JOINING_QUEUE", "IN_QUEUE", "QUEUE_FULL", "STARTING"):
            progress.report("Waiting for a free GPU", status.rank, status.eta)
        elif code in ("SENDING_DATA",):
            progress.report("Uploading your photos")
        elif code in ("PROCESSING", "ITERATING", "PROGRESS"):
            # Some apps report real steps (for example 12 of 50); most report nothing.
            units = getattr(status, "progress_data", None) or []
            unit = units[0] if units else None
            fraction = (unit.index / unit.length
                        if unit and unit.index is not None and unit.length else None)
            progress.report("The AI model is generating your photo", fraction=fraction)


def _short(exc: Exception) -> str:
    text = " ".join(str(exc).split()) or type(exc).__name__
    return text[:300]


def _gradio_error(exc: Exception) -> ProviderError:
    text = _short(exc)
    if "quota" in text.lower():
        return ProviderError(
            "The free Hugging Face GPU time is used up for now. Add a free HF_TOKEN in "
            ".env for more time, wait for it to reset, or choose another model. "
            f"(Hugging Face said: {text})", "quota_exceeded")
    return ProviderError(f"The AI demo reported a problem: {text}")


def _remove_download(path: Path, downloads: Path) -> None:
    """gradio_client saves each result in its own folder; remove it at once."""
    try:
        path.unlink(missing_ok=True)
        folder = path.parent
        if folder != downloads and downloads in folder.parents:
            shutil.rmtree(folder, ignore_errors=True)
    except OSError:
        pass


def _file(path: Path):
    from gradio_client import handle_file
    return handle_file(str(path))


class FashnVtonSpace(GradioAppProvider):
    """FASHN VTON v1.5. Checked on 22 Dec 2026: code and weights Apache-2.0
    (github.com/fashn-AI/fashn-vton-1.5, huggingface.co/fashn-ai/fashn-vton-1.5);
    its human parser inherits NVIDIA's SegFormer licence, research or evaluation only.
    API from the Space's own app.py: /try_on."""

    id = "fashn-vton"
    label = "FASHN VTON v1.5"
    space_owner = "FASHN AI"
    api_name = "/try_on"
    licence = ("Model and code: Apache-2.0. Its human parser follows NVIDIA's SegFormer "
               "licence (research or evaluation only), so treat it as non-commercial.")
    cost = "Free. Uses Hugging Face's daily free GPU time."
    steps = 50              # the demo's default; it allows 10 to 50

    def arguments(self, request: TryOnRequest) -> list:
        return [_file(request.person), _file(request.garment), request.category,
                request.photo_type, self.steps, 1.5, request.seed, True]


class LeffaSpace(GradioAppProvider):
    """Leffa (CVPR 2025). Checked on 22 Dec 2026: code and weights MIT; the demo
    builds its clothing mask with OpenPose (CMU non-commercial research licence)
    and a human parser shipped by OOTDiffusion (CC BY-NC-SA 4.0).
    API from the Space's own app.py: /leffa_predict_vt."""

    id = "leffa"
    label = "Leffa"
    space_owner = "the Leffa authors"
    api_name = "/leffa_predict_vt"
    licence = ("Leffa: MIT. Its demo finds the body with OpenPose (non-commercial research "
               "licence), so treat it as non-commercial.")
    cost = "Free. Uses Hugging Face's daily free GPU time."
    garment_types = {"tops": "upper_body", "bottoms": "lower_body", "one-pieces": "dresses"}

    def arguments(self, request: TryOnRequest) -> list:
        # The demo recommends its VITON-HD model; that one only knows tops.
        model = "viton_hd" if request.category == "tops" else "dress_code"
        return [_file(request.person), _file(request.garment), False, 30, 2.5,
                request.seed, model, self.garment_types[request.category], False]

    def pick_output(self, output):
        return output[0]    # it also returns its mask and body map


# ------------------------------------------------------------- FASHN paid API

class FashnApi(Provider):
    """FASHN's paid API. Endpoints from docs.fashn.ai and the official SDK
    (github.com/fashn-AI/fashn-python-sdk): POST /v1/run, GET /v1/status/{id}.
    There is no cancel endpoint, so cancelling only stops us waiting."""

    id = "fashn-api"
    label = "FASHN API (tryon-v1.6)"
    commercial_use = True
    licence = "Commercial use under FASHN's terms of service."
    cost = "Paid: 1 credit per photo, about US$0.075. Failed photos are not charged."
    poll_seconds = 2

    def __init__(self, api_key: str | None, base_url: str = "https://api.fashn.ai",
                 http: httpx.Client | None = None):
        self.api_key = api_key or None
        self.base_url = base_url.rstrip("/")
        self.http = http or httpx.Client(timeout=30)

    def where(self) -> str:
        return ("Sent to FASHN AI's paid API. FASHN says it deletes uploaded photos when "
                "the job finishes and does not train on them unless you agree separately.")

    def readiness(self) -> dict:
        if not self.api_key:
            return {"ready": False, "reason": "Add FASHN_API_KEY to .env to use this. "
                                              "It is paid: about US$0.075 per photo."}
        return {"ready": True, "reason": "An API key is set."}

    @staticmethod
    def _data_uri(path: Path) -> str:
        out = io.BytesIO()
        Image.open(path).convert("RGB").save(out, format="JPEG", quality=92)
        return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()

    def _call(self, method: str, path: str, **kwargs) -> dict:
        headers = {"Authorization": f"Bearer {self.api_key}"}
        try:
            response = self.http.request(method, self.base_url + path, headers=headers, **kwargs)
        except httpx.HTTPError as exc:
            raise ProviderError(f"Could not reach FASHN ({type(exc).__name__}).",
                                "unreachable") from None
        if response.status_code == 401:
            raise ProviderError("FASHN did not accept the API key in FASHN_API_KEY.",
                                "bad_credentials")
        if response.status_code == 429:
            raise ProviderError("FASHN is busy or the account's limit was reached. "
                                "Try again in a minute.", "busy")
        try:
            data = response.json()
        except ValueError:
            data = {}
        if not response.is_success:
            message = data.get("message") or data.get("error") or response.reason_phrase
            raise ProviderError(f"FASHN said: {message}")
        return data

    def generate(self, request: TryOnRequest, progress: Progress) -> Image.Image:
        if not self.api_key:
            raise ProviderError(self.readiness()["reason"], "not_configured")
        progress.report("Uploading your photos")
        started = self._call("POST", "/v1/run", json={
            "model_name": "tryon-v1.6",
            "inputs": {
                "model_image": self._data_uri(request.person),
                "garment_image": self._data_uri(request.garment),
                "category": request.category,
                "garment_photo_type": request.photo_type,
                "mode": "quality",          # same price as the faster modes
                "seed": request.seed,
                "num_samples": 1,
                "output_format": "png",
                "return_base64": True,      # so the result is not kept on their CDN
            },
        })
        if started.get("error") or not started.get("id"):
            raise ProviderError(f"FASHN refused the job: {started.get('error')}")
        job_id = started["id"]
        while True:
            progress.check()
            status = self._call("GET", f"/v1/status/{job_id}")
            state = status.get("status")
            if state == "completed":
                return self._fetch_output((status.get("output") or [None])[0])
            if state in ("failed", "canceled", "time_out"):
                error = status.get("error") or {}
                raise ProviderError(f"FASHN could not make the photo: "
                                    f"{error.get('message') or state}",
                                    "pose_not_found" if error.get("name") == "PoseError"
                                    else "provider_error")
            progress.report("Waiting for a free GPU" if state in ("starting", "in_queue")
                            else "The AI model is generating your photo")
            time.sleep(self.poll_seconds)

    def _fetch_output(self, output: str | None) -> Image.Image:
        if not output:
            raise ProviderError("FASHN finished but sent no photo.")
        try:
            if output.startswith("data:"):
                return _open_result(io.BytesIO(base64.b64decode(output.split(",", 1)[1])))
            return _open_result(io.BytesIO(self.http.get(output).content))
        except (OSError, ValueError, httpx.HTTPError):
            raise ProviderError("FASHN sent back something that is not an image.") from None


# ------------------------------------------------------------------ settings

def from_environment(downloads: Path) -> dict[str, Provider]:
    """Build the real providers from .env settings. See docs/AI_TRYON.md."""
    token = os.getenv("HF_TOKEN")
    providers = [
        FashnVtonSpace(os.getenv("FASHN_VTON_APP", "fashn-ai/fashn-vton-1.5"), token,
                       downloads / "fashn-vton"),
        LeffaSpace(os.getenv("LEFFA_APP", "franciszzj/Leffa"), token, downloads / "leffa"),
        FashnApi(os.getenv("FASHN_API_KEY")),
    ]
    return {p.id: p for p in providers}
