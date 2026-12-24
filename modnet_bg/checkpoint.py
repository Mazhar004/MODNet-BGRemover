"""Read the two pinned, pre-ZIP MODNet checkpoints without unpickling.

Recent PyTorch releases no longer support weights-only loading for this
legacy format. Both upstream files contain five metadata records followed
by contiguous little-endian tensor storages. Only the names and storage
order come from metadata. Shapes and types come from the installed model.
"""

from __future__ import annotations

import hashlib
import io
import pickletools
from collections import defaultdict
from pathlib import Path

import numpy as np
import torch

from .errors import WeightsError
from .weights import _MAX_DOWNLOAD_BYTES, WEIGHTS


def _strings(stream: io.BytesIO) -> list[str]:
    # Disassemble a single record without executing any pickle instructions.
    return [arg for op, arg, _ in pickletools.genops(stream) if op.name == "BINUNICODE"]


def read_checkpoint(path: Path, expected: dict[str, torch.Tensor]) -> dict[str, torch.Tensor]:
    with Path(path).open("rb") as handle:
        data = handle.read(_MAX_DOWNLOAD_BYTES + 1)
    # Check the exact bytes we will read, even if the file changed since download.
    if hashlib.sha256(data).hexdigest() not in {spec.sha256 for spec in WEIGHTS.values()}:
        raise WeightsError("Unknown MODNet checkpoint checksum.")

    stream = io.BytesIO(data)
    for _ in range(3):  # magic number, protocol version, system information
        _strings(stream)
    metadata = _strings(stream)
    entries = metadata[: metadata.index("_metadata")]
    names = [s.removeprefix("module.") for s in entries if s.startswith("module.")]
    ids = [s for s in entries if s.isdecimal()]
    order = _strings(stream)
    if set(names) != expected.keys() or len(names) != len(ids) or set(ids) != set(order):
        raise WeightsError("Checkpoint does not match the installed MODNet architecture.")

    # The backbone is shared by two branches, so several keys can refer to
    # the same block of raw data. Each block starts with a 64-bit element count.
    groups = defaultdict(list)
    for name, storage in zip(names, ids, strict=True):
        groups[storage].append(name)
    state = {}
    for storage in order:
        keys = groups[storage]
        template = expected[keys[0]]
        count = int.from_bytes(stream.read(8), "little")
        if count != template.numel():
            raise WeightsError("Unexpected tensor size in MODNet checkpoint.")
        dtype = template.numpy().dtype
        raw = np.frombuffer(stream.read(template.nbytes), dtype=dtype.newbyteorder("<"))
        tensor = torch.from_numpy(raw.astype(dtype)).reshape(template.shape)
        for key in keys:
            if expected[key].shape != tensor.shape or expected[key].dtype != tensor.dtype:
                raise WeightsError("Inconsistent shared tensors in MODNet checkpoint.")
            state[key] = tensor
    if stream.tell() != len(data):
        raise WeightsError("Unexpected trailing checkpoint data.")
    return state
