"""Pack verified MODNet inference tensors for the TensorFlow.js GPU backend.

Wire format: little-endian uint32 JSON byte count, space-padded UTF-8 JSON,
then tightly packed little-endian float32 arrays in the order of 'shapes'.
The browser receives no pickled objects or training-only layers.
"""

from __future__ import annotations

import json

import torch
from torch import nn

from .checkpoint import read_checkpoint
from .config import Settings
from .models.modnet import Conv2dIBNormRelu, IBNorm, MODNet
from .weights import resolve_checkpoint


class _Pack:
    def __init__(self) -> None:
        self.shapes: list[list[int]] = []
        self.data = bytearray()

    def tensor(self, value: torch.Tensor) -> int:
        self.shapes.append(list(value.shape))
        self.data.extend(value.numpy().astype("<f4", copy=False).tobytes())
        return len(self.shapes) - 1

    def conv(self, layer: nn.Conv2d, norm: nn.Module | None, relu6: bool = False) -> dict:
        weight, bias = layer.weight, layer.bias
        # IBNorm applies eval-mode batch norm to the first half and independent
        # instance norm to the rest. Only the latter needs image-dependent work.
        bn = norm.bnorm if isinstance(norm, IBNorm) else norm
        if bn is not None:
            count = bn.num_features
            kernel, offset = nn.utils.fusion.fuse_conv_bn_weights(
                weight[:count],
                bias[:count] if bias is not None else None,
                bn.running_mean,
                bn.running_var,
                bn.eps,
                bn.weight,
                bn.bias,
            )
            if isinstance(norm, IBNorm):
                kernel = torch.cat((kernel, weight[count:]))
                offset = torch.cat((offset, bias[count:]))
            weight, bias = kernel, offset

        # OIHW -> HWIO for standard convolutions. A depthwise filter instead
        # stores [height, width, input channels, channel multiplier].
        depthwise = layer.groups != 1
        kernel = weight.permute(2, 3, 0, 1) if depthwise else weight.permute(2, 3, 1, 0)
        return {
            "kernel": self.tensor(kernel),
            "bias": self.tensor(bias),
            "stride": layer.stride[0],
            "pad": layer.padding[0],
            "depthwise": depthwise,
            "relu6": relu6,
            "instanceEps": norm.inorm.eps if isinstance(norm, IBNorm) else None,
        }

    def block(self, block: nn.Module) -> dict:
        # First and last MobileNet layers are plain Sequential blocks. Inverted
        # residuals wrap their convolution stack and may add a skip connection.
        stack = getattr(block, "conv", block)
        layers = []
        for i, layer in enumerate(stack):
            if isinstance(layer, nn.Conv2d):
                relu6 = i + 2 < len(stack) and isinstance(stack[i + 2], nn.ReLU6)
                layers.append(self.conv(layer, stack[i + 1], relu6))
        return {"layers": layers, "skip": getattr(block, "use_res_connect", False)}


@torch.inference_mode()
def browser_weights(settings: Settings, key: str) -> bytes:
    """Export the same pinned photo or webcam model used for server inference."""
    path = resolve_checkpoint(settings, key)
    model = MODNet(backbone_pretrained=False).eval()
    model.load_state_dict(read_checkpoint(path, model.state_dict()))

    pack = _Pack()
    backbone = [pack.block(block) for block in model.backbone.model.features]
    attention = [
        pack.tensor(fc.weight.T) for fc in model.lr_branch.se_block.fc if isinstance(fc, nn.Linear)
    ]
    heads = {}
    for name, module in model.named_modules():
        if not isinstance(module, Conv2dIBNormRelu):
            continue
        if name == "lr_branch.conv_lr" or name.startswith("hr_branch.conv_hr."):
            continue  # auxiliary training heads skipped by MODNet.forward(inference=True)
        layers = module.layers
        heads[name] = pack.conv(layers[0], layers[1] if len(layers) > 1 else None)

    metadata = {
        "version": 1,
        "shapes": pack.shapes,
        "backbone": backbone,
        "attention": attention,
        "heads": heads,
    }
    header = json.dumps(metadata, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    return b"".join((len(header).to_bytes(4, "little"), header, pack.data))
