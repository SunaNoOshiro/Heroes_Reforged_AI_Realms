#!/usr/bin/env python3
"""Export a creature's animations as engine-ready transparent assets.

usage: python3 export_creature.py [--dir=DIR]   (default: the template)

For each animation, every frame is keyed with the shared chroma_key
algorithm, all five animations are placed on ONE common creature scale
(idle anchors it) and one shared ground baseline, and the result is
written in main-pipeline-friendly form:

  export/<anim>/frame_01..08.png   full-alpha RGBA frames, equal canvas
                                   per animation, baseline-aligned
  export/<anim>_strip.png          the 8 frames as one horizontal
                                   transparent strip (equal cells)
  export/manifest.json             per-anim cell size, baseline y,
                                   frame count, fps hint, loop flag

The manifest carries everything a sprite-sheet consumer needs; alpha
is full 8-bit (unlike the 1-bit GIF previews).
"""

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

import chroma_known
from chroma_key import keyed_rgba

ROOT = Path(__file__).resolve().parent.parent
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
IMAGES = (ROOT / FLAGS["dir"]).resolve() if "dir" in FLAGS else ROOT / "images"
EXPORT = IMAGES.parent / "export" if "dir" in FLAGS else ROOT / "export"
KNOWN = chroma_known.known_chroma(IMAGES)  # canonical chroma, shared by every stage
ANIMS = ["idle", "move", "attack", "hit", "death"]
LOOPS = {"idle": True, "move": True, "attack": False, "hit": False, "death": False}
PAD = 8
FPS = 8


def pick_frame(anim, i):
    name = f"frame_{i:02d}.png"
    corrected = IMAGES / "corrected" / anim / name
    return corrected if corrected.is_file() else IMAGES / "frames" / anim / name


def load_keyed(anim):
    frames = []
    for i in range(1, 9):
        path = pick_frame(anim, i)
        if not path.is_file():
            return []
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
    idle = load_keyed("idle")
    idle_h = int(np.median([alpha_bbox(f)[3] - alpha_bbox(f)[1] for f in idle])) if idle else 0
    manifest = {"fps": FPS, "idle_height_px": idle_h, "animations": {}}
    for anim in ANIMS:
        keyed = load_keyed(anim)
        if not keyed:
            print(f"skip {anim}: frames missing")
            continue
        boxes = [alpha_bbox(f) for f in keyed]
        spans = [contact_anchor_x(f, b) for f, b in zip(keyed, boxes)]
        pin_feet = anim != "move" and all(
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
        baseline = int(ground - gy0) + PAD

        out_dir = EXPORT / anim
        out_dir.mkdir(parents=True, exist_ok=True)
        strip = Image.new("RGBA", (W * 8, H), (0, 0, 0, 0))
        for i, (rgba, off, dy) in enumerate(zip(keyed, offs, dys)):
            canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            canvas.paste(rgba, (int(round(off - gx0)) + PAD, int(dy - gy0) + PAD), rgba)
            canvas.save(out_dir / f"frame_{i + 1:02d}.png")
            strip.paste(canvas, (i * W, 0))
        strip.save(EXPORT / f"{anim}_strip.png")

        manifest["animations"][anim] = {
            "frames": len(keyed),
            "cell": [W, H],
            "baseline_y": baseline,
            "loop": LOOPS[anim],
            "strip": f"{anim}_strip.png",
        }
        print(f"{anim}: cell {W}x{H}, baseline y={baseline}, strip {anim}_strip.png")

    (EXPORT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"OK: {EXPORT / 'manifest.json'}")


if __name__ == "__main__":
    main()
