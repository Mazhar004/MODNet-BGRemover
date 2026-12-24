"""Turning an image plus its alpha into the output the user asked for."""

from __future__ import annotations

import numpy as np
from PIL import Image, ImageFilter, ImageOps

OUTPUT_MODES: tuple[str, ...] = ("transparent", "color", "blur", "image", "matte")

DEFAULT_COLOR: tuple[int, int, int] = (255, 255, 255)
DEFAULT_BLUR_RADIUS = 24


def _alpha_bytes(alpha: np.ndarray) -> np.ndarray:
    values = alpha * 255.0
    np.rint(values, out=values)
    return np.clip(values, 0, 255, out=values).astype(np.uint8)


def cover_resize(image: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    """Resize to fill (h, w), preserving aspect, centre-cropping the overflow.

    Cover rather than stretch: a background photo should not be squashed
    to the subject's aspect ratio.
    """
    # Crop in source coordinates. Scaling the entire background first can
    # allocate an enormous intermediate for opposite aspect ratios.
    target_h, target_w = size
    return np.asarray(
        ImageOps.fit(Image.fromarray(image), (target_w, target_h), Image.Resampling.LANCZOS)
    )


def _blend(rgb: np.ndarray, alpha: np.ndarray, background: np.ndarray) -> np.ndarray:
    # Keep temporary float buffers bounded even for a full-resolution camera
    # photo. Each block computes background + alpha * (rgb - background).
    out = np.empty_like(rgb)
    for start in range(0, len(rgb), 128):
        rows = slice(start, start + 128)
        block = np.subtract(rgb[rows], background[rows], dtype=np.float32)
        block *= alpha[rows, :, None]
        block += background[rows]
        out[rows] = np.rint(block, out=block)
    return out


def composite(
    rgb: np.ndarray,
    alpha: np.ndarray,
    mode: str,
    *,
    color: tuple[int, int, int] = DEFAULT_COLOR,
    background: np.ndarray | None = None,
    blur_radius: int = DEFAULT_BLUR_RADIUS,
) -> np.ndarray:
    """Apply an output mode. Returns RGBA for transparent, 2-D for matte, else RGB."""
    if mode not in OUTPUT_MODES:
        raise ValueError(f"Unknown output mode {mode!r}. Valid: {list(OUTPUT_MODES)}")

    if mode == "matte":
        return _alpha_bytes(alpha)

    if mode == "transparent":
        # Straight (unpremultiplied) alpha: the colour channels are the
        # original pixels, untouched. Compositing them onto white here is
        # what produced the white halo in the previous implementation.
        out = np.empty((*rgb.shape[:2], 4), dtype=np.uint8)
        out[..., :3] = rgb
        out[..., 3] = _alpha_bytes(alpha)
        return out

    if mode == "color":
        plate = np.broadcast_to(np.asarray(color, dtype=np.uint8), rgb.shape)
        return _blend(rgb, alpha, plate)

    if mode == "blur":
        blurred = np.asarray(
            Image.fromarray(rgb).filter(ImageFilter.GaussianBlur(radius=blur_radius))
        )
        return _blend(rgb, alpha, blurred)

    # mode == "image"
    if background is None:
        raise ValueError("mode 'image' requires a background array")
    return _blend(rgb, alpha, cover_resize(background, rgb.shape[:2]))
