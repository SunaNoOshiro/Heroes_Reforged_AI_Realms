#!/usr/bin/env python3
"""Structural checks for one generated frame.

usage:
  python3 verify_frame.py FRAME.png [--prev PREV.png] [--base BASE.png]
                          [--contact-sheet OUT.png]

Detects the flat chroma background from the canvas corners, finds the
creature's foreground bounding box, and compares it against the
previous frame. Appends PASS / WARN / FAIL lines to
reports/verification_notes.md.

  FAIL  file missing, unreadable, or no foreground found
  WARN  canvas dimensions differ from base
  WARN  scale jump   — bbox height differs > 8 % from previous frame
  WARN  baseline drift — bbox bottom differs > 3 % of canvas height
  WARN  horizontal drift — bbox centre-x differs > 6 % of canvas width

WARN means "look at it", not "rejected": idle motion legitimately moves
the bbox a little. Exit code is 1 only on FAIL.
"""

import argparse
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops

import chroma_known

ROOT = Path(__file__).resolve().parent.parent
NOTES = ROOT / "reports" / "verification_notes.md"

FG_THRESHOLD = 60          # colour distance from bg that counts as creature
SCALE_TOL = 0.08           # bbox height ratio tolerance vs previous frame
BASELINE_TOL = 0.03        # bbox bottom drift tolerance (× canvas height)
DRIFT_TOL = 0.06           # bbox centre-x drift tolerance (× canvas width)


def bg_color(img, known=None):
    """The flat chroma colour — canonical when `known`, else voting."""
    bg = chroma_known.robust_bg(np.asarray(img, dtype=np.float32), known)
    return tuple(int(round(v)) for v in bg)


def fg_bbox(img, known=None):
    """Bounding box of pixels further than FG_THRESHOLD from the bg colour."""
    flat = Image.new("RGB", img.size, bg_color(img, known))
    diff = ImageChops.difference(img, flat).convert("L")
    mask = diff.point(lambda v: 255 if v > FG_THRESHOLD // 3 else 0)
    return mask.getbbox()


def load(path):
    return Image.open(path).convert("RGB")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("frame")
    ap.add_argument("--prev")
    ap.add_argument("--base")
    ap.add_argument("--contact-sheet")
    args = ap.parse_args()

    lines = []
    name = Path(args.frame).name
    fail = False

    if not Path(args.frame).is_file():
        lines.append(f"- FAIL `{name}`: file does not exist")
        fail = True
    else:
        img = load(args.frame)
        w, h = img.size
        box = fg_bbox(img, chroma_known.known_chroma(args.frame))
        if box is None:
            lines.append(f"- FAIL `{name}`: no foreground found (blank canvas?)")
            fail = True
        else:
            x0, y0, x1, y1 = box
            lines.append(
                f"- PASS `{name}`: {w}x{h}, creature bbox {x1 - x0}x{y1 - y0}"
                f" at ({x0},{y0}), baseline y={y1}"
            )

            if args.base and Path(args.base).is_file():
                bw, bh = load(args.base).size
                if (w, h) != (bw, bh):
                    lines.append(
                        f"- WARN `{name}`: canvas {w}x{h} differs from base {bw}x{bh}"
                    )

            if args.prev and Path(args.prev).is_file() and args.prev != args.frame:
                pimg = load(args.prev)
                pbox = fg_bbox(pimg, chroma_known.known_chroma(args.frame))
                if pbox:
                    px0, py0, px1, py1 = pbox
                    ph = py1 - py0
                    scale = abs((y1 - y0) - ph) / max(ph, 1)
                    if scale > SCALE_TOL:
                        lines.append(
                            f"- WARN `{name}`: scale jump {scale:.0%} vs previous"
                            f" (bbox height {y1 - y0} vs {ph})"
                        )
                    baseline = abs(y1 - py1) / h
                    if baseline > BASELINE_TOL:
                        lines.append(
                            f"- WARN `{name}`: baseline drift {baseline:.0%}"
                            f" (bottom y={y1} vs {py1})"
                        )
                    drift = abs((x0 + x1) / 2 - (px0 + px1) / 2) / w
                    if drift > DRIFT_TOL:
                        lines.append(
                            f"- WARN `{name}`: horizontal drift {drift:.0%} vs previous"
                        )

            if args.contact_sheet:
                panels = [
                    load(p)
                    for p in [args.base, args.prev, args.frame]
                    if p and Path(p).is_file()
                ]
                ph = max(p.size[1] for p in panels)
                sheet = Image.new(
                    "RGB", (sum(p.size[0] for p in panels), ph), (32, 32, 32)
                )
                x = 0
                for p in panels:
                    sheet.paste(p, (x, ph - p.size[1]))
                    x += p.size[0]
                Path(args.contact_sheet).parent.mkdir(parents=True, exist_ok=True)
                sheet.save(args.contact_sheet)
                lines.append(f"  - contact sheet: {args.contact_sheet}")

    NOTES.parent.mkdir(parents=True, exist_ok=True)
    with NOTES.open("a") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(1 if fail else 0)


if __name__ == "__main__":
    main()
