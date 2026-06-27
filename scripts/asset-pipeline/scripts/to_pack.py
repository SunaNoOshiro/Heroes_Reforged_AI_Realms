#!/usr/bin/env python3
"""Transcode an asset-pipeline creature export into pack-format assets.

usage:
  python3 to_pack.py <slug> --unit <unit_id> --pack <pack_id> [--repo <root>]

This is the INTEGRATION ADAPTER: it bridges the asset-pipeline generator
(which produces per-animation transparent frames on a common creature
scale) to the game's pack format consumed by the existing asset
pipeline (scripts/assets.mjs + the animation schema). It keeps every
contract intact:

- ONE uniform-grid sprite sheet, 6 cols x 5 rows (the creature-sprite
  role grid), one ANIMATION per row, 6 frames per row (8 source frames
  resampled to 6). Runtime + hi-Q (hi-Q cell exactly 2x runtime).
- ALL frames share ONE global pixel scale (the creature never grows /
  shrinks between animations) and a shared bottom baseline.
- A schema-valid <slug>.anim.json (frameSize, anchor, flat frame-index
  sequences, fps/loop, a damage event on the attack contact frame).
- A 1024x1024 transparent unit-reference.
- Manifest deliverable rows (id/kind/path/sha256) so `assets:done`
  can ledger them; sha256 stays the 64-zero placeholder (emberwild has
  no assets/index.json, so generate:asset-index leaves it untouched).

Outputs land under resources/packs/<pack>/. Run `assets:validate` then
`assets:done` on the 4 ids afterward.
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chroma_known  # noqa: E402
from chroma_key import keyed_rgba  # noqa: E402

ANIMS = ["idle", "move", "attack", "hit", "death"]
COLS, ROWS = 6, 5
PER_ROW = 6            # frames per animation row
TARGET_CELL_H = 144   # runtime cell height target (px), like ash_hound
ROUND_TO = 8          # round cell dims to a multiple of this (even -> clean 2x)
PAD_FRAC = 0.09       # padding around the global union inside a cell. All of
                      # it becomes TOP headroom (crops are bottom-aligned), so
                      # this also sets the clearance above the tallest frame —
                      # a death rear-up / hit-recoil — keeping it off the cell
                      # edge (defect B). Cancels out of the cell-dim math, so
                      # raising it never changes frameSize, only the margin.
BOTTOM_MARGIN = 3     # px gap below feet in the runtime cell

# Deterministic per-frame coherence guards (helpers below). These are the
# "fix the FLOW" knobs for the recurring sheet defects: a broken death frame
# blinking the creature out, and per-frame height pulses in the action rows.
DEATH_MIN_FRAC = 0.20      # a death frame whose opaque area is under this
                           # fraction of the row's valid-frame median is a
                           # broken "speck" -> hold the previous valid frame
                           # (defect A: the death-collapse blink-out).
ACTION_TALL_TOL = 1.12     # an attack/hit frame taller than this * phase
                           # median is reined in (defect C: recoil pulses up).
ACTION_SHORT_FLOOR = 0.85  # an attack/hit frame shorter than this * phase
                           # median is lifted back up (defect D: lunge hunch).
DEATH_TALL_RATIO = 1.25    # a death frame taller than this * idle-median height
                           # is a thin-limbed rear-up stealing the global scale
                           # (it sets the sheet's tallest frame, squashing every
                           # standing frame) -> cap it so the LIVING creature
                           # fills the cell. Only bites an egregious rear-up.

# per-sequence playback (frame count fixed at PER_ROW)
SEQ = {
    "idle":   {"fps": 8,  "loop": True},
    "move":   {"fps": 10, "loop": True},
    "attack": {"fps": 12, "loop": False},
    "hit":    {"fps": 12, "loop": False},
    "death":  {"fps": 8,  "loop": False},
}
ZERO_SHA = "0" * 64


def resample_indices(n_src, n_dst):
    """Evenly pick n_dst frame indices out of n_src (keeps endpoints)."""
    if n_src == n_dst:
        return list(range(n_src))
    return [round(i * (n_src - 1) / (n_dst - 1)) for i in range(n_dst)]


def load_frames(cdir, anim):
    """Load this animation's source frames (export/ preferred)."""
    src = cdir / "export" / anim
    if not src.is_dir():
        src = cdir / "images" / "frames" / anim
    paths = sorted(src.glob("frame_*.png"))
    if not paths:
        raise SystemExit(f"FAIL: no frames in {src}")
    idx = resample_indices(len(paths), PER_ROW)
    return [Image.open(paths[i]).convert("RGBA") for i in idx]


def despeckle_alpha(img, min_frac=0.01):
    """Drop small disconnected alpha islands (chroma-key specks) so the
    content bbox tracks the real creature, not a stray fragment.

    A single far-away speck inflates getbbox(), which pushes the creature
    into a corner of the reference/portrait and drags the speck into the
    crop. We keep the largest body component plus any island at least
    `min_frac` of its size (held weapons stay connected to the body, so
    they're part of the largest component; true specks are <<1%).
    """
    a = np.asarray(img.getchannel("A"))
    mask = a > 16
    lab, n = ndimage.label(mask)
    if n <= 1:
        return img
    sizes = ndimage.sum_labels(np.ones_like(lab), lab, range(1, n + 1))
    biggest = sizes.max()
    keep = [i + 1 for i, s in enumerate(sizes) if s >= min_frac * biggest]
    out = np.array(img)
    out[~np.isin(lab, keep), 3] = 0
    return Image.fromarray(out, "RGBA")


def content_bbox(img):
    b = img.getchannel("A").getbbox()
    return b or (0, 0, *img.size)


def round_to(v, m):
    return max(m, int(round(v / m)) * m)


def _alpha_area(img):
    return int((np.asarray(img.getchannel("A")) > 16).sum())


def _bbox_h(img):
    b = img.getchannel("A").getbbox()
    return (b[3] - b[1]) if b else 0


def repair_death_specks(frames, min_frac=DEATH_MIN_FRAC):
    """Hold-previous repair for a broken death frame (defect A).

    A death sequence collapses, so frames legitimately shrink — but the
    generator (or an over-aggressive chroma-key on a collapse pose) now and
    then emits ONE near-empty SPECK frame sandwiched between valid poses, so
    the creature blinks out of existence for a single frame. Detect any frame
    whose opaque area falls below `min_frac` of the row's valid-frame median
    and replace it with a copy of the nearest preceding valid frame (forward-
    fill; back-fill from the first valid frame when the speck leads the row).
    The corpse stays on screen and the collapse reads smoothly. Pure pixel
    arithmetic — deterministic, pose-free, and a no-op on a clean row.
    """
    areas = [_alpha_area(f) for f in frames]
    valid = sorted(a for a in areas if a > 0)
    if len(valid) < 2:
        return frames
    med = valid[len(valid) // 2]
    floor = max(1, int(min_frac * med))
    # seed from the first valid frame so a leading speck back-fills forward
    last_good = next((i for i, a in enumerate(areas) if a >= floor), None)
    if last_good is None:
        return frames
    out = list(frames)
    for i, a in enumerate(areas):
        if a >= floor:
            last_good = i
        else:
            out[i] = out[last_good].copy()
            print(f"  death-repair: frame {i + 1} area {a} < floor {floor} "
                  f"({min_frac:.0%} of median {med}) -> held frame {last_good + 1}")
    return out


def equalize_action_frame_height(cells, tall_tol=ACTION_TALL_TOL,
                                 short_floor=ACTION_SHORT_FLOOR):
    """Rein in per-frame HEIGHT swings in the action rows (attack/hit).

    PASS 1b equalizes AREA and 1c matches each phase's MEDIAN height to idle,
    but neither controls an individual frame whose silhouette HEIGHT swings
    with the pose. Two cases:

      C (tall recoil): a hit-recoil rears tall — a size pulse UP. Shrink any
        frame taller than tall_tol * phase-median down to the ceiling.

      D (short frame): a frame shorter than short_floor * phase-median is only
        lifted when it is ALSO narrow (width <= phase-median width) — a
        genuinely small-scale draw. A short-but-WIDE frame is a horizontal
        lunge (the creature reaching forward), not an undersize; enlarging it
        would over-inflate the pose AND balloon the cell width, so it is left
        alone. This is the distinction a height-only rule misses.

    Uniform scale; bottom-anchored downstream so feet stay planted.
    """
    heights = [_bbox_h(c) for c in cells]
    widths = [c.size[0] for c in cells]  # cells are pre-cropped to content
    nz = sorted(h for h in heights if h > 0)
    if len(nz) < 2:
        return cells
    med = nz[len(nz) // 2]
    wmed = sorted(widths)[len(widths) // 2]
    out = []
    for c, h in zip(cells, heights):
        if h <= 0:
            out.append(c)
            continue
        f = 1.0
        if h > tall_tol * med:
            f = (tall_tol * med) / h
        elif h < short_floor * med and c.size[0] <= wmed:
            f = min((short_floor * med) / h, 1.15)  # cap the lift
        if abs(f - 1.0) >= 0.04:
            c = c.resize((max(1, round(c.size[0] * f)),
                          max(1, round(c.size[1] * f))), Image.LANCZOS)
        out.append(c)
    return out


def cap_death_rearup(death_cells, idle_cells, ratio=DEATH_TALL_RATIO):
    """Stop a thin-limbed death rear-up from stealing the whole-sheet scale.

    The global scale fits the TALLEST frame into the cell, so a death frame
    where the creature rears back with branches / antlers / arms thrown
    straight up — a bounding box far taller than the standing body but made of
    thin extremities, not mass — becomes the tallest frame and shrinks every
    other frame, leaving the living creature rendered small with dead space
    above it (sporepod-blightcaller: rear-up 1.74x idle squashed idle to 53%
    of the cell). Cap each death frame's height at `ratio` * idle-median
    height; a frame over the cap is shrunk uniformly (bottom-anchored). The cap
    only bites an EGREGIOUS rear-up — most creatures rear <=1.2x and pass
    through untouched — and never enlarges the natural sub-idle collapse.
    """
    ih = sorted(h for c in idle_cells if (h := _bbox_h(c)) > 0)
    if not ih:
        return death_cells
    cap = ih[len(ih) // 2] * ratio
    out = []
    for c in death_cells:
        h = _bbox_h(c)
        if h > cap:
            f = cap / h
            print(f"  death-cap: frame height {h} > {cap:.0f} "
                  f"({ratio:.2f}x idle median) -> x{f:.2f}")
            c = c.resize((max(1, round(c.size[0] * f)),
                          max(1, round(c.size[1] * f))), Image.LANCZOS)
        out.append(c)
    return out


def _find_repo_root():
    """Walk up from this script to the dir containing package.json — robust to
    where the pipeline lives in the tree."""
    for cand in [Path(__file__).resolve(), *Path(__file__).resolve().parents]:
        if (cand / "package.json").is_file():
            return cand
    return Path(__file__).resolve().parents[2]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("slug")
    ap.add_argument("--unit", required=True)
    ap.add_argument("--pack", required=True)
    ap.add_argument("--repo", default=str(_find_repo_root()))
    args = ap.parse_args()

    repo = Path(args.repo)
    # scratch lives next to the pipeline code (this script is at
    # <pipeline>/scripts/to_pack.py, so creatures/ is its grandparent's child)
    cdir = Path(__file__).resolve().parent.parent / "creatures" / args.slug
    pack = repo / "resources" / "packs" / args.pack
    dash = args.slug  # file slug uses dashes (e.g. shroom-mutant)

    # 1. gather 30 frames (5 anims x 6), cropped to content
    rows = {}
    for anim in ANIMS:
        frames = load_frames(cdir, anim)
        rows[anim] = [fr.crop(content_bbox(fr)) for fr in frames]

    # 1a. DEATH SPECK REPAIR (defect A). Hold the previous valid frame in
    # place of any near-empty collapse frame so the creature never blinks out
    # mid-death. Runs FIRST — death is excluded from every size pass below, so
    # this is the only stage that touches it, and the held frame (a copy of a
    # frame already in the union) cannot enlarge the global scale.
    rows["death"] = repair_death_specks(rows["death"])

    # 1b. LOOP-PHASE SIZE EQUALIZATION (idle, move). A walk/idle cycle plays
    # in place, so every frame must read the SAME size — but the generator
    # sometimes draws a mid-stride frame ~30% bigger. Equalize each loop frame
    # so its opaque AREA matches the phase median, measured on THIS function's
    # own keyed alpha (so it matches the rendered output exactly — the upstream
    # height-equalize used a different silhouette threshold and disagreed on
    # spiky creatures). Area is the right signal here: pose-stable for an
    # UPRIGHT cycle (a chunky unit is already ~1% CV → no-op), and unlike
    # eroded torso-mass it doesn't collapse to noise on thin spread-leg poses.
    # Applied to idle/move/attack/hit — the generator also draws some
    # attack/hit frames (crouch/draw/recoil) at a smaller SCALE (smaller head
    # AND body, not just a lower stance), which read as wrong-size; equalizing
    # area enlarges those back. DEATH is excluded entirely — a lying/collapsing
    # pose legitimately has very different area, so area-equalizing it would be
    # wrong (that row stays torso-mass-anchored from normalize_scale).
    for anim in ("idle", "move", "attack", "hit"):
        areas = [int((np.asarray(c.getchannel("A")) > 16).sum()) for c in rows[anim]]
        nz = sorted(a for a in areas if a > 0)
        if len(nz) < 2:
            continue
        med = nz[len(nz) // 2]
        fixed = []
        for c, a in zip(rows[anim], areas):
            if a > 0:
                f = min(1.25, max(0.80, (med / a) ** 0.5))   # area∝scale²; clamp
                if abs(f - 1.0) >= 0.04:
                    c = c.resize((max(1, round(c.size[0] * f)),
                                  max(1, round(c.size[1] * f))), Image.LANCZOS)
            fixed.append(c)
        rows[anim] = fixed

    # 1c. CROSS-PHASE size match. The within-phase pass keeps each animation
    # internally consistent, but a phase's overall scale can still drift — a
    # lunge/fire phase fills its bbox more, so the creature reads BIGGER in
    # attack than in idle. Scale each non-idle upright phase so its median bbox
    # HEIGHT matches idle's (the standing reference). Height tracks the body
    # better than area here, which a projectile / spread pose inflates. Clamped
    # gentle [0.90,1.10] so a real lunge/extension isn't crushed. Death excluded.
    def _med_h(cells):
        hs = [b[3] - b[1] for b in (c.getchannel("A").getbbox() for c in cells) if b]
        return sorted(hs)[len(hs) // 2] if hs else 0
    ref_h = _med_h(rows["idle"])
    if ref_h > 0:
        for anim in ("move", "attack", "hit"):
            ch = _med_h(rows[anim])
            if ch <= 0:
                continue
            f = min(1.10, max(0.90, ref_h / ch))
            if abs(f - 1.0) >= 0.04:
                rows[anim] = [c.resize((max(1, round(c.size[0] * f)),
                                        max(1, round(c.size[1] * f))), Image.LANCZOS)
                              for c in rows[anim]]

    # 1d. ACTION HEIGHT COHERENCE (defects C/D). The passes above align each
    # phase's MEDIAN; this caps the per-frame HEIGHT pulse a tall recoil / short
    # lunge still carries. Runs last on attack/hit so it is the final word.
    for anim in ("attack", "hit"):
        rows[anim] = equalize_action_frame_height(rows[anim])

    # 1e. DEATH REAR-UP CAP (defect B, root cause). Reins a thin-limbed rear-up
    # so it cannot define the global scale and squash the living creature. Uses
    # the FINAL idle heights, so it runs after the standing-phase passes above.
    rows["death"] = cap_death_rearup(rows["death"], rows["idle"])

    crops = [c for anim in ANIMS for c in rows[anim]]

    # 2. ONE global pixel scale: union of every cropped frame
    uw = max(c.size[0] for c in crops)
    uh = max(c.size[1] for c in crops)
    src_w = round(uw * (1 + PAD_FRAC))
    src_h = round(uh * (1 + PAD_FRAC))

    # runtime cell from the union aspect, height-driven, rounded
    factor = TARGET_CELL_H / src_h
    cw = round_to(src_w * factor, ROUND_TO)
    ch = round_to(TARGET_CELL_H, ROUND_TO)
    hcw, hch = cw * 2, ch * 2  # hi-Q cell = exactly 2x runtime

    def build_sheet(cell_w, cell_h):
        sheet = Image.new("RGBA", (COLS * cell_w, ROWS * cell_h), (0, 0, 0, 0))
        scale = cell_w / src_w  # uniform scale src tile -> this cell
        bmargin = round(BOTTOM_MARGIN * cell_h / ch)
        for r, anim in enumerate(ANIMS):
            for cidx, crop in enumerate(rows[anim]):
                # place crop bottom-centre in a src-sized tile (no resize),
                # then scale the whole tile so all frames share one scale
                tile = Image.new("RGBA", (src_w, src_h), (0, 0, 0, 0))
                x = (src_w - crop.size[0]) // 2
                y = src_h - crop.size[1]
                tile.paste(crop, (x, y), crop)
                tile = tile.resize((cell_w, cell_h), Image.LANCZOS)
                # bottom margin: shift up a few px so feet aren't on the edge
                dst = Image.new("RGBA", (cell_w, cell_h), (0, 0, 0, 0))
                dst.paste(tile, (0, -bmargin), tile)
                sheet.paste(dst, (cidx * cell_w, r * cell_h), dst)
        return sheet

    hiq = build_sheet(hcw, hch)
    runtime = hiq.resize((COLS * cw, ROWS * ch), Image.LANCZOS)  # exact 2x downscale

    (pack / "assets" / "sprites").mkdir(parents=True, exist_ok=True)
    runtime.save(pack / "assets" / "sprites" / f"{dash}.png")
    hiq.save(pack / "assets" / "sprites" / f"{dash}-hiq.png")

    # 3. reference: keyed, fit into 1024x1024 transparent. Use the same
    # canonical chroma the rows/sprite used so the portrait + icon derived
    # from it don't over/under-key relative to the sheet.
    ref_src = cdir / "images" / "reference.png"
    ref = keyed_rgba(Image.open(ref_src).convert("RGB"),
                     known=chroma_known.known_chroma(cdir / "images"))
    ref = despeckle_alpha(ref)  # drop stray keying islands before bbox
    rb = content_bbox(ref)
    ref = ref.crop(rb)
    s = min(960 / ref.size[0], 960 / ref.size[1])
    ref = ref.resize((round(ref.size[0] * s), round(ref.size[1] * s)), Image.LANCZOS)
    canvas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    canvas.paste(ref, ((1024 - ref.size[0]) // 2, (1024 - ref.size[1]) // 2), ref)
    (pack / "assets" / "references").mkdir(parents=True, exist_ok=True)
    canvas.save(pack / "assets" / "references" / f"{dash}.png")

    # 3b. portrait + icon — DERIVED from the reference (no extra generation).
    # portrait: the WHOLE creature fit into 256x256, centered. Showing the
    # full body (not a hard top-half crop, which read as "chopped off at
    # the waist") keeps the silhouette intact; `ref` is already despeckled
    # and cropped tight to the creature, so it just scales to a 12px margin.
    ps = min(232 / ref.size[0], 232 / ref.size[1])
    body = ref.resize((round(ref.size[0] * ps), round(ref.size[1] * ps)), Image.LANCZOS)
    portrait = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    portrait.paste(body, ((256 - body.size[0]) // 2, (256 - body.size[1]) // 2), body)
    (pack / "assets" / "portraits").mkdir(parents=True, exist_ok=True)
    portrait.save(pack / "assets" / "portraits" / f"{dash}.png")

    # icon: the whole creature downscaled to a readable 64x64 silhouette.
    isz = min(60 / ref.size[0], 60 / ref.size[1])
    ic = ref.resize((max(1, round(ref.size[0] * isz)), max(1, round(ref.size[1] * isz))), Image.LANCZOS)
    icon = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    icon.paste(ic, ((64 - ic.size[0]) // 2, (64 - ic.size[1]) // 2), ic)
    (pack / "assets" / "icons" / "units").mkdir(parents=True, exist_ok=True)
    icon.save(pack / "assets" / "icons" / "units" / f"{dash}.png")

    # 4. anim.json — flat indices row-major; attack damage on contact frame
    anchor_y = round((ch - BOTTOM_MARGIN) / ch, 4)
    sequences = {}
    for r, anim in enumerate(ANIMS):
        base = r * COLS
        frames = [base + i for i in range(PER_ROW)]
        seq = {"frames": frames, "fps": SEQ[anim]["fps"], "loop": SEQ[anim]["loop"]}
        if anim == "attack":
            seq["events"] = [{"frame": 3, "kind": "damage", "ref": ""}]
        else:
            seq["events"] = []
        sequences[anim] = seq
    animset = {
        "$schema": "heroes-reforged/animation.schema.json",
        "schemaVersion": 1,
        "id": f"unit:{args.unit}:animset",
        "kind": "unit",
        "spriteSheetAssetId": f"unit:{args.unit}:sprite",
        "frameSize": {"width": cw, "height": ch},
        "anchor": {"x": 0.5, "y": anchor_y},
        "sequences": sequences,
    }
    (pack / "animations").mkdir(parents=True, exist_ok=True)
    (pack / "animations" / f"{dash}.anim.json").write_text(
        json.dumps(animset, indent=2) + "\n"
    )

    # 5. manifest deliverable rows (idempotent upsert)
    man_path = repo / "docs" / "planning" / "mvp-asset-deliverables.json"
    man = json.loads(man_path.read_text())
    target = next((p for p in man["packs"] if p.get("packId") == args.pack), None)
    if target is None:
        raise SystemExit(f"FAIL: pack {args.pack} not in manifest")
    rt_dim = f"{COLS*cw}x{ROWS*ch}"
    hq_dim = f"{COLS*hcw}x{ROWS*hch}"
    rows_spec = [
        {"id": f"unit:{args.unit}:reference", "kind": "image",
         "path": f"assets/references/{dash}.png", "sha256": ZERO_SHA,
         "_role": "unit-reference", "_dim": "1024x1024",
         "_subject_ref": f"unit:{args.unit}:sprite",
         "_desc": "imported via scripts/asset-pipeline to_pack.py"},
        {"id": f"unit:{args.unit}:sprite", "kind": "image",
         "path": f"assets/sprites/{dash}.png", "sha256": ZERO_SHA,
         "_role": "creature-sprite", "_dim": rt_dim,
         "_cell_dim": f"{cw}x{ch}", "_frames": COLS * ROWS},
        {"id": f"unit:{args.unit}:sprite:hiq", "kind": "image",
         "path": f"assets/sprites/{dash}-hiq.png", "sha256": ZERO_SHA,
         "_role": "creature-sprite-hiq", "_dim": hq_dim,
         "_cell_dim": f"{hcw}x{hch}", "_frames": COLS * ROWS,
         "_subject_ref": f"unit:{args.unit}:sprite"},
        {"id": f"unit:{args.unit}:portrait", "kind": "image",
         "path": f"assets/portraits/{dash}.png", "sha256": ZERO_SHA,
         "_role": "unit-portrait", "_dim": "256x256",
         "_subject_ref": f"unit:{args.unit}:sprite",
         "_desc": "derived from reference by to_pack.py"},
        {"id": f"unit:{args.unit}:icon", "kind": "image",
         "path": f"assets/icons/units/{dash}.png", "sha256": ZERO_SHA,
         "_role": "unit-icon", "_dim": "64x64",
         "_subject_ref": f"unit:{args.unit}:sprite",
         "_desc": "derived from reference by to_pack.py"},
        {"id": f"unit:{args.unit}:animset", "kind": "animation",
         "path": f"animations/{dash}.anim.json", "sha256": ZERO_SHA,
         "_role": "anim-metadata", "_template": "animation_template"},
    ]
    existing = {a["id"]: i for i, a in enumerate(target["assets"])}
    for row in rows_spec:
        if row["id"] in existing:
            # merge: keep design fields already on the row (_subject, _desc,
            # _palette, _chroma, _tier, _upgrade_of…), let computed dims win
            merged = dict(target["assets"][existing[row["id"]]])
            merged.update(row)
            target["assets"][existing[row["id"]]] = merged
        else:
            target["assets"].append(row)
    man_path.write_text(json.dumps(man, indent=2) + "\n")

    print(f"runtime cell {cw}x{ch}  sheet {rt_dim}")
    print(f"hi-Q   cell {hcw}x{hch}  sheet {hq_dim}  (exact 2x)")
    print(f"anchor y={anchor_y}")
    print("wrote:")
    for p in [f"assets/sprites/{dash}.png", f"assets/sprites/{dash}-hiq.png",
              f"assets/references/{dash}.png", f"assets/portraits/{dash}.png",
              f"assets/icons/units/{dash}.png", f"animations/{dash}.anim.json"]:
        print(f"  resources/packs/{args.pack}/{p}")
    print(f"  + 4 manifest rows for unit:{args.unit}")
    print(f"\nnext: npm run assets:validate -- unit:{args.unit}:sprite ; assets:done each id")


if __name__ == "__main__":
    main()
