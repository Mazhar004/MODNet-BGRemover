"""Wiring: decode, matte, composite, encode.

Everything above this layer deals in jobs and bytes; everything below
deals in arrays. This is the only module that knows about all of them.
"""

from __future__ import annotations

import logging
import math
import secrets
import tempfile
import threading
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import media, video, weights
from .compositing import DEFAULT_BLUR_RADIUS, DEFAULT_COLOR, composite
from .config import Settings
from .device import resolve_device
from .engine import MattingEngine, get_engine
from .errors import MediaTooLargeError
from .jobs import Job

logger = logging.getLogger(__name__)

EngineFactory = Callable[[Path, str], MattingEngine]


@dataclass(frozen=True)
class ProcessOptions:
    mode: str = "transparent"
    color: tuple[int, int, int] = DEFAULT_COLOR
    background: np.ndarray | None = None
    blur_radius: int = DEFAULT_BLUR_RADIUS
    device: str = "auto"


class Pipeline:
    def __init__(self, settings: Settings, engine_factory: EngineFactory | None = None) -> None:
        self._settings = settings
        self._engine_factory = engine_factory or get_engine
        self._engines: dict[tuple[str, str], MattingEngine] = {}
        self._engine_lock = threading.Lock()
        # Registry entries are process-local. No result can be retrieved after
        # a restart, so release this process's files on normal shutdown too.
        settings.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._result_dir = tempfile.TemporaryDirectory(prefix="results-", dir=settings.data_dir)
        self._results = Path(self._result_dir.name)

    @property
    def settings(self) -> Settings:
        return self._settings

    @property
    def results_dir(self) -> Path:
        return self._results

    def resolve_engine(self, device_pref: str, key: str = "photographic") -> MattingEngine:
        device = resolve_device(device_pref if device_pref != "auto" else self._settings.device)
        # Verify the checkpoint before loading, not on every webcam frame.
        cache_key = key, device
        with self._engine_lock:
            if cache_key not in self._engines:
                path = weights.resolve_checkpoint(self._settings, key)
                self._engines[cache_key] = self._engine_factory(path, device)
            return self._engines[cache_key]

    def _output(self, suffix: str) -> Path:
        # Server-generated name. No user-supplied string reaches a path.
        return self._results / f"{secrets.token_urlsafe(16)}{suffix}"

    def _composite(self, frame: np.ndarray, alpha: np.ndarray, options: ProcessOptions):
        out = composite(
            frame,
            alpha,
            options.mode,
            color=options.color,
            background=options.background,
            blur_radius=options.blur_radius,
        )
        if options.mode == "transparent":
            # Keep straight colour at soft edges but avoid embedding the source
            # in completely transparent areas of downloaded PNG or WebM files.
            np.copyto(out[..., :3], 0, where=out[..., 3:] == 0)
        return out

    def image_job(
        self, data: bytes, options: ProcessOptions, stem: str
    ) -> Callable[[Job], tuple[Path, str]]:
        def run(job: Job) -> tuple[Path, str]:
            # Five real steps rather than one. A single step meant the bar read
            # 0% for the whole job and then jumped to done, which looks hung on
            # a large photo where each step takes seconds.
            job.set_total(5)
            job.raise_if_cancelled()

            job.set_stage("Reading image")
            rgb = media.load_image(data, max_pixels=self._settings.max_image_pixels)
            job.advance()
            job.raise_if_cancelled()

            job.set_stage("Loading model")
            engine = self.resolve_engine(options.device)
            job.device_used = engine.device
            job.advance()
            job.raise_if_cancelled()

            job.set_stage(f"Removing background on {engine.device}")
            alpha = engine.matte(rgb)
            job.device_used = engine.device  # MPS can fall back during the forward pass.
            job.advance()
            job.raise_if_cancelled()

            job.set_stage("Applying background")
            out = self._composite(rgb, alpha, options)
            del rgb, alpha
            job.advance()
            job.raise_if_cancelled()

            job.set_stage("Encoding PNG")
            encoded = media.encode_image(out, "png")
            job.raise_if_cancelled()
            path = self._output(".png")
            with ExitStack() as cleanup:
                cleanup.callback(path.unlink, missing_ok=True)
                path.write_bytes(encoded)
                job.raise_if_cancelled()
                job.advance()
                job.set_stage("Done")
                cleanup.pop_all()
            return path, f"{stem}.png"

        return run

    def video_job(
        self, source: Path, options: ProcessOptions, stem: str
    ) -> Callable[[Job], tuple[Path, str]]:
        def run(job: Job) -> tuple[Path, str]:
            job.raise_if_cancelled()
            job.set_stage("Reading video")
            limit = self._settings.max_video_seconds
            info = video.probe(source, max_seconds=limit, check_cancel=job.raise_if_cancelled)
            frame_limit = math.ceil(info.fps * limit)

            job.set_total(info.frame_count or None)
            job.set_stage("Loading model")
            job.raise_if_cancelled()

            engine = self.resolve_engine(options.device)
            job.device_used = engine.device
            job.raise_if_cancelled()

            suffix, wants_alpha = video.container_for(options.mode)
            path = self._output(suffix)

            count = f"{info.frame_count} frames" if info.frame_count else "video"
            job.set_stage(f"Processing {count} on {engine.device}")

            def processed():
                for index, frame in enumerate(video.iter_frames(source)):
                    job.raise_if_cancelled()
                    # Duration may be absent or inaccurate in container metadata.
                    if index >= frame_limit:
                        raise MediaTooLargeError(f"Video exceeds the {limit}s limit.")
                    alpha = engine.matte(frame)
                    job.device_used = engine.device
                    out = self._composite(frame, alpha, options)
                    if out.ndim == 2:  # matte mode: grayscale to 3-channel
                        out = np.repeat(out[..., None], 3, axis=2)
                    job.raise_if_cancelled()
                    job.advance()
                    yield out

            with ExitStack() as cleanup:
                cleanup.callback(path.unlink, missing_ok=True)
                video.write_video(
                    processed(),
                    path,
                    fps=info.fps,
                    size=(info.width, info.height),
                    alpha=wants_alpha,
                )
                job.raise_if_cancelled()

                if not wants_alpha:
                    job.set_stage("Adding audio")
                    muxed = path.with_name(f"{path.stem}-audio{suffix}")
                    cleanup.callback(muxed.unlink, missing_ok=True)
                    if video.mux_audio(path, source, muxed):
                        path.unlink(missing_ok=True)
                        path = muxed
                    job.raise_if_cancelled()

                job.set_stage("Done")
                cleanup.pop_all()
            return path, f"{stem}{suffix}"

        return run
