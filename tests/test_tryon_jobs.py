"""Job tests. The "model" here is a stand-in that returns a plain square, so
these tests check the job rules (order of states, time limits, cancelling,
deleting), not the quality of any real model."""
import threading
import time

import pytest
from PIL import Image

from backend.tryon import jobs as jobs_module
from backend.tryon.jobs import Busy, JobStore
from backend.tryon.providers import Provider, ProviderError


class StandIn(Provider):
    id, label, remote = "stand-in", "Test stand-in, not a model", False

    def __init__(self, behaviour):
        self.behaviour = behaviour

    def where(self):
        return "Nowhere: tests only."

    def readiness(self):
        return {"ready": True, "reason": "test"}

    def generate(self, request, progress):
        return self.behaviour(request, progress)


def square(color=(0, 128, 0)):
    return Image.new("RGB", (300, 400), color)


def wait_for(store, job_id, statuses, seconds=5):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        job = store.get(job_id)
        if job is None or job.status in statuses:
            return job
        time.sleep(0.01)
    raise AssertionError(f"job stayed {store.get(job_id).status}")


def start(store, behaviour):
    return store.create(StandIn(behaviour), square(), square((0, 0, 200)), "tops", "flat-lay", 1)


@pytest.fixture
def store(tmp_path):
    made = JobStore(tmp_path / "jobs", workers=1, waiting=1, timeout=5, keep_minutes=30)
    yield made
    made.shutdown()


def test_a_job_moves_through_its_states_and_keeps_only_the_result(store):
    seen = []

    def behaviour(request, progress):
        seen.append(store.get(job.id).status)
        assert request.person.exists() and request.garment.exists()
        progress.report("Working")
        seen.append(store.get(job.id).stage)
        return square((255, 0, 0))

    job = start(store, behaviour)
    assert job.status in ("queued", "preparing", "processing")
    job = wait_for(store, job.id, ("completed",))
    assert seen == ["processing", "Working"]
    view = store.view(job)
    assert view["result_url"] == f"/api/tryon/jobs/{job.id}/result"
    assert view["progress"] is None            # the stand-in reported no real progress
    assert Image.open(job.result).getpixel((0, 0)) == (255, 0, 0)
    # The uploaded photos are deleted as soon as the model has answered.
    assert sorted(p.name for p in job.folder.iterdir()) == ["result.png"]


def test_job_ids_cannot_be_guessed(store):
    ids = {start(store, lambda r, p: square()).id for _ in range(2)}
    assert len(ids) == 2 and all(len(i) >= 20 for i in ids)


def test_real_progress_is_passed_on(store):
    gate = threading.Event()

    def behaviour(request, progress):
        progress.report("Step 10 of 40", fraction=0.25)
        gate.wait(2)
        return square()

    job = start(store, behaviour)
    end = time.monotonic() + 2
    while store.view(job)["progress"] is None and time.monotonic() < end:
        time.sleep(0.01)
    assert store.view(job)["progress"] == 0.25
    gate.set()


def test_provider_failures_are_shown_with_their_message(store):
    def behaviour(request, progress):
        raise ProviderError("The demo is asleep.", "unreachable")
    job = wait_for(store, start(store, behaviour).id, ("failed",))
    assert job.error == {"code": "unreachable", "message": "The demo is asleep."}
    assert list(job.folder.iterdir()) == []


def test_unexpected_errors_do_not_leak_details(store):
    def behaviour(request, progress):
        raise RuntimeError("secret internal detail")
    job = wait_for(store, start(store, behaviour).id, ("failed",))
    assert job.error["code"] == "internal_error"
    assert "secret" not in job.error["message"]


def test_slow_models_time_out(tmp_path):
    store = JobStore(tmp_path, timeout=0.2)

    def behaviour(request, progress):
        while True:
            progress.check()
            time.sleep(0.01)

    job = wait_for(store, start(store, behaviour).id, ("failed",))
    assert job.error["code"] == "timeout"
    store.shutdown()


def test_a_stuck_model_is_given_up_on(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs_module, "STUCK_GRACE", 0)
    store = JobStore(tmp_path, timeout=0.2)
    release = threading.Event()

    def behaviour(request, progress):
        release.wait(3)          # ignores the time limit completely
        return square()

    job = start(store, behaviour)
    time.sleep(0.4)
    assert store.get(job.id).status == "failed"
    release.set()
    time.sleep(0.1)
    assert store.get(job.id).status == "failed"     # a late answer is thrown away
    assert not job.result.exists()
    store.shutdown()


def test_cancelling_a_running_job_throws_its_result_away(store):
    started = threading.Event()

    def behaviour(request, progress):
        started.set()
        while True:
            progress.check()
            time.sleep(0.01)

    job = start(store, behaviour)
    assert started.wait(2)
    assert store.cancel(job.id).status == "cancelled"
    time.sleep(0.1)
    assert store.get(job.id).status == "cancelled"
    assert not job.result.exists()


def test_cancelling_a_waiting_job_means_it_never_runs(store):
    gate, ran = threading.Event(), []
    first = start(store, lambda r, p: (gate.wait(2), square())[1])
    second = start(store, lambda r, p: ran.append(True) or square())
    assert store.view(second)["jobs_ahead"] == 1
    store.cancel(second.id)
    gate.set()
    wait_for(store, first.id, ("completed",))
    time.sleep(0.1)
    assert ran == [] and store.get(second.id).status == "cancelled"


def test_too_many_jobs_are_refused(store):
    gate = threading.Event()
    start(store, lambda r, p: (gate.wait(2), square())[1])
    start(store, lambda r, p: square())          # one may wait in line
    with pytest.raises(Busy):
        start(store, lambda r, p: square())
    gate.set()


def test_deleting_removes_the_photos(store):
    job = wait_for(store, start(store, lambda r, p: square()).id, ("completed",))
    assert store.delete(job.id) is True
    assert store.get(job.id) is None and not job.folder.exists()
    assert store.delete(job.id) is False


def test_results_are_deleted_after_the_keep_time(tmp_path):
    store = JobStore(tmp_path, keep_minutes=0.002)          # about 0.1 seconds
    job = wait_for(store, start(store, lambda r, p: square()).id, ("completed",))
    assert store.view(job)["deleted_in_seconds"] is not None
    time.sleep(0.25)
    assert store.get(job.id) is None and not job.folder.exists()
    store.shutdown()


def test_photos_left_by_an_earlier_run_are_cleared(tmp_path):
    (tmp_path / "job-old").mkdir()
    (tmp_path / "job-old" / "person.png").write_bytes(b"x")
    (tmp_path / "keep-me.txt").write_text("not ours")
    JobStore(tmp_path).shutdown()
    assert not (tmp_path / "job-old").exists()
    assert (tmp_path / "keep-me.txt").exists()       # only our own folders are touched
