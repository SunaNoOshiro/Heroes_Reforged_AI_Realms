#!/usr/bin/env python3
"""Lock a stage-2 creature's perceived size so it never grows or shrinks
between animation frames.

usage: python3 normalize_scale.py --dir=creatures/<slug>/images

Stage-2 rows are independent generations, so each frame is drawn at a
slightly different scale; left alone the creature visibly PULSES across
an animation. The fix follows one rule:

    PERCEIVED SIZE = TORSO MASS

The silhouette's bounding box and total area both swing with the pose (a
lunge throws an arm out, a raised weapon fakes height) — so neither is a
stable size. The TORSO CORE does not: erode the silhouette to peel away
thin limbs / weapons / tails / projectiles and the largest surviving
blob is the body core, which stays put through every pose.

PASS 1 — PER-FRAME SIZE EQUALIZATION: each animation is generated as
its own row at its own scale AND the generator routinely draws the
mid-action frames (an attack swing, a hit recoil) smaller than the
standing frames — so the creature visibly grows and shrinks. Scale
EVERY non-death frame so its TORSO MASS (eroded body core, not full
silhouette area) matches the idle+move median, holding one perceived
body size through the whole sheet. Torso mass is pose-invariant: a
thrown limb, a raised staff, or a LYING pose no longer fakes the size
(full area did, which is what shrank lying death frames into specks).
It is scale-equivariant (scaling by f changes the core by ~f^2, so the
correction converges in one step); a clamp keeps a genuinely
limb-extended frame from being squashed. DEATH rides ONE row factor set
by its FULLEST (pre-collapse) frame so it ENTERS death at idle body
size and the later frames still dwindle as the creature collapses —
never re-inflated frame by frame.

PASS 2 — GLOBAL STANDARD: scale every frame uniformly so the idle
creature stands TARGET_IDLE_H px tall — sets the absolute size so rows,
exports, and previews share one scale.

Rerun assemble_row.py / make_preview_gif.py afterwards. Running this
twice is safe: areas already match, so factors collapse to ~1.0.
"""

import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

import chroma_known

ROOT = Path(__file__).resolve().parent.parent
FLAGS = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
if "dir" not in FLAGS:
    raise SystemExit("usage: normalize_scale.py --dir=creatures/<slug>/images")
IMAGES = (ROOT / FLAGS["dir"]).resolve()
KNOWN = chroma_known.known_chroma(IMAGES)  # canonical chroma, shared by every stage
ANIMS = ["idle", "move", "attack", "hit", "death"]
CLAMP = (0.5, 2.0)
FRAME_CLAMP = (0.6, 1.6)  # per-frame equalization never over-corrects this far
HEQ_FLOOR = 0.65          # height-equalize never shrinks a frame past this
TARGET_IDLE_H = 320   # global standard: idle creature height in px

# Death scaling is tunable because the "right" corpse size is a judgement call:
#   anchored  — one row factor on the fullest frame; death ENTERS at living
#               size then collapses NATURALLY (late frames small). Smallest.
#   perframe  — equalize EACH death frame toward the body target, capped at
#               NORM_DEATH_CAP. cap 1.3 = corpse stays fairly substantial;
#               cap 1.6 = full-bodied lying corpse (largest). Bigger cap =
#               bigger corpse.
DEATH_MODE = os.environ.get("NORM_DEATH_MODE", "perframe")   # anchored | perframe
DEATH_CAP = float(os.environ.get("NORM_DEATH_CAP", "1.3"))


def frame_files(base, anim):
    """The 8 frame paths, corrected/ overriding frames/."""
    paths = []
    for i in range(1, 9):
        name = f"frame_{i:02d}.png"
        corrected = base / "corrected" / anim / name
        paths.append(corrected if corrected.is_file() else base / "frames" / anim / name)
    return [p for p in paths if p.is_file()]


def silhouette(path):
    """Boolean creature mask for one frame (canonical chroma keyed out)."""
    arr = np.asarray(Image.open(path).convert("RGB")).astype(float)
    bg = chroma_known.robust_bg(arr, KNOWN)
    return np.sqrt(((arr - bg) ** 2).sum(axis=2)) > 60


def measure_height(path):
    """Creature bounding-box height in px (for the global standard)."""
    ys = np.nonzero(silhouette(path).any(axis=1))[0]
    return int(ys.max() - ys.min() + 1) if ys.size else 0


def measure_area(path):
    """Creature silhouette area in px — scale-equivariant size proxy."""
    return float(silhouette(path).sum())


def measure_torso_mass(path):
    """Pose-invariant size = TORSO CORE area (px). Erode the silhouette to
    peel away thin limbs / weapons / tails / spread wings / projectiles, then
    take the largest surviving blob — the body core. Unlike full area this does
    NOT swing with a thrown limb or a raised staff, and a LYING pose (large,
    flat silhouette but small body) is no longer read as 'big' and shrunk (the
    old area-based death-too-small bug). Scale-equivariant like area: the erode
    radius tracks body size, so scaling a frame by f scales the core by ~f^2 and
    sqrt(target/core) converges in one step. Falls back to area for a creature
    too thin to survive erosion."""
    sil = silhouette(path)
    if sil.sum() == 0:
        return 0.0
    ys, xs = np.nonzero(sil)
    bw = xs.max() - xs.min() + 1
    bh = ys.max() - ys.min() + 1
    r = max(2, min(min(bw, bh) // 14, 10))   # peel thin extremities, capped
    er = ndimage.binary_erosion(sil, iterations=r)
    if er.sum() == 0:
        return float(sil.sum())              # too thin — use area
    lab, n = ndimage.label(er)
    if n == 0:
        return float(sil.sum())
    sizes = ndimage.sum_labels(np.ones_like(lab), lab, range(1, n + 1))
    return float(sizes.max())


def resize(path, factor):
    img = Image.open(path).convert("RGB")
    size = (round(img.size[0] * factor), round(img.size[1] * factor))
    img.resize(size, Image.LANCZOS).save(path)


def _clamp(f, lo_hi=CLAMP):
    return min(max(f, lo_hi[0]), lo_hi[1])


def main():
    # PASS 1 — PER-FRAME SIZE EQUALIZATION: scale every non-death frame so
    # its silhouette area matches the idle median, holding one perceived
    # size across the whole sheet (the generator draws mid-action frames
    # smaller). Death rides ONE row factor set by its fullest frame so the
    # collapse still dwindles.
    idle_paths = frame_files(IMAGES, "idle")
    move_paths = frame_files(IMAGES, "move")
    if not idle_paths:
        raise SystemExit("normalize_scale: no idle frames to anchor against")
    # cross-row body-size target = median TORSO MASS over the standing rows
    # (idle + move). One target for the whole creature so death cannot drift.
    ref_masses = [measure_torso_mass(p) for p in (idle_paths + move_paths)]
    ref_masses = [m for m in ref_masses if m > 0]
    target = float(np.median(ref_masses)) if ref_masses else 0.0
    print(f"target torso mass = {target:.0f} px (idle+move median)")
    print(f"{'anim':8s} {'frame':>6s} {'torso':>9s} {'factor':>7s}")
    # idle / move / attack / hit: body size should be CONSTANT, so equalize
    # EACH frame's torso mass to the one target (kills the generator's
    # per-frame size pulsing).
    #
    # death: body size legitimately CHANGES (the creature is struck, falls,
    # and collapses). Per-frame equalization fought that and inflated the
    # collapsed frames -> "death too big". Instead apply ONE row factor that
    # sets the death's STANDING reference (its fullest = pre-collapse frame)
    # to the target, then let the generator's natural collapse progression
    # play out: death ENTERS at living body size and reads progressively
    # smaller as it falls — never a speck (old area bug), never blown up.
    for anim in ANIMS:
        paths = frame_files(IMAGES, anim)
        if not paths:
            continue
        masses = [measure_torso_mass(p) for p in paths]
        if anim == "death" and DEATH_MODE == "anchored":
            ref = max((m for m in masses if m > 0), default=0.0)
            f = _clamp(float(np.sqrt(target / ref))) if (ref and target) else 1.0
            print(f"{anim:8s} {'(row)':>6s} {ref:9.0f} {f:7.2f}")
            if abs(f - 1.0) >= 0.03:
                for p in paths:
                    resize(p, f)
        elif anim == "death":  # perframe, capped at DEATH_CAP
            for i, (p, m) in enumerate(zip(paths, masses), 1):
                if m <= 0 or not target:
                    continue
                f = _clamp(float(np.sqrt(target / m)), (FRAME_CLAMP[0], DEATH_CAP))
                if abs(f - 1.0) >= 0.03:
                    print(f"{anim:8s} {i:6d} {m:9.0f} {f:7.2f}")
                    resize(p, f)
        else:
            for i, (p, m) in enumerate(zip(paths, masses), 1):
                if m <= 0 or not target:
                    continue
                f = _clamp(float(np.sqrt(target / m)), FRAME_CLAMP)
                if abs(f - 1.0) >= 0.03:
                    print(f"{anim:8s} {i:6d} {m:9.0f} {f:7.2f}")
                    resize(p, f)

    # PASS 1.5 — HEIGHT EQUALIZE (sync silhouette HEIGHT within a phase).
    # Torso-mass equalization (PASS 1) keeps BODY mass constant but lets a
    # raised / stretched / staff-up pose stay much TALLER, so it reads bigger
    # than its neighbours — the "size mismatch between frames" the owner saw
    # (e.g. an idle frame at bbox-h 136 next to siblings at ~100). Within each
    # phase, shrink any frame whose silhouette HEIGHT exceeds the phase median
    # by more than the tolerance, toward the median (SHRINK-ONLY, floored, so a
    # frame is never enlarged here and never crushed past HEQ_FLOOR). LOOP
    # phases (idle/move) are kept tight — they must read identical; action
    # phases (attack/hit) get a looser tolerance so an intentional lunge/recoil
    # keeps some reach. DEATH is excluded — it collapses by design.
    print(f"{'anim':8s} {'h-eq':>6s} {'h':>5s} {'med':>5s} {'factor':>7s}")
    for anim, tol in (("idle", 1.10), ("move", 1.10), ("attack", 1.20), ("hit", 1.20)):
        paths = frame_files(IMAGES, anim)
        if not paths:
            continue
        heights = [measure_height(p) for p in paths]
        nz = [h for h in heights if h > 0]
        med = float(np.median(nz)) if nz else 0.0
        if med <= 0:
            continue
        # shrink each over-tall frame DOWN TO the tolerance ceiling (med*tol),
        # not merely by med/h — because to_pack.py scales the whole sheet by
        # the TALLEST frame, so an outlier left even slightly tall still
        # dominates and shrinks every sibling. Bringing outliers to ~med*tol
        # makes max-height ≈ median so to_pack's scale stays tight. Floored so
        # an extreme generation outlier isn't crushed to nothing.
        ceil = med * tol
        for p, h in zip(paths, heights):
            if h > ceil:
                f = max(HEQ_FLOOR, ceil / h)
                if f < 0.98:
                    print(f"{anim:8s} {'(h)':>6s} {h:5.0f} {med:5.0f} {f:7.2f}")
                    resize(p, f)

    # PASS 2 — GLOBAL STANDARD: bake one absolute scale (idle = TARGET_IDLE_H).
    idle_h = np.median([measure_height(p) for p in frame_files(IMAGES, "idle")])
    s = TARGET_IDLE_H / idle_h if idle_h else 1.0
    if abs(s - 1.0) >= 0.02:
        print(f"\nglobal standard: idle {idle_h:.0f}px -> {TARGET_IDLE_H}px (x{s:.2f})")
        for anim in ANIMS:
            for p in frame_files(IMAGES, anim):
                resize(p, s)
    else:
        print(f"\nglobal standard: idle already at {idle_h:.0f}px (~{TARGET_IDLE_H})")


if __name__ == "__main__":
    main()
