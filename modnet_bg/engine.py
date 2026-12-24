"""Stateless matting.

An engine holds a model and a device and nothing else. Every per-image
value is a local or a return value, which is what makes it safe to share
one engine across the worker pool. The previous implementation kept
image dimensions and alpha on the instance; two concurrent uploads
overwrote each other.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

from .checkpoint import read_checkpoint
from .models.modnet import MODNet

logger = logging.getLogger(__name__)

REF_SIZE = 512
STRIDE = 32
MAX_MODEL_SIDE = 1024

_engine_cache: dict[tuple[str, str], MattingEngine] = {}
_cache_lock = threading.Lock()

# PyTorch's MPS backend is not safe to drive from several threads at once:
# concurrent forward passes abort the process with a Metal assertion
# ("Unable to reach MTLCompilerService") or a plain SIGABRT, which on macOS
# takes the whole gunicorn worker with it. CPU has been verified safe under
# the same load, so only MPS pays this cost.
#
# The lock is module-level, not per-engine, because the upload path and the
# webcam path load different checkpoints onto the same GPU -- two engines
# with private locks would still collide on the device.
_mps_lock = threading.Lock()


def target_size(h: int, w: int) -> tuple[int, int]:
    """Inference dimensions: short side near REF_SIZE, both stride-aligned.

    The clamp to STRIDE is load-bearing. A 600x16 strip lands in the
    pass-through branch, and 16 - (16 % 32) is 0, which crashes the
    interpolate. The old code had no clamp.
    """
    short, long = sorted((h, w))
    if short < 1:
        raise ValueError("Image dimensions must be positive")
    # Bound model activations independently of upload pixels. Resizing the
    # short side of a 1x500 image to 512 would otherwise produce 256,000 columns.
    rh, rw = h, w
    if short > REF_SIZE or long < REF_SIZE:
        rh, rw = h * REF_SIZE // short, w * REF_SIZE // short
    if max(rh, rw) > MAX_MODEL_SIDE:
        rh, rw = h * MAX_MODEL_SIDE // long, w * MAX_MODEL_SIDE // long

    rh = max(STRIDE, rh - rh % STRIDE)
    rw = max(STRIDE, rw - rw % STRIDE)
    return rh, rw


class MattingEngine:
    def __init__(self, model, device: str) -> None:
        self._model = model
        self._device = device
        self._lock = threading.Lock()

    @property
    def device(self) -> str:
        return self._device

    @classmethod
    def from_checkpoint(cls, weights_path: Path, device: str) -> MattingEngine:
        model = MODNet(backbone_pretrained=False)
        model.load_state_dict(read_checkpoint(weights_path, model.state_dict()))
        model.eval()
        model.to(device)
        return cls(model=model, device=device)

    def matte(self, rgb: np.ndarray) -> np.ndarray:
        """Alpha for one RGB uint8 image. float32 [H, W] in 0..1."""
        if rgb.ndim != 3 or rgb.shape[2] != 3:
            raise ValueError(f"expected an (H, W, 3) array, got {rgb.shape}")
        if rgb.dtype != np.uint8:
            raise ValueError(f"expected uint8 input, got {rgb.dtype}")

        h, w = rgb.shape[:2]
        th, tw = target_size(h, w)

        # Resize before converting to float. At 50 MP a single full-resolution
        # float RGB buffer would consume 600 MB, before model activations.
        small = Image.fromarray(rgb).resize((tw, th), Image.Resampling.BILINEAR)
        array = np.array(small, dtype=np.float32)
        tensor = torch.from_numpy(array).permute(2, 0, 1).unsqueeze(0)
        tensor.div_(127.5).sub_(1)

        if self._device == "mps":
            # Copy the small matte back under the same lock as the MPS work.
            with _mps_lock:
                alpha = self._forward(tensor).cpu()
        else:
            alpha = self._forward(tensor).cpu()

        # Restore the exact source dimensions on CPU, outside the MPS lock.
        alpha = F.interpolate(alpha.float(), size=(h, w), mode="bilinear", align_corners=False)
        return alpha[0, 0].clamp_(0.0, 1.0).numpy()

    def _forward(self, tensor: torch.Tensor) -> torch.Tensor:
        with torch.inference_mode():
            try:
                # inference=True skips the semantic and detail heads. The matte
                # is computed from lr8x/hr2x and is unaffected.
                _, _, alpha = self._model(tensor.to(self._device), True)
                return alpha
            except (NotImplementedError, RuntimeError) as exc:
                if self._device != "mps":
                    raise
                logger.warning("MPS forward failed (%s); falling back to CPU", exc)
                with self._lock:
                    self._model.to("cpu")
                    self._device = "cpu"
                _, _, alpha = self._model(tensor.to("cpu"), True)
                return alpha


def get_engine(weights_path: Path, device: str) -> MattingEngine:
    """One engine per (checkpoint, device). Built once, shared thereafter."""
    key = (str(weights_path), device)
    engine = _engine_cache.get(key)
    if engine is not None:
        return engine

    with _cache_lock:
        engine = _engine_cache.get(key)
        if engine is None:
            logger.info("Loading %s onto %s", Path(weights_path).name, device)
            engine = MattingEngine.from_checkpoint(Path(weights_path), device)
            _engine_cache[key] = engine
        return engine
