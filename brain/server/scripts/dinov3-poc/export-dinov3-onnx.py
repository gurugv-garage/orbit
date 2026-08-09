#!/usr/bin/env python3
"""Export DINOv3-S/16 (real portal weights) to ONNX for the Brain's in-process
change gate (embed.ts): input 'img' 1x3x224x224 ImageNet-normalized, output 'emb'
= the 384-d CLS token — the exact contract the dinov2 export had, so embed.ts
only needs a path change."""
import os
import sys

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    HERE, "..", "..", "models", "embed", "dinov3_vits16.onnx")
OUT = os.path.abspath(OUT)
os.makedirs(os.path.dirname(OUT), exist_ok=True)

base = torch.hub.load(os.path.join(HERE, "dinov3-repo"), "dinov3_vits16", source="local",
                      weights=os.path.join(HERE, "weights", "dinov3_vits16.pth")).eval()


class Wrap(torch.nn.Module):
    def __init__(s, m):
        super().__init__()
        s.m = m

    def forward(s, img):
        return s.m.forward_features(img)["x_norm_clstoken"]


torch.onnx.export(Wrap(base).eval(), torch.randn(1, 3, 224, 224), OUT,
                  input_names=["img"], output_names=["emb"],
                  dynamic_axes={"img": {0: "b"}, "emb": {0: "b"}}, opset_version=17)
print(f"exported {OUT} ({os.path.getsize(OUT) // 1_000_000}MB)")
