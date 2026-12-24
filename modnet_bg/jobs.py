"""In-process job queue with progress and cancellation.

Deliberately not Celery. A single gunicorn process with a bounded thread
pool covers this workload, and it keeps the deployment to one container.
"""

from __future__ import annotations

import logging
import secrets
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from .errors import BGRemoverError, JobNotFoundError, WeightsError

logger = logging.getLogger(__name__)

JobStatus = Literal["queued", "running", "done", "error", "cancelled"]

_GENERIC_ERROR = "Processing failed. Please try a different file."


class JobCancelled(Exception):
    """Raised inside a worker when the job has been cancelled."""


@dataclass
class Job:
    id: str
    kind: str
    filename: str
    owner: str = field(default="", repr=False)
    status: JobStatus = "queued"
    stage: str = ""
    frames_done: int = 0
    frames_total: int | None = None
    device_used: str | None = None
    result_path: Path | None = None
    result_name: str = ""
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    @property
    def progress(self) -> float:
        if self.status == "done":
            return 1.0
        if not self.frames_total:
            return 0.0
        return min(1.0, self.frames_done / self.frames_total)

    def set_stage(self, label: str) -> None:
        """What the job is doing right now, for the UI to show verbatim.

        A percentage alone reads as stuck while a single slow step runs; a
        label tells the user the difference between working and hung.
        """
        with self._lock:
            self.stage = label

    def set_total(self, total: int | None) -> None:
        with self._lock:
            self.frames_total = total

    def advance(self, by: int = 1) -> None:
        with self._lock:
            self.frames_done += by

    def cancel(self) -> None:
        self.cancel_event.set()

    def raise_if_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise JobCancelled

    def to_dict(self) -> dict:
        """JSON-safe view. Never exposes a filesystem path."""
        return {
            "id": self.id,
            "kind": self.kind,
            "filename": self.filename,
            "status": self.status,
            "stage": self.stage,
            "progress": round(self.progress, 4),
            "frames_done": self.frames_done,
            "frames_total": self.frames_total,
            "device_used": self.device_used,
            "result_name": self.result_name,
            "error": self.error,
        }


class JobRegistry:
    def __init__(self, *, max_workers: int, ttl_seconds: int) -> None:
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._pool = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="modnet")
        self._ttl = ttl_seconds
        self._expiry: threading.Timer | None = None
        self._closed = False

    def submit(
        self,
        fn: Callable[[Job], tuple[Path | None, str]],
        *,
        kind: str,
        filename: str,
        owner: str = "",
        on_finish: Callable[[], None] | None = None,
    ) -> Job:
        job = Job(id=secrets.token_urlsafe(24), kind=kind, filename=filename, owner=owner)
        with self._lock:
            self._jobs[job.id] = job
        try:
            future = self._pool.submit(self._run, job, fn)
        except RuntimeError:
            with self._lock:
                del self._jobs[job.id]
            raise
        if on_finish is not None:
            # Also runs when executor shutdown cancels a queued video.
            future.add_done_callback(lambda _: on_finish())
        if self._ttl > 0:
            future.add_done_callback(lambda _: self._schedule_expiry())
        return job

    def _schedule_expiry(self) -> None:
        """One timer per registry, even for a large batch or an idle browser."""
        with self._lock:
            if self._closed or self._expiry is not None:
                return
            oldest = min(
                (j.finished_at for j in self._jobs.values() if j.finished_at is not None),
                default=None,
            )
            if oldest is not None:
                delay = max(0.1, oldest + self._ttl - time.time())
                self._expiry = threading.Timer(delay, self._expire)
                self._expiry.daemon = True
                self._expiry.start()

    def _expire(self) -> None:
        with self._lock:
            self._expiry = None
        self.reap()
        self._schedule_expiry()

    def _run(self, job: Job, fn: Callable[[Job], tuple[Path | None, str]]) -> None:
        if job.cancel_event.is_set():
            job.status = "cancelled"
            job.finished_at = time.time()
            return

        job.status = "running"
        try:
            result_path, result_name = fn(job)
            job.result_path = result_path
            job.result_name = result_name
            job.status = "done"
        except JobCancelled:
            job.status = "cancelled"
        except WeightsError:
            job.error = "Model unavailable. Check the server logs and model cache."
            job.status = "error"
            logger.exception("Model setup failed")
        except BGRemoverError as exc:
            # Our own errors carry messages written for users.
            job.error = str(exc)
            job.status = "error"
            logger.info("Job %s rejected: %s", job.id, exc)
        except Exception:
            # Anything else may contain paths or internals. Log it, do not ship it.
            job.error = _GENERIC_ERROR
            job.status = "error"
            logger.exception("Job %s failed", job.id)
        finally:
            job.finished_at = time.time()

    def get(self, job_id: str, *, owner: str = "") -> Job:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None or job.owner != owner:
            raise JobNotFoundError("No such job, or it has expired.")
        return job

    def cancel(self, job_id: str, *, owner: str = "") -> Job:
        job = self.get(job_id, owner=owner)
        job.cancel()
        if job.status == "queued":
            job.status = "cancelled"
            job.finished_at = time.time()
        return job

    def discard(self, job_id: str, *, owner: str) -> None:
        job = self.cancel(job_id, owner=owner)
        with self._lock:
            if job.finished_at is not None:
                self._jobs.pop(job.id, None)
                if job.result_path:
                    job.result_path.unlink(missing_ok=True)

    def reap(self) -> int:
        """Delete finished jobs past their TTL, and their artefacts."""
        cutoff = time.time() - self._ttl
        removed = 0
        with self._lock:
            expired = [
                job
                for job in self._jobs.values()
                if job.finished_at is not None and job.finished_at <= cutoff
            ]
            for job in expired:
                if job.result_path is not None:
                    Path(job.result_path).unlink(missing_ok=True)
                del self._jobs[job.id]
                removed += 1
        return removed

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
            if self._expiry is not None:
                self._expiry.cancel()
        self._pool.shutdown(wait=False, cancel_futures=True)
