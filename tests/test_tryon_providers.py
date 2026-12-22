"""Provider tests. Nothing here talks to a real model: the Gradio client and the
FASHN server are stand-ins, so these tests only prove our side of each
conversation (what we send, how we read answers and errors). They do not prove
that any model makes realistic clothing; tests/smoke_real_tryon.py does that."""
import base64
import io
import json
from types import SimpleNamespace

import httpx
import pytest
from PIL import Image

from backend.tryon.providers import (FashnApi, FashnVtonSpace, LeffaSpace, Progress,
                                     ProviderError, Stopped, TryOnRequest)


class Recorder(Progress):
    def __init__(self, stop_after=None):
        self.stages, self.fractions, self.checks, self.stop_after = [], [], 0, stop_after

    def check(self):
        self.checks += 1
        if self.stop_after is not None and self.checks > self.stop_after:
            raise Stopped()

    def report(self, stage, queue_position=None, eta_seconds=None, fraction=None):
        self.stages.append(stage)
        self.fractions.append(fraction)


class FakeJob:
    def __init__(self, outcome, polls=2):
        self.outcome, self.polls, self.cancelled = outcome, polls, False

    def done(self):
        self.polls -= 1
        return self.polls < 0

    def status(self):
        return SimpleNamespace(code=SimpleNamespace(name="PROCESSING"), rank=None, eta=None)

    def result(self, timeout=None):
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome

    def cancel(self):
        self.cancelled = True
        return True


class FakeClient:
    def __init__(self, job):
        self.job, self.calls = job, []

    def submit(self, *args, api_name=None):
        self.calls.append((args, api_name))
        return self.job


def png(path, color=(200, 30, 30), size=(300, 400)):
    Image.new("RGB", size, color).save(path)
    return path


@pytest.fixture
def request_files(tmp_path):
    return TryOnRequest(person=png(tmp_path / "person.png"),
                        garment=png(tmp_path / "garment.png", (10, 10, 200)),
                        category="tops", photo_type="flat-lay", seed=7)


def space(cls, tmp_path, job, http=None):
    provider = cls("owner/demo", None, tmp_path / "downloads",
                   client_factory=lambda: FakeClient(job), http=http)
    provider.poll_seconds = 0
    return provider


def test_fashn_space_sends_what_its_api_expects(tmp_path, request_files):
    result_dir = tmp_path / "downloads" / "abc123"
    result_dir.mkdir(parents=True)
    result = png(result_dir / "image.png", (0, 255, 0))
    provider = space(FashnVtonSpace, tmp_path, FakeJob(str(result)))
    progress = Recorder()
    image = provider.generate(request_files, progress)
    assert image.getpixel((5, 5)) == (0, 255, 0)
    args, api_name = provider._client.calls[0]
    assert api_name == "/try_on"
    assert args[0]["path"] == str(request_files.person)
    assert args[1]["path"] == str(request_files.garment)
    assert args[2:] == ("tops", "flat-lay", 50, 1.5, 7, True)
    assert "The AI model is generating your photo" in progress.stages
    assert not result_dir.exists()          # the downloaded copy is removed at once


def test_leffa_picks_the_right_model_and_first_output(tmp_path, request_files):
    result = png(tmp_path / "out.png", (1, 2, 3))
    provider = space(LeffaSpace, tmp_path, FakeJob([str(result), "mask.png", "pose.png"]))
    request_files.category = "one-pieces"
    assert provider.generate(request_files, Recorder()).getpixel((1, 1)) == (1, 2, 3)
    args, api_name = provider._client.calls[0]
    assert api_name == "/leffa_predict_vt"
    assert args[2:] == (False, 30, 2.5, 7, "dress_code", "dresses", False)


def test_quota_errors_are_explained(tmp_path, request_files):
    provider = space(FashnVtonSpace, tmp_path,
                     FakeJob(Exception("You have exceeded your free GPU quota (60s requested)")))
    with pytest.raises(ProviderError) as problem:
        provider.generate(request_files, Recorder())
    assert problem.value.code == "quota_exceeded"
    assert "HF_TOKEN" in problem.value.message


def test_cancelling_asks_the_demo_to_cancel(tmp_path, request_files):
    job = FakeJob("never", polls=100)
    provider = space(FashnVtonSpace, tmp_path, job)
    with pytest.raises(Stopped):
        provider.generate(request_files, Recorder(stop_after=1))
    assert job.cancelled


def test_unreachable_demo_is_reported(tmp_path, request_files):
    def broken():
        raise ConnectionError("no route to host")
    provider = FashnVtonSpace("owner/demo", None, tmp_path, client_factory=broken)
    with pytest.raises(ProviderError) as problem:
        provider.generate(request_files, Recorder())
    assert problem.value.code == "unreachable"


def test_a_changed_demo_interface_is_explained(tmp_path, request_files):
    class Refusing(FakeClient):
        def submit(self, *args, api_name=None):
            raise ValueError("Cannot find a function with api_name: /try_on")
    provider = FashnVtonSpace("owner/demo", None, tmp_path,
                              client_factory=lambda: Refusing(None))
    with pytest.raises(ProviderError) as problem:
        provider.generate(request_files, Recorder())
    assert "/try_on" in problem.value.message
    assert provider._client is None            # it reconnects next time

    odd = space(FashnVtonSpace, tmp_path, FakeJob(None))
    with pytest.raises(ProviderError, match="unexpected way"):
        odd.generate(request_files, Recorder())


def space_status(stage, status_code=200):
    def handler(request):
        assert request.url.path == "/api/spaces/owner/demo"
        return httpx.Response(status_code, json={"runtime": {"stage": stage}})
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_readiness_follows_the_demo_status(tmp_path):
    running = space(FashnVtonSpace, tmp_path, None, space_status("RUNNING"))
    assert running.readiness()["ready"] is True
    broken = space(FashnVtonSpace, tmp_path, None, space_status("RUNTIME_ERROR"))
    assert broken.readiness() == {
        "ready": False,
        "reason": "The demo is not working right now (Hugging Face says RUNTIME_ERROR)."}


def test_readiness_reports_no_internet(tmp_path):
    def offline(request):
        raise httpx.ConnectError("offline")
    provider = space(FashnVtonSpace, tmp_path, None,
                     httpx.Client(transport=httpx.MockTransport(offline)))
    status = provider.readiness()
    assert status["ready"] is False and "internet" in status["reason"]


def test_where_names_the_place_photos_go(tmp_path):
    public = FashnVtonSpace("fashn-ai/fashn-vton-1.5", None, tmp_path)
    assert "Hugging Face" in public.where() and "FASHN AI" in public.where()
    own = FashnVtonSpace("http://gpu-box.example:7860", None, tmp_path)
    assert "gpu-box.example" in own.where()
    local = FashnVtonSpace("http://127.0.0.1:7860", None, tmp_path)
    assert "your own copy" in local.where() and "127.0.0.1:7860" in local.where()


# ---------------------------------------------------------------- FASHN API

def data_uri(color):
    out = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(out, format="PNG")
    return "data:image/png;base64," + base64.b64encode(out.getvalue()).decode()


def fashn(handler, key="test-key"):
    provider = FashnApi(key, http=httpx.Client(transport=httpx.MockTransport(handler)))
    provider.poll_seconds = 0
    return provider


def test_fashn_api_runs_and_polls(request_files):
    seen = {"status_calls": 0}

    def handler(request):
        assert request.headers["authorization"] == "Bearer test-key"
        if request.method == "POST" and request.url.path == "/v1/run":
            seen["body"] = json.loads(request.content)
            return httpx.Response(200, json={"id": "pred-1", "error": None})
        if request.method == "GET" and request.url.path == "/v1/status/pred-1":
            seen["status_calls"] += 1
            if seen["status_calls"] == 1:
                return httpx.Response(200, json={"id": "pred-1", "status": "processing"})
            return httpx.Response(200, json={"id": "pred-1", "status": "completed",
                                             "output": [data_uri((9, 99, 199))]})
        return httpx.Response(404)

    image = fashn(handler).generate(request_files, Recorder())
    assert image.getpixel((3, 3)) == (9, 99, 199)
    body = seen["body"]
    assert body["model_name"] == "tryon-v1.6"
    assert body["inputs"]["category"] == "tops"
    assert body["inputs"]["garment_photo_type"] == "flat-lay"
    assert body["inputs"]["model_image"].startswith("data:image/jpeg;base64,")
    assert body["inputs"]["return_base64"] is True


def test_fashn_api_without_a_key_is_not_ready(request_files):
    provider = FashnApi(None)
    assert provider.readiness()["ready"] is False
    assert "FASHN_API_KEY" in provider.readiness()["reason"]
    with pytest.raises(ProviderError) as problem:
        provider.generate(request_files, Recorder())
    assert problem.value.code == "not_configured"


def test_fashn_api_reports_a_bad_key(request_files):
    provider = fashn(lambda request: httpx.Response(401, json={"error": "UnauthorizedAccess"}))
    with pytest.raises(ProviderError) as problem:
        provider.generate(request_files, Recorder())
    assert problem.value.code == "bad_credentials"


def test_fashn_api_reports_a_failed_photo(request_files):
    def handler(request):
        if request.method == "POST":
            return httpx.Response(200, json={"id": "pred-2", "error": None})
        return httpx.Response(200, json={"id": "pred-2", "status": "failed", "error": {
            "name": "PoseError", "message": "Unable to detect body pose"}})
    with pytest.raises(ProviderError) as problem:
        fashn(handler).generate(request_files, Recorder())
    assert problem.value.code == "pose_not_found"
    assert "body pose" in problem.value.message
