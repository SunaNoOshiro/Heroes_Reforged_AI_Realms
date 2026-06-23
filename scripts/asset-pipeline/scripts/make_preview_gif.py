#!/usr/bin/env python3
"""Build a looping TRANSPARENT animated GIF preview of one animation.

usage: python3 make_preview_gif.py [anim] [--dir=DIR]

Frames are keyed with the shared chroma_key algorithm, aligned in a
shared space (ground line; foot-contact pin except for walk-in-place
and lying poses), composited onto one tight transparent canvas, and
rendered at ONE GLOBAL SCALE per creature — every animation's GIF
shows the creature at exactly idle's scale, so previews are directly
comparable. GIF transparency is 1-bit (alpha >= 128 is opaque).

output: images/final/<anim>_preview.gif
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

import chroma_known
from chroma_key import keyed_rgba

ROOT = Path(__file__).resolve().parent.parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
ANIM = ARGS[0] if ARGS else "idle"
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
KNOWN = chroma_known.known_chroma(IMAGES)  # canonical chroma, shared by every stage
OUT = IMAGES / "final" / f"{ANIM}_preview.gif"
TARGET_IDLE_H = 320   # display height of the idle creature, all anims share it
FRAME_MS = 125        # ~8 fps
PAD = 16


def pick_frame(anim, i):
    name = f"frame_{i:02d}.png"
    corrected = IMAGES / "corrected" / anim / name
    return corrected if corrected.is_file() else IMAGES / "frames" / anim / name


def load_keyed(anim):
    frames = []
    for i in range(1, 9):
        path = pick_frame(anim, i)
        if not path.is_file():
            raise SystemExit(f"FAIL: missing frame {path}")
        frames.append(keyed_rgba(Image.open(path).convert("RGB"), known=KNOWN))
    return frames


def alpha_bbox(rgba):
    return rgba.getchannel("A").getbbox() or (0, 0, rgba.size[0], rgba.size[1])


def contact_anchor_x(rgba, box, band=12):
    a = np.asarray(rgba)[:, :, 3]
    cols = np.nonzero((a[max(0, box[3] - band):box[3], :] > 128).any(axis=0))[0]
    if not cols.size:
        return (box[0] + box[2]) / 2, 0
    return (cols.min() + cols.max()) / 2, cols.max() - cols.min()


def main():
    # one global scale per creature: idle's median height -> TARGET
    idle_heights = [alpha_bbox(f)[3] - alpha_bbox(f)[1] for f in load_keyed("idle")]
    scale = TARGET_IDLE_H / float(np.median(idle_heights))

    keyed = load_keyed(ANIM)
    if abs(scale - 1.0) > 0.02:
        keyed = [
            f.resize((round(f.size[0] * scale), round(f.size[1] * scale)), Image.LANCZOS)
            for f in keyed
        ]

    boxes = [alpha_bbox(f) for f in keyed]
    spans = [contact_anchor_x(f, b) for f, b in zip(keyed, boxes)]
    # pin the foot-contact span — but not for walk-in-place (alternating
    # feet) and not when any frame lies down (span ~= whole body)
    pin_feet = ANIM != "move" and all(
        w < 0.6 * (b[2] - b[0]) for (_, w), b in zip(spans, boxes)
    )

    ground = max(b[3] for b in boxes)
    offs = [
        -anchor if pin_feet else -(b[0] + b[2]) / 2
        for b, (anchor, _) in zip(boxes, spans)
    ]
    dys = [ground - b[3] for b in boxes]
    gx0 = min(b[0] + o for b, o in zip(boxes, offs))
    gx1 = max(b[2] + o for b, o in zip(boxes, offs))
    gy0 = min(b[1] + dy for b, dy in zip(boxes, dys))
    gy1 = max(b[3] + dy for b, dy in zip(boxes, dys))
    W, H = int(gx1 - gx0) + 2 * PAD, int(gy1 - gy0) + 2 * PAD

    frames = []
    for rgba, off, dy in zip(keyed, offs, dys):
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        canvas.paste(rgba, (int(round(off - gx0)) + PAD, int(dy - gy0) + PAD), rgba)
        # GIF: palette mode with one reserved transparent index
        p = canvas.convert("RGB").quantize(colors=255, method=Image.FASTOCTREE)
        hole = canvas.getchannel("A").point(lambda a: 255 if a < 128 else 0)
        p.paste(255, hole)
        frames.append(p)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    frames[0].save(
        OUT,
        save_all=True,
        append_images=frames[1:],
        duration=FRAME_MS,
        loop=0,
        transparency=255,
        disposal=2,
    )
    print(f"OK: {OUT} ({W}x{H} @ scale {scale:.2f}, {len(frames)} frames)")


if __name__ == "__main__":
    main()
