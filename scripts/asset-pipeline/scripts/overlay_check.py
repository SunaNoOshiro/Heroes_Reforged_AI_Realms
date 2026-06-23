#!/usr/bin/env python3
"""Onion-skin proportion check for ONE animation.

usage: python3 overlay_check.py [anim] [--dir=DIR]

Superimposes all 8 frames of an animation, bottom-centre aligned,
each frame tinted with its own colour at low opacity — frame-to-frame
proportion drift shows up as coloured halos around the body. Prints a
per-frame table (creature bbox height/width, body area) so the drift
is quantified, with the row median and worst deviation.

output: reports/<anim>_overlay.png   (next to the images dir)
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

import chroma_known

ROOT = Path(__file__).resolve().parent.parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
ANIM = ARGS[0] if ARGS else "idle"
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
REPORTS = IMAGES.parent / "reports"
KNOWN = chroma_known.known_chroma(IMAGES)  # canonical chroma, shared by every stage

TINTS = [
    (255, 80, 80), (255, 170, 60), (250, 240, 80), (110, 240, 110),
    (90, 220, 240), (110, 130, 255), (200, 110, 255), (255, 255, 255),
]


def pick_frame(i):
    name = f"frame_{i:02d}.png"
    corrected = IMAGES / "corrected" / ANIM / name
    return corrected if corrected.is_file() else IMAGES / "frames" / ANIM / name


def creature_mask(arr):
    bg = chroma_known.robust_bg(arr, KNOWN)
    return np.sqrt(((arr - bg) ** 2).sum(axis=2)) > 60


def main():
    masks, names = [], []
    for i in range(1, 9):
        path = pick_frame(i)
        if not path.is_file():
            raise SystemExit(f"FAIL: missing {path}")
        masks.append(creature_mask(np.asarray(Image.open(path).convert("RGB")).astype(float)))
        names.append(path.name)

    boxes = []
    for m in masks:
        ys, xs = np.nonzero(m)
        boxes.append((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1, int(m.sum())))

    W = max(b[2] - b[0] for b in boxes) + 40
    H = max(b[3] - b[1] for b in boxes) + 40
    canvas = np.zeros((H, W, 3), dtype=float)

    heights = [b[3] - b[1] for b in boxes]
    widths = [b[2] - b[0] for b in boxes]
    med_h, med_w = np.median(heights), np.median(widths)
    med_a = np.median([b[4] for b in boxes])
    print(f"{'frame':12s} {'h':>5s} {'w':>5s} {'area':>8s} {'h dev':>6s} {'w dev':>6s} {'a dev':>6s}")
    for (x0, y0, x1, y1, area), m, name, tint in zip(boxes, masks, names, TINTS):
        crop = m[y0:y1, x0:x1]
        # bottom-centre aligned, like the assembler
        ox = (W - (x1 - x0)) // 2
        oy = H - 20 - (y1 - y0)
        region = canvas[oy:oy + crop.shape[0], ox:ox + crop.shape[1]]
        region[crop] += np.array(tint, dtype=float) * 0.30
        h, w = y1 - y0, x1 - x0
        print(
            f"{name:12s} {h:5d} {w:5d} {area:8d}"
            f" {(h - med_h) / med_h:+6.0%} {(w - med_w) / med_w:+6.0%}"
            f" {(area - med_a) / med_a:+6.0%}"
        )

    REPORTS.mkdir(parents=True, exist_ok=True)
    out = REPORTS / f"{ANIM}_overlay.png"
    Image.fromarray(np.clip(canvas, 0, 255).astype("uint8")).save(out)
    print(f"OK: {out}")


if __name__ == "__main__":
    main()
