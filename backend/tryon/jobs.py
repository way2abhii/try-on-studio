"""Background jobs for AI try-on.

Making a photo takes about a minute, too long for one web request. So the
server makes a job, answers at once with its id, and does the work in the
background while the page asks how it is going.

Privacy rules kept here: photos live only in a temporary folder that the
website does not serve; the uploaded photos are deleted as soon as the model
answers; results are deleted after `keep_minutes`; job ids cannot be guessed;
and nothing about the photos is written to the log.
"""
import itertools
import logging
import secrets
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image

from . import images
from .providers import Progress, Provider, ProviderError, Stopped, TryOnRequest

log = logging.getLogger("tryon")

ACTIVE = ("queued", "preparing", "processing")
FINISHED = ("completed", "failed", "cancelled")
STUCK_GRACE = 15   # seconds past the limit before we stop waiting for a stuck worker


class Busy(Exception):
    """Too many photos are already being made."""


@dataclass
class Job:
    id: str
    provider: Provider
    folder: Path
    category: str
    photo_type: str
    seed: int
    status: str = "queued"
    stage: str = "Waiting for your turn"
    progress: float | None = None        # only when the model reports real progress
    queue_position: int | None = None    # the model's own waiting line, if it says
    eta_seconds: float | None = None     # the model's own estimate, if it gives one
    started: float | None = None         # time.monotonic()
    finished: float | None = None        # time.monotonic()
    error: dict | None = None
    number: int = 0                      # order of arrival
    stop: threading.Event = field(default_factory=threading.Event)

    @property
    def result(self) -> Path:
        return self.folder / "result.png"


class _JobProgress(Progress):
    def __init__(self, store: "JobStore", job: Job, deadline: float):
        self.store, self.job, self.deadline = store, job, deadline

    def check(self) -> None:
        if self.job.stop.is_set() or time.monotonic() > self.deadline:
            raise Stopped()

    def report(self, stage, queue_position=None, eta_seconds=None, fraction=None):
        self.store._update(self.job, stage=stage, queue_position=queue_position,
                           eta_seconds=eta_seconds, progress=fraction)


class JobStore:
    def __init__(self, root: Path, workers: int = 1, waiting: int = 4,
                 timeout: float = 240, keep_minutes: float = 30):
        self.root, self.timeout, self.keep = Path(root), timeout, keep_minutes * 60
        self.root.mkdir(parents=True, exist_ok=True)
        # Photos left behind by an earlier run (for example after a crash).
        for leftover in self.root.glob("job-*"):
            shutil.rmtree(leftover, ignore_errors=True)
        self.capacity = workers + waiting
        self.jobs: dict[str, Job] = {}
        self._numbers = itertools.count(1)
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tryon")

    # ------------------------------------------------------------ starting

    def create(self, provider: Provider, person: Image.Image, garment: Image.Image,
               category: str, photo_type: str, seed: int) -> Job:
        self.sweep()
        with self.lock:
            if sum(job.status in ACTIVE for job in self.jobs.values()) >= self.capacity:
                raise Busy()
            job_id = secrets.token_urlsafe(16)          # 128 random bits
            folder = self.root / f"job-{job_id}"
            folder.mkdir()
            job = Job(job_id, provider, folder, category, photo_type, seed,
                      number=next(self._numbers))
            self.jobs[job_id] = job
        self.pool.submit(self._run, job, person, garment)
        return job

    def _update(self, job: Job, **changes) -> bool:
        """Change a job unless it has already finished. Returns whether it changed."""
        with self.lock:
            if job.status in FINISHED:
                return False
            for key, value in changes.items():
                setattr(job, key, value)
            if changes.get("status") in FINISHED:
                job.finished = time.monotonic()
            return True

    def _fail(self, job: Job, code: str, message: str) -> None:
        self._update(job, status="failed", stage="Could not make the photo",
                     error={"code": code, "message": message})

    def _run(self, job: Job, person: Image.Image, garment: Image.Image) -> None:
        request = TryOnRequest(job.folder / "person.png", job.folder / "garment.png",
                               job.category, job.photo_type, job.seed)
        try:
            started = time.monotonic()
            if not self._update(job, status="preparing", stage="Preparing your photos",
                                started=started):
                return                                   # cancelled while waiting
            request.person.write_bytes(images.to_png(images.prepare_person(person)))
            request.garment.write_bytes(images.to_png(images.prepare_garment(garment)))
            del person, garment
            progress = _JobProgress(self, job, started + self.timeout)
            progress.check()
            if not self._update(job, status="processing",
                                stage="Sending your photos to the AI model"):
                return                                   # cancelled just now
            result = job.provider.generate(request, progress)
            with self.lock:
                if job.status != "processing":
                    return                               # cancelled or timed out meanwhile
                result.save(job.result, format="PNG")
                job.status, job.stage, job.progress = "completed", "Done", None
                job.queue_position = job.eta_seconds = None
                job.finished = time.monotonic()
        except Stopped:
            if not job.stop.is_set():
                self._fail(job, "timeout", f"The AI model took longer than "
                           f"{round(self.timeout)} seconds, so we stopped waiting. "
                           "Please try again.")
        except images.ImageProblem as exc:
            self._fail(job, "bad_image", str(exc))
        except ProviderError as exc:
            self._fail(job, exc.code, exc.message)
        except Exception as exc:  # anything else is our bug; never log the photos
            log.error("Try-on job failed with %s", type(exc).__name__)
            self._fail(job, "internal_error", "Something went wrong on our side. "
                                              "Please try again.")
        finally:
            request.person.unlink(missing_ok=True)       # the uploads go at once
            request.garment.unlink(missing_ok=True)

    # ------------------------------------------------------------ looking

    def get(self, job_id: str) -> Job | None:
        self.sweep()
        with self.lock:
            job = self.jobs.get(job_id)
        if job and job.status in ACTIVE and job.started and \
                time.monotonic() > job.started + self.timeout + STUCK_GRACE:
            job.stop.set()
            self._fail(job, "timeout", f"The AI model took longer than "
                       f"{round(self.timeout)} seconds, so we stopped waiting.")
        return job

    def view(self, job: Job) -> dict:
        now = time.monotonic()
        with self.lock:
            ahead = (sum(other.status in ACTIVE for other in self.jobs.values()
                         if other.number < job.number)
                     if job.status == "queued" else None)
            data = {
                "id": job.id, "status": job.status, "stage": job.stage,
                "provider": job.provider.id, "model": job.provider.label,
                "progress": job.progress,
                "queue_position": job.queue_position, "eta_seconds": job.eta_seconds,
                "jobs_ahead": ahead,
                "elapsed_seconds": round(((job.finished or now) - job.started), 1)
                if job.started else 0.0,
                "timeout_seconds": self.timeout,
                "result_url": f"/api/tryon/jobs/{job.id}/result"
                if job.status == "completed" else None,
                "error": job.error,
                "deleted_in_seconds": round(self.keep - (now - job.finished))
                if job.finished else None,
            }
        return data

    # ------------------------------------------------------------ stopping

    def cancel(self, job_id: str) -> Job | None:
        job = self.get(job_id)
        if job is None:
            return None
        job.stop.set()
        self._update(job, status="cancelled", stage="Cancelled", queue_position=None,
                     eta_seconds=None, progress=None)
        return job

    def delete(self, job_id: str) -> bool:
        with self.lock:
            job = self.jobs.pop(job_id, None)
        if job is None:
            return False
        job.stop.set()
        shutil.rmtree(job.folder, ignore_errors=True)
        return True

    def sweep(self) -> None:
        """Forget finished jobs, and delete their photos, after `keep` seconds."""
        now = time.monotonic()
        with self.lock:
            old = [job_id for job_id, job in self.jobs.items()
                   if job.finished and now - job.finished > self.keep]
        for job_id in old:
            self.delete(job_id)

    def shutdown(self) -> None:
        for job_id in list(self.jobs):
            self.delete(job_id)
        self.pool.shutdown(wait=False, cancel_futures=True)
