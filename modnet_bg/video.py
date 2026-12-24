"""Video decoding and encoding.

Two readers, chosen per file:

* **ffmpeg** (``imageio_ffmpeg``) for everything it can demux -- MP4, WebM,
  AVI, MOV, animated GIF and APNG. We call ``read_frames`` directly rather
  than going through ``imageio.v3``, whose FFMPEG plugin refuses ``.gif`` on
  the extension alone even though ffmpeg decodes it happily.
* **Pillow** for animated WebP. Some FFmpeg releases open it without
  reporting its duration, which would break the runtime limit and progress.

No OpenCV anywhere. imageio-ffmpeg ships the static ffmpeg binary that the
audio mux also shells out to, so there is exactly one media dependency.
"""

from __future__ import annotations

import logging
import math
import subprocess
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageSequence

from .errors import CorruptMediaError, MediaTooLargeError

logger = logging.getLogger(__name__)

# Alpha needs VP9 in WebM; H.264 has no alpha channel. The mode decides
# the container, so this is not independently selectable by the user.
_ALPHA_MODES = frozenset({"transparent"})

# Used when a container records no frame timing at all.
_FALLBACK_FPS = 10.0
MAX_FPS = 120
MAX_FRAME_PIXELS = 4096 * 2160

# Limit both decoding and audio remuxing to local containers. In particular
# FFmpeg must not interpret an upload as a playlist or open network URLs.
_INPUT_OPTIONS = [
    "-protocol_whitelist", "file",
    "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,gif,apng",
    "-max_pixels", str(MAX_FRAME_PIXELS),
    "-max_streams", "32",
    "-threads", "2",
]  # fmt: skip


@dataclass(frozen=True)
class VideoInfo:
    width: int
    height: int
    fps: float
    frame_count: int
    duration: float


def container_for(mode: str) -> tuple[str, bool]:
    """(extension, needs_alpha) for an output mode."""
    if mode in _ALPHA_MODES:
        return ".webm", True
    return ".mp4", False


# --------------------------------------------------------------------------
# Reader selection


def _check_size(width: int, height: int) -> None:
    if min(width, height) <= 0:
        raise CorruptMediaError("Invalid video dimensions.")
    if width * height > MAX_FRAME_PIXELS or max(width, height) > 8192:
        raise MediaTooLargeError("Video frames exceed the 4K pixel limit.")


def _read_frames(path: Path):
    return imageio_ffmpeg.read_frames(str(path), input_params=_INPUT_OPTIONS)


def _ffmpeg_meta(path: Path) -> dict | None:
    """ffmpeg's view of a file, or None if it cannot open it."""
    try:
        reader = _read_frames(path)
        try:
            return reader.__next__()
        finally:
            reader.close()
    except Exception as exc:
        logger.debug("ffmpeg cannot read %s: %s", path.name, exc)
        return None


def _pillow_animation(path: Path) -> Image.Image | None:
    """An open multi-frame Pillow image, or None. Caller closes it."""
    try:
        image = Image.open(path, formats=("WEBP", "GIF", "PNG"))
    except Exception:
        return None
    if not getattr(image, "is_animated", False):
        image.close()
        return None
    return image


def _pillow_fps(
    image: Image.Image, max_seconds: int | None, check_cancel: Callable[[], None] | None
) -> float:
    """Average frame rate from per-frame durations, which GIF/WebP vary."""
    duration = count = 0
    for frame in ImageSequence.Iterator(image):
        if check_cancel:
            check_cancel()
        _check_size(*frame.size)
        frame.load()  # WebP exposes the duration only after decoding.
        delay = float(frame.info.get("duration") or 0.0)
        if delay > 0:
            duration += delay
            count += 1
            if max_seconds is not None and duration > max_seconds * 1000:
                raise MediaTooLargeError(f"Animation exceeds the {max_seconds}s limit.")
    return 1000.0 * count / duration if count else _FALLBACK_FPS


def probe(
    path: Path,
    *,
    max_seconds: int | None = None,
    check_cancel: Callable[[], None] | None = None,
) -> VideoInfo:
    path = Path(path)

    meta = _ffmpeg_meta(path)
    if meta is not None:
        width, height = meta["size"]
        _check_size(width, height)
        fps = float(meta.get("fps") or 0.0)
        duration = float(meta.get("duration") or 0.0)
        if not math.isfinite(duration) or duration < 0:
            raise CorruptMediaError("Invalid video duration.")
        if not math.isfinite(fps) or fps <= 0:
            raise CorruptMediaError("Invalid video frame rate.")
        frames = round(duration * fps)
    else:
        animation = _pillow_animation(path)
        if animation is None:
            raise CorruptMediaError("Video could not be read; it may be corrupt or unsupported.")
        with animation:
            width, height = animation.size
            _check_size(width, height)
            frames = int(getattr(animation, "n_frames", 1))
            if max_seconds is not None and frames > max_seconds * MAX_FPS:
                raise MediaTooLargeError("Animation contains too many frames.")
            fps = _pillow_fps(animation, max_seconds, check_cancel)
            duration = frames / fps

    if fps > MAX_FPS:
        raise MediaTooLargeError(f"Video frame rate exceeds {MAX_FPS} fps.")
    if max_seconds is not None and duration > max_seconds:
        raise MediaTooLargeError(f"Video is {duration:.1f}s, longer than the {max_seconds}s limit.")
    return VideoInfo(width, height, fps, frames, duration)


def iter_frames(path: Path) -> Iterator[np.ndarray]:
    """Yield RGB uint8 frames one at a time; never materialise the whole video."""
    path = Path(path)

    if _ffmpeg_meta(path) is not None:
        yield from _iter_ffmpeg(path)
        return

    animation = _pillow_animation(path)
    if animation is None:
        raise CorruptMediaError("Video decoding failed; the file may be corrupt.")
    try:
        for frame in ImageSequence.Iterator(animation):
            _check_size(*frame.size)
            yield np.asarray(frame.convert("RGB"), dtype=np.uint8)
    finally:
        animation.close()


def _iter_ffmpeg(path: Path) -> Iterator[np.ndarray]:
    reader = _read_frames(path)
    try:
        meta = reader.__next__()
        width, height = meta["size"]
        _check_size(width, height)
        for raw in reader:
            yield np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
    except (CorruptMediaError, MediaTooLargeError):
        raise
    except Exception as exc:
        raise CorruptMediaError("Video decoding failed partway through.") from exc
    finally:
        reader.close()


# --------------------------------------------------------------------------
# Writing


def write_video(
    frames: Iterable[np.ndarray],
    dest: Path,
    *,
    fps: float,
    size: tuple[int, int],
    alpha: bool,
) -> None:
    """Encode frames. size is (width, height)."""
    # pix_fmt_out is a first-class parameter; passing -pix_fmt in output_params
    # as well makes ffmpeg warn about duplicate options.
    if alpha:
        kwargs = dict(
            pix_fmt_in="rgba",
            pix_fmt_out="yuva420p",
            codec="libvpx-vp9",
            # VP9 alt-ref frames break alpha, so they have to be off.
            output_params=["-auto-alt-ref", "0", "-b:v", "2M"],
        )
    else:
        kwargs = dict(
            pix_fmt_in="rgb24",
            pix_fmt_out="yuv420p",
            codec="libx264",
            output_params=["-preset", "medium", "-crf", "20"],
        )

    kwargs["output_params"].extend(["-threads", "2"])
    writer = imageio_ffmpeg.write_frames(
        str(dest), size=size, fps=float(fps), macro_block_size=2, ffmpeg_timeout=60, **kwargs
    )
    writer.send(None)
    written = False
    try:
        for frame in frames:
            if frame.shape[:2] != (size[1], size[0]):
                raise CorruptMediaError("Video dimensions changed during processing.")
            writer.send(np.ascontiguousarray(frame).tobytes())
            written = True
    finally:
        writer.close()
    if not written or not dest.is_file() or not dest.stat().st_size:
        raise CorruptMediaError("Could not encode a video from the uploaded frames.")


def mux_audio(video_path: Path, source: Path, dest: Path) -> bool:
    """Copy the source's audio onto video_path, writing dest.

    Returns False and leaves dest untouched when the source has no audio
    track, which is the common case for screen recordings and GIFs. Never
    raises for a missing track.
    """
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    command = [
        ffmpeg, "-nostdin", "-y", "-loglevel", "error",
        *_INPUT_OPTIONS, "-i", str(video_path),
        *_INPUT_OPTIONS, "-i", str(source),
        "-map", "0:v:0", "-map", "1:a:0",
        "-map_metadata", "-1", "-map_chapters", "-1",
        # Pad short audio so the video always determines the output duration.
        "-c:v", "copy", "-c:a", "aac", "-af", "apad", "-shortest",
        str(dest),
    ]  # fmt: skip
    result = subprocess.run(  # noqa: S603
        command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60, check=False
    )
    if result.returncode != 0:
        logger.info("No audio track muxed for %s", Path(source).name)
        Path(dest).unlink(missing_ok=True)
        return False
    return True
