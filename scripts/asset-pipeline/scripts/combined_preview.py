#!/usr/bin/env python3
"""One continuous animation: idle -> move -> attack -> hit -> death.

usage: python3 combined_preview.py [--dir=DIR]

All 40 frames (5 animations x 8) are keyed with the shared chroma_key
algorithm and composited onto ONE canvas with ONE scale and ONE
ground line — so any scale or proportion jump between animations
shows as a visible pop at the seam. Alignment: animations with
plantable feet pin the foot-contact span (body-centring makes the
creature skate sideways whenever its silhouette extends); move
(alternating feet) and rows with lying poses centre on the body.
Death's last frame holds for a second before the loop restarts.

output: images/final/combined_preview.gif
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

import chroma_known
from chroma_key import keyed_rgba

ROOT = Path(__file__).resolve().parent.parent
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
KNOWN = chroma_known.known_chroma(IMAGES)  # canonical chroma, shared by every stage
OUT = IMAGES / "final" / "combined_preview.gif"
ANIMS = ["idle", "move", "attack", "hit", "death"]
FRAME_MS = 125
HOLD_MS = 1000
PAD = 16


def pick_frame(anim, i):
    name = f"frame_{i:02d}.png"
    corrected = IMAGES / "corrected" / anim / name
    return corrected if corrected.is_file() else IMAGES / "frames" / anim / name


def contact_anchor_x(rgba, box, band=12):
    a = np.asarray(rgba)[:, :, 3]
    cols = np.nonzero((a[max(0, box[3] - band):box[3], :] > 128).any(axis=0))[0]
    if not cols.size:
        return (box[0] + box[2]) / 2, 0
    return (cols.min() + cols.max()) / 2, cols.max() - cols.min()


def main():
    keyed, anim_of = [], []
    for anim in ANIMS:
        for i in range(1, 9):
            path = pick_frame(anim, i)
            if not path.is_file():
                raise SystemExit(f"FAIL: missing frame {path}")
            keyed.append(keyed_rgba(Image.open(path).convert("RGB"), known=KNOWN))
            anim_of.append(anim)

    boxes = [f.getchannel("A").getbbox() or (0, 0, *f.size) for f in keyed]
    spans = [contact_anchor_x(f, b) for f, b in zip(keyed, boxes)]
    # per animation: pin feet when every frame has a plantable contact
    # span (not move — alternating feet; not rows with lying poses)
    pin = {}
    for anim in ANIMS:
        idx = [k for k, a in enumerate(anim_of) if a == anim]
        pin[anim] = anim != "move" and all(
            spans[k][1] < 0.6 * (boxes[k][2] - boxes[k][0]) for k in idx
        )
    ground = max(b[3] for b in boxes)
    offs = [
        -spans[k][0] if pin[anim_of[k]] else -(boxes[k][0] + boxes[k][2]) / 2
        for k in range(len(keyed))
    ]
    dys = [ground - b[3] for b in boxes]             # shared ground line
    gx0 = min(b[0] + o for b, o in zip(boxes, offs))
    gx1 = max(b[2] + o for b, o in zip(boxes, offs))
    gy0 = min(b[1] + dy for b, dy in zip(boxes, dys))
    gy1 = max(b[3] + dy for b, dy in zip(boxes, dys))
    W, H = int(gx1 - gx0) + 2 * PAD, int(gy1 - gy0) + 2 * PAD

    frames = []
    for rgba, off, dy in zip(keyed, offs, dys):
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        canvas.paste(rgba, (int(round(off - gx0)) + PAD, int(dy - gy0) + PAD), rgba)
        p = canvas.convert("RGB").quantize(colors=255, method=Image.FASTOCTREE)
        hole = canvas.getchannel("A").point(lambda a: 255 if a < 128 else 0)
        p.paste(255, hole)
        frames.append(p)

    durations = [FRAME_MS] * (len(frames) - 1) + [HOLD_MS]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    frames[0].save(
        OUT,
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        loop=0,
        transparency=255,
        disposal=2,
    )
    print(f"OK: {OUT} ({W}x{H}, {len(frames)} frames)")


if __name__ == "__main__":
    main()
