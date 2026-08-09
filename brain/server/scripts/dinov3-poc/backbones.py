"""Unified patch-token extractor for the DINOv3 POC.

Two backbones behind one interface:
  dinov2  — ViT-S/14 via torch.hub (already cached by export-dino.py's model pull);
            runs TODAY, the stand-in that proves every pipeline.
  dinov3  — ViT-S/16 via transformers (facebook/dinov3-vits16-pretrain-lvd1689m);
            GATED — request access on HF, then everything here just works with
            BACKBONE=dinov3.

embed(img, res) -> {cls: [D], patches: [h, w, D]}  (all L2-normalized, numpy)
"""
import os
import numpy as np
import torch
from PIL import Image

MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

DINOV3_REPO = "facebook/dinov3-vits16-pretrain-lvd1689m"


def pick_device(name: str | None = None) -> str:
    if name:
        return name
    return "mps" if torch.backends.mps.is_available() else "cpu"


def preprocess_wh(img: Image.Image, wres: int, hres: int, device: str) -> torch.Tensor:
    im = img.convert("RGB").resize((wres, hres), Image.BILINEAR)
    arr = (np.asarray(im, dtype=np.float32) / 255.0 - MEAN) / STD
    t = torch.from_numpy(arr).permute(2, 0, 1).unsqueeze(0)
    return t.to(device)


HERE = os.path.dirname(os.path.abspath(__file__))
DINOV3_LOCAL_REPO = os.path.join(HERE, "dinov3-repo")
# name → (torch.hub entry, default weights file). Weights come from the user's
# Meta-portal grant (weights/fetch.sh) — the real thing, not a stand-in.
DINOV3_VARIANTS = {
    "dinov3": ("dinov3_vits16", "dinov3_vits16.pth"),
    "dinov3b": ("dinov3_vitb16", "dinov3_vitb16.pth"),
    "dinov3l": ("dinov3_vitl16", "dinov3_vitl16.pth"),
}


class Backbone:
    def __init__(self, name: str | None = None, device: str | None = None):
        self.name = name or os.environ.get("BACKBONE", "dinov3")
        self.device = pick_device(device)
        if self.name == "dinov2":
            self.patch = 14
            self.model = torch.hub.load("facebookresearch/dinov2", "dinov2_vits14", verbose=False)
        elif self.name in DINOV3_VARIANTS:
            self.patch = 16
            entry, wfile = DINOV3_VARIANTS[self.name]
            w = os.environ.get("DINOV3_WEIGHTS", os.path.join(HERE, "weights", wfile))
            self.model = torch.hub.load(DINOV3_LOCAL_REPO, entry, source="local", weights=w)
        else:
            raise ValueError(f"unknown backbone {self.name}")
        self.model = self.model.eval().to(self.device)

    def snap_res(self, res: int) -> int:
        return max(self.patch, round(res / self.patch) * self.patch)

    @torch.no_grad()
    def embed(self, img: Image.Image, res: int = 224, square: bool = True) -> dict:
        """square=True: res×res (grid-aligned across frames). square=False: keep the
        image's aspect, long side ≈ res — for crops, where distortion hurts."""
        if square:
            wres = hres = self.snap_res(res)
        else:
            s = res / max(img.size)
            wres, hres = (self.snap_res(img.size[0] * s), self.snap_res(img.size[1] * s))
        x = preprocess_wh(img, wres, hres, self.device)
        h, w = hres // self.patch, wres // self.patch
        # dinov2 and dinov3 (torch.hub) share the forward_features dict interface;
        # storage/register tokens are already excluded from x_norm_patchtokens.
        out = self.model.forward_features(x)
        cls = out["x_norm_clstoken"][0]
        patches = out["x_norm_patchtokens"][0]
        cls = torch.nn.functional.normalize(cls, dim=-1).cpu().numpy()
        patches = torch.nn.functional.normalize(patches, dim=-1)
        patches = patches.reshape(h, w, -1).cpu().numpy()
        return {"cls": cls, "patches": patches}


def cos_dist_map(a: np.ndarray, b: np.ndarray, tol: int = 0) -> np.ndarray:
    """Per-patch cosine distance between two [h,w,D] maps. tol>0 compares each
    patch of `a` against a (2tol+1)^2 neighborhood in `b` and keeps the MIN —
    the survey's 'compare with tolerance' answer to viewpoint jitter."""
    h, w, _ = a.shape
    if tol == 0:
        return 1.0 - np.einsum("hwd,hwd->hw", a, b)
    out = np.empty((h, w), dtype=np.float32)
    for i in range(h):
        for j in range(w):
            i0, i1 = max(0, i - tol), min(h, i + tol + 1)
            j0, j1 = max(0, j - tol), min(w, j + tol + 1)
            sims = np.einsum("d,hwd->hw", a[i, j], b[i0:i1, j0:j1])
            out[i, j] = 1.0 - sims.max()
    return out
