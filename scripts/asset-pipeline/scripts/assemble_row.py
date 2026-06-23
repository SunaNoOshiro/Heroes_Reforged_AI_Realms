#!/usr/bin/env python3
"""Assemble the 8 approved frames of one animation into a sprite row.

usage: python3 assemble_row.py [anim] [--anchor=feet|center] [--dir=DIR]

--dir points at an alternate images directory (default: images/ at the
repo of this script) — e.g. --dir=creatures/sky-quetzal/images to
assemble a stage-2 creature. frames/, corrected/, and final/ live
under it; QC composites go to its sibling reports/ directory.

anim defaults to "idle". Horizontal anchor defaults to "feet" (cells
align on the foot-contact span, so planted feet never skate and a
lunge's reach reads as real travel); "move" defaults to "center"
(a walk-in-place alternates its planted foot, so contact-span
anchoring would jitter — its cells centre on the body instead).

Frame i comes from images/corrected/<anim>/frame_0i.png when present,
else images/frames/<anim>/frame_0i.png. Each frame's flat background is
detected from its corners and keyed out; the creature is cropped to its
foreground bbox, then every creature is bottom-centre aligned on a
shared baseline inside equal-sized cells.

Keying is the shared algorithm in chroma_key.py (euclidean distance,
border-connected keying with interior protection, edge despill).

Cells get generous padding and the flat row carries thin frame-divider
lines, so a downstream AI generation reading the sheet never mixes two
frames. The transparent row keeps the same cell grid but no lines.

outputs:
  images/final/<anim>_8_frame_row.png         flat #00B140 bg + dividers
  images/final/<anim>_8_frame_row_chroma.png  transparent bg, no lines
  reports/<anim>_row_qc_magenta.png           row over magenta (hole check)
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

import chroma_known
from chroma_key import bg_color, keyed_rgba

ROOT = Path(__file__).resolve().parent.parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
ANIM = ARGS[0] if ARGS else "idle"
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
ANCHOR = FLAGS.get("anchor", "center" if ANIM == "move" else "feet")
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
FINAL = IMAGES / "final"
REPORTS = IMAGES.parent / "reports"
# Canonical per-creature chroma (env CHROMA_HEX > chroma.json >
# description.md), NOT a hardcoded green — a magenta/blue pack assembled
# with green fill + a green keying threshold loses its body pixels.
KNOWN = chroma_known.known_chroma(IMAGES)
CHROMA = KNOWN if KNOWN is not None else (0, 177, 64)  # #00B140 fallback
PAD = 48               # px of breathing room inside each cell
SEP_W = 4              # divider line width between cells (flat row only)
SEP_COLOR = (48, 48, 48)
CONTACT_BAND = 12      # bottom rows of the crop that count as ground contact


def pick_frame(i):
    name = f"frame_{i:02d}.png"
    corrected = IMAGES / "corrected" / ANIM / name
    return corrected if corrected.is_file() else IMAGES / "frames" / ANIM / name


def contact_anchor_x(cell):
    """Centre and width of the ground-contact span (bottom CONTACT_BAND
    rows). A span nearly as wide as the creature means a lying pose —
    there are no feet to pin, so the caller must not anchor on it."""
    a = np.asarray(cell)[:, :, 3]
    cols = np.nonzero((a[-CONTACT_BAND:, :] > 200).any(axis=0))[0]
    if not cols.size:
        return cell.size[0] / 2, 0
    return (cols.min() + cols.max()) / 2, cols.max() - cols.min()


def main():
    cells = []
    for i in range(1, 9):
        path = pick_frame(i)
        if not path.is_file():
            raise SystemExit(f"FAIL: missing frame {path}")
        rgba = keyed_rgba(Image.open(path).convert("RGB"), known=KNOWN)
        a = np.asarray(rgba)[:, :, 3]
        creature = a > 0
        semi = ((a > 0) & (a < 255)).sum() / max(creature.sum(), 1)
        box = rgba.getchannel("A").getbbox()
        if box is None:
            raise SystemExit(f"FAIL: no foreground in {path}")
        cells.append((path.name, rgba.crop(box), semi))

    cell_h = max(c.size[1] for _, c, _ in cells) + 2 * PAD
    anchor = ANCHOR
    if anchor == "feet":
        spans = [contact_anchor_x(c) for _, c, _ in cells]
        if any(w > 0.6 * c.size[0] for (_, c, _), (_, w) in zip(cells, spans)):
            anchor = "center"  # lying pose somewhere — no feet to pin
            print("anchor=feet degenerate (lying pose); using center")
    if anchor == "feet":
        anchors = [a for a, _ in spans]
        left = max(anchors)
        right = max(c.size[0] - a for (_, c, _), a in zip(cells, anchors))
        cell_w = int(left + right) + 2 * PAD
    else:
        cell_w = max(c.size[0] for _, c, _ in cells) + 2 * PAD

    row = Image.new("RGBA", (cell_w * 8, cell_h), (0, 0, 0, 0))
    for i, (name, c, semi) in enumerate(cells):
        if anchor == "feet":  # pin the foot-contact span, feet never skate
            x = i * cell_w + PAD + int(round(left - anchors[i]))
        else:                 # centre on the body (walk-in-place / lying)
            x = i * cell_w + (cell_w - c.size[0]) // 2
        y = cell_h - PAD - c.size[1]                  # feet on shared baseline
        row.paste(c, (x, y), c)
        print(f"cell {i + 1}: {name} {c.size[0]}x{c.size[1]}, semi-transparent {semi:.1%}")

    FINAL.mkdir(parents=True, exist_ok=True)
    row.save(FINAL / f"{ANIM}_8_frame_row_chroma.png")

    flat = Image.new("RGBA", row.size, CHROMA + (255,))
    flat.alpha_composite(row)
    flat = flat.convert("RGB")
    draw = ImageDraw.Draw(flat)
    for i in range(1, 8):  # divider line on each interior cell boundary
        x = i * cell_w
        draw.rectangle([x - SEP_W // 2, 0, x + SEP_W // 2 - 1, cell_h - 1], fill=SEP_COLOR)
    flat.save(FINAL / f"{ANIM}_8_frame_row.png")

    REPORTS.mkdir(parents=True, exist_ok=True)
    # backdrop = inverse of the source chroma, so leftover bg-colored
    # pixels and holes are visible whatever colour was keyed
    qc_color = tuple(255 - v for v in bg_color(Image.open(pick_frame(1)).convert("RGB"), known=KNOWN))
    qc = Image.new("RGBA", row.size, qc_color + (255,))
    qc.alpha_composite(row)
    qc.convert("RGB").save(REPORTS / f"{ANIM}_row_qc_magenta.png")

    print(f"OK: {FINAL / f'{ANIM}_8_frame_row.png'} ({cell_w * 8}x{cell_h}, cell {cell_w}x{cell_h})")
    print(f"OK: {FINAL / f'{ANIM}_8_frame_row_chroma.png'}")
    print(f"QC: {REPORTS / f'{ANIM}_row_qc_magenta.png'}")


if __name__ == "__main__":
    main()
