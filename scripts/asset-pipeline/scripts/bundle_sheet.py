#!/usr/bin/env python3
"""Bundle all five animation rows into one proportion-check sheet.

usage: python3 bundle_sheet.py [--dir=DIR]

Stacks the five final rows (idle, move, attack, hit, death) at 1:1
pixel scale with a labelled gutter, so cross-animation scale and
proportion drift is visible at a glance. Also measures each row's
creatures (alpha bbox per cell of the chroma row) and prints a table:
median creature height, width, and the scale factor each row would
need to match the idle row.

output: images/final/all_animations_sheet.png
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
FINAL = IMAGES / "final"
ANIMS = ["idle", "move", "attack", "hit", "death"]
GUTTER = 140
GAP = 12


def cell_boxes(chroma_path):
    """Alpha bbox (w, h) of the creature in each of the 8 cells."""
    a = np.asarray(Image.open(chroma_path).convert("RGBA"))[:, :, 3]
    h, w = a.shape
    cw = w // 8
    boxes = []
    for i in range(8):
        cell = a[:, i * cw:(i + 1) * cw] > 64
        ys, xs = np.nonzero(cell)
        if ys.size:
            boxes.append((xs.max() - xs.min() + 1, ys.max() - ys.min() + 1))
    return boxes


def main():
    rows, stats = [], {}
    for anim in ANIMS:
        flat = FINAL / f"{anim}_8_frame_row.png"
        chroma = FINAL / f"{anim}_8_frame_row_chroma.png"
        if not flat.is_file():
            print(f"skip {anim}: {flat} missing")
            continue
        rows.append((anim, Image.open(flat).convert("RGB")))
        boxes = cell_boxes(chroma)
        stats[anim] = (
            int(np.median([b[1] for b in boxes])),
            int(np.median([b[0] for b in boxes])),
            len(boxes),
        )

    sheet_w = GUTTER + max(img.size[0] for _, img in rows)
    sheet_h = sum(img.size[1] for _, img in rows) + GAP * (len(rows) - 1)
    sheet = Image.new("RGB", (sheet_w, sheet_h), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)

    ref_h = stats.get("idle", (1,))[0]
    y = 0
    print(f"{'anim':8s} {'med h':>6s} {'med w':>6s} {'cells':>5s} {'scale vs idle':>14s}")
    for anim, img in rows:
        sheet.paste(img, (GUTTER, y))
        med_h, med_w, n = stats[anim]
        factor = ref_h / med_h if med_h else 0
        draw.text((10, y + img.size[1] // 2 - 16), anim, fill=(230, 230, 230))
        draw.text((10, y + img.size[1] // 2 + 2), f"h={med_h}", fill=(160, 160, 160))
        print(f"{anim:8s} {med_h:6d} {med_w:6d} {n:5d} {factor:14.2f}")
        y += img.size[1] + GAP

    out = FINAL / "all_animations_sheet.png"
    sheet.save(out)
    print(f"OK: {out} ({sheet_w}x{sheet_h})")


if __name__ == "__main__":
    main()
