"""Deciding what an upload actually is, and decoding it safely.

Type comes from magic bytes, never the filename. An extension is a
claim by the client; the first bytes are evidence.
"""

from __future__ import annotations

import io
from dataclasses import dataclass
from typing import Literal

import numpy as np
from PIL import Image, ImageOps

from .errors import CorruptMediaError, MediaTooLargeError, UnsupportedMediaError

MediaKind = Literal["image", "video"]

IMAGE_FORMATS = frozenset({"png", "jpeg", "webp", "bmp", "tiff", "gif"})
VIDEO_FORMATS = frozenset({"mp4", "webm", "avi", "mov", "gif"})

# Formats that may carry more than one frame. Whether a given upload is an
# image or a video is decided by counting frames, not by the container: a
# one-frame GIF is a picture, a sixty-one-frame GIF is a short film.
ANIMATABLE_FORMATS = frozenset({"gif", "webp", "png"})

_DECODERS = tuple(fmt.upper() for fmt in IMAGE_FORMATS)
_ANIMATION_DECODERS = tuple(fmt.upper() for fmt in ANIMATABLE_FORMATS)
MAX_SIDE = 16_384


@dataclass(frozen=True)
class MediaInfo:
    kind: MediaKind
    format: str


def _match_prefix(data: bytes) -> MediaInfo | None:
    prefixes: tuple[tuple[bytes, MediaInfo], ...] = (
        (b"\x89PNG\r\n\x1a\n", MediaInfo("image", "png")),
        (b"\xff\xd8\xff", MediaInfo("image", "jpeg")),
        (b"BM", MediaInfo("image", "bmp")),
        (b"II*\x00", MediaInfo("image", "tiff")),
        (b"MM\x00*", MediaInfo("image", "tiff")),
        (b"GIF87a", MediaInfo("image", "gif")),
        (b"GIF89a", MediaInfo("image", "gif")),
        (b"\x1a\x45\xdf\xa3", MediaInfo("video", "webm")),
    )
    for prefix, info in prefixes:
        if data.startswith(prefix):
            return info
    return None


def frame_count(data: bytes) -> int:
    """How many frames an animatable container holds. 1 when unknown."""
    try:
        with Image.open(io.BytesIO(data), formats=_ANIMATION_DECODERS) as probe:
            return int(getattr(probe, "n_frames", 1))
    except Exception:
        # Not decodable here; load_image() will raise a useful error later.
        return 1


def _resolve_kind(info: MediaInfo, data: bytes) -> MediaInfo:
    """Promote a multi-frame image container to video."""
    if info.format in ANIMATABLE_FORMATS and info.kind == "image":
        try:
            # GIF n_frames scans the entire file; routing needs only a second frame.
            with Image.open(io.BytesIO(data), formats=(info.format.upper(),)) as probe:
                if getattr(probe, "is_animated", False):
                    return MediaInfo(kind="video", format=info.format)
        except Image.DecompressionBombError as exc:
            raise MediaTooLargeError("Image dimensions are too large.") from exc
        except (OSError, SyntaxError, ValueError, EOFError):
            # load_image reports corrupt files with a consistent error.
            pass
    return info


def sniff(data: bytes) -> MediaInfo:
    """Identify an upload from its leading bytes, and its frame count."""
    if len(data) < 12:
        raise UnsupportedMediaError("Upload is empty or too short to identify.")

    direct = _match_prefix(data)
    if direct is not None:
        return _resolve_kind(direct, data)

    # RIFF containers carry their real type at offset 8.
    if data.startswith(b"RIFF"):
        tag = data[8:12]
        if tag == b"WEBP":
            return _resolve_kind(MediaInfo("image", "webp"), data)
        if tag == b"AVI ":
            return MediaInfo("video", "avi")

    # ISO base media (mp4/mov) puts "ftyp" at offset 4.
    if data[4:8] == b"ftyp":
        brand = data[8:12]
        return MediaInfo("video", "mov" if brand in (b"qt  ",) else "mp4")

    raise UnsupportedMediaError(
        f"Unrecognised file type. Supported: {', '.join(sorted(IMAGE_FORMATS | VIDEO_FORMATS))}."
    )


def load_image(data: bytes, *, max_pixels: int) -> np.ndarray:
    """Decode an image upload to RGB uint8, guarding against bombs."""
    try:
        with Image.open(io.BytesIO(data), formats=_DECODERS) as probe:
            width, height = probe.size
            if max(width, height) > MAX_SIDE:
                raise MediaTooLargeError(f"Image sides must be at most {MAX_SIDE:,} pixels.")
            if width * height > max_pixels:
                raise MediaTooLargeError(
                    f"Image is {width}x{height} ({width * height:,} pixels); "
                    f"the limit is {max_pixels:,} pixels."
                )
            ImageOps.exif_transpose(probe, in_place=True)
            rgb = probe if probe.mode == "RGB" else probe.convert("RGB")
            return np.asarray(rgb, dtype=np.uint8)
    except Image.DecompressionBombError as exc:
        raise MediaTooLargeError("Image dimensions are too large.") from exc
    except MediaTooLargeError:
        raise
    except Exception as exc:
        raise CorruptMediaError("Image could not be decoded; it may be truncated.") from exc


def encode_image(array: np.ndarray, fmt: str) -> bytes:
    """Encode an RGB, RGBA, or 2-D grayscale array."""
    image = Image.fromarray(array)
    buffer = io.BytesIO()
    options = {"compress_level": 3} if fmt.lower() == "png" else {"quality": 95}
    image.save(buffer, format=fmt.upper(), **options)
    return buffer.getvalue()
