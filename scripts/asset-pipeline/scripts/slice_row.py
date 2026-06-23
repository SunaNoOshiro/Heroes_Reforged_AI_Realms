#!/usr/bin/env python3
"""Slice a generated sprite row into 8 individual frame images.

usage: python3 slice_row.py ROW.png OUTDIR

Generated rows arrive letterboxed (black or white bars), with divider
lines of unpredictable colour, per-cell background tint, chroma-mixed
edge fringes, and creatures that sometimes cross their cell boundary.
The pipeline:

1. FIELD: the chroma colour is the median of the image's middle rows
   (robust against bars); the image is cropped to the chroma field
   and the background is normalized to one flat canonical colour in
   8 vertical bands (kills per-cell tint up to ~120 colour distance).
2. CUTTING, best strategy first:
   a. divider grid — near-full-height content columns (then a relaxed
      pass for partial-height, colour-uniform lines); exactly 7
      interior groups define the grid;
   b. component clustering — when the 8 creatures are 8 separate
      connected components, each frame is its creature lifted out
      WHOLE (other creatures masked out), so a trunk or tail crossing
      the nominal boundary never gets cut;
   c. valley cuts — the emptiest column near each expected boundary.
3. CLEANUP per frame: defringe (chroma-mixed rim pixels replaced with
   the nearest clean interior colour), thin-line scrub, 8-connected
   despeckle of cut debris and the neighbour's parts.

outputs: OUTDIR/frame_01.png … frame_08.png
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

import chroma_known

FG_DIST = 60          # colour distance from bg that counts as content
DIVIDER_FILL = 0.90   # column content fraction that suggests a divider
MAX_DIVIDER_W = 0.04  # a divider group is at most this fraction of width
BG_SPREAD = 160       # pixels this close to the field bg are "bg-ish"
BG_NORM = 90          # normalize pixels this close to the band's bg median
LINE_STD = 35         # max colour std (over content px) for a divider column
LINE_FILL = 0.22      # min content fill for a residual divider column
                      # (slightly tilted lines spread over columns; the
                      # neighbour-contrast guard protects creature bodies)
LINE_MAX_W = 12       # residual divider runs are at most this many px wide
FRINGE_DIST = 170     # edge pixels closer than this to chroma are fringe
MIN_CREATURE = 0.004  # a small blob (tusk tip, etc.) adopted into a creature
CREATURE_MIN_FRAC = 0.03  # each of the 8 creatures carries >= this share
PAD = 12              # padding around a clustered component
CANON = np.array([255.0, 0.0, 255.0])


def crop_to_field(arr, known=None):
    """Crop to the chroma field.

    The background colour is the canonical per-creature chroma when
    `known`, else saturation-gated agreement voting — NEVER the bare
    mid-median, which sampled the creature's body when it filled the row
    (burrbomb idle/move -> brown [69,73,60]) and shattered the frame.
    """
    bg = chroma_known.robust_bg(arr, known)
    near = np.sqrt(((arr - bg) ** 2).sum(axis=2)) < FG_DIST
    rows = np.nonzero(near.any(axis=1))[0]
    cols = np.nonzero(near.any(axis=0))[0]
    return arr[rows.min():rows.max() + 1, cols.min():cols.max() + 1], bg


def normalize_bg(arr, bg):
    """Flatten tinted/gradient background to CANON, per vertical band."""
    w = arr.shape[1]
    for i in range(8):
        band = arr[:, i * w // 8:(i + 1) * w // 8]
        bgish = np.sqrt(((band - bg) ** 2).sum(axis=2)) < BG_SPREAD
        med = np.median(band[bgish].reshape(-1, 3), axis=0) if bgish.any() else bg
        band[np.sqrt(((band - med) ** 2).sum(axis=2)) < BG_NORM] = CANON
    return arr


def divider_cuts(content, w):
    """Exactly-7-divider grid detection: strict, then relaxed pass."""
    def groups_of(cols):
        groups, start = [], None
        for x in range(w):
            if cols[x] and start is None:
                start = x
            elif not cols[x] and start is not None:
                groups.append((start, x))
                start = None
        if start is not None:
            groups.append((start, w))
        return [
            g for g in groups
            if 8 < g[0] and g[1] < w - 8 and (g[1] - g[0]) <= MAX_DIVIDER_W * w
        ]

    groups = groups_of(content.mean(axis=0) > DIVIDER_FILL)
    if len(groups) != 7:
        return None
    # sanity: real dividers sit near the expected even-grid boundaries;
    # creature legs masquerading as dividers do not
    centers = [(g[0] + g[1]) / 2 for g in groups]
    if any(abs(c - i * w / 8) > w / 20 for i, c in enumerate(centers, start=1)):
        return None
    edges = [g[0] for g in groups] + [w]
    starts = [0] + [g[1] for g in groups]
    return list(zip(starts, edges))


def component_frames(content):
    """One frame per creature component, lifted out whole. Returns a
    list of (x0, x1, keep_mask) or None if it can't trust the split.

    Trusted ONLY when the 8 biggest blobs are the 8 creatures — each a
    substantial share of the content, roughly at the 1/8 positions, and
    none spanning much more than one cell. A fired projectile / beam /
    spore-burst in the gap is FAR smaller than any creature, so we take
    the 8 LARGEST blobs as the creatures and let the small effect be
    adopted into its nearest creature's cell (rather than mistaking it
    for a 9th frame and bailing). If two creatures are bridged into one
    wide blob the width/spacing check still rejects the split."""
    w = content.shape[1]
    labels, n = ndimage.label(content, structure=np.ones((3, 3)))
    if not n:
        return None
    sizes = ndimage.sum_labels(np.ones_like(labels), labels, range(1, n + 1))
    order = sorted(range(1, n + 1), key=lambda lab: -sizes[lab - 1])
    if len(order) < 8:
        return None
    big = order[:8]
    # the 8th-largest must still be a real creature; if it's tiny we don't
    # actually have 8 creatures (one bridged/missing) -> bail to valley cuts
    if sizes[big[-1] - 1] < CREATURE_MIN_FRAC * content.sum():
        return None
    # sanity: 8 creatures that tile left-to-right — each at most ~1.5
    # cells wide (a wider blob is two creatures bridged by a beam) and not
    # overlapping its neighbour by much (so they really are 8 separate
    # bodies). We do NOT require them on even 1/8 slots: a projectile in a
    # gap shifts the creatures off-grid, and demanding even spacing then
    # wrongly rejected a perfectly sliceable row.
    objs = ndimage.find_objects(labels)
    cell = w / 8
    spans = sorted((objs[lab - 1][1].start, objs[lab - 1][1].stop, lab) for lab in big)
    for i, (x0, x1, lab) in enumerate(spans):
        if (x1 - x0) > cell * 1.5:                        # too wide -> bridged pair
            return None
        if i and x0 < spans[i - 1][1] - cell * 0.3:       # overlaps prev -> not separate
            return None
    # adopt small blobs (separated tusk tips etc.) by nearest big component
    cx = ndimage.center_of_mass(content, labels, big)
    owner = {lab: lab for lab in big}
    for lab in range(1, n + 1):
        if lab not in owner:
            c = ndimage.center_of_mass(labels == lab)
            owner[lab] = big[int(np.argmin([abs(c[1] - b[1]) for b in cx]))]
    big.sort(key=lambda lab: ndimage.center_of_mass(labels == lab)[1])
    w = content.shape[1]
    frames = []
    for lab in big:
        keep = np.isin(labels, [l for l, o in owner.items() if o == lab])
        cols = np.nonzero(keep.any(axis=0))[0]
        frames.append((max(0, cols.min() - PAD), min(w, cols.max() + PAD + 1), keep))
    return frames


def valley_cuts(content, w):
    """Emptiest column near each expected boundary."""
    fill = content.mean(axis=0)
    kernel = max(3, w // 200)
    smooth = np.convolve(fill, np.ones(kernel) / kernel, mode="same")
    bounds = [0]
    for i in range(1, 8):
        lo, hi = i * w // 8 - w // 24, i * w // 8 + w // 24
        bounds.append(lo + int(np.argmin(smooth[lo:hi])))
    bounds.append(w)
    return list(zip(bounds[:-1], bounds[1:]))


def clean_frame(cell):
    """Defringe, scrub residual divider lines, despeckle. In place."""
    h, cw, _ = cell.shape

    def content_of():
        return np.sqrt(((cell - CANON) ** 2).sum(axis=2)) > FG_DIST

    # defringe: opaque chroma-mixed rim -> nearest clean interior colour
    ccontent = content_of()
    interior = ndimage.binary_erosion(ccontent, iterations=2)
    fringe = ccontent & ~interior & (
        np.sqrt(((cell - CANON) ** 2).sum(axis=2)) < FRINGE_DIST
    )
    if fringe.any() and interior.any():
        _, (iy, ix) = ndimage.distance_transform_edt(~interior, return_indices=True)
        cell[fringe] = cell[iy[fringe], ix[fringe]]

    # residual divider/box lines: thin runs of long colour-uniform
    # columns (vertical pass) and rows (horizontal pass). A line must
    # also CONTRAST with its surroundings — a uniform column inside a
    # plain-coloured body (grey hide!) is not a divider.
    def scrub_lines(view, vcontent):
        n = view.shape[1]
        line = np.zeros(n, dtype=bool)
        for x in range(n):
            col = vcontent[:, x]
            if col.mean() > LINE_FILL and view[col, x].std(axis=0).max() < LINE_STD:
                line[x] = True
        run = 0
        for x in range(n + 1):
            if x < n and line[x]:
                run += 1
            else:
                if 0 < run <= LINE_MAX_W:
                    inside = view[:, x - run:x][vcontent[:, x - run:x]]
                    lo, hi = max(0, x - run - 3), min(n, x + 3)
                    around = np.concatenate([
                        view[:, lo:x - run][vcontent[:, lo:x - run]],
                        view[:, x:hi][vcontent[:, x:hi]],
                    ]) if hi > lo else np.empty((0, 3))
                    distinct = (
                        around.size == 0
                        or np.abs(inside.mean(axis=0) - around.mean(axis=0)).max() > 60
                    )
                    if distinct:
                        view[:, x - run:x][vcontent[:, x - run:x]] = CANON
                run = 0

    ccontent = content_of()
    scrub_lines(cell, ccontent)
    ccontent = content_of()
    scrub_lines(cell.swapaxes(0, 1), ccontent.T)

    # lines FUSED to the creature: a frame stroke touching the body
    # merges into its component, so isolate thin structures by
    # morphological opening (thin lines vanish, body and staff stay),
    # then erase the long, colour-UNIFORM thin pieces — uniformity
    # protects long thin creature parts (tail streamers are gradient,
    # frame strokes are flat)
    ccontent = content_of()
    opened = ndimage.binary_opening(ccontent, structure=np.ones((5, 5)))
    thin = ccontent & ~opened
    tlabels, tn = ndimage.label(thin, structure=np.ones((3, 3)))
    if tn:
        tobjs = ndimage.find_objects(tlabels)
        for lab in range(1, tn + 1):
            if tobjs[lab - 1] is None:
                continue
            sy, sx = tobjs[lab - 1]
            bw, bh = sx.stop - sx.start, sy.stop - sy.start
            if max(bw, bh) <= 40:
                continue
            comp = tlabels == lab
            # 65, not 35: anti-aliased stroke edges pick up chroma mix
            # and inflate std; creature streamers run far above this
            if cell[comp].std(axis=0).max() < 65:
                cell[comp] = CANON

    # despeckle: detached blobs are cut debris — crumbs of the
    # neighbour's parts, fragments split off by the cut, or leftover
    # divider/box LINE SKELETONS (thin, long, near-empty bounding
    # boxes — catches straight, tilted, and L-shaped frame strokes
    # the column scrub misses). The creature is one dense component.
    ccontent = content_of()
    labels, n = ndimage.label(ccontent, structure=np.ones((3, 3)))
    if n:
        sizes = ndimage.sum_labels(np.ones_like(labels), labels, range(1, n + 1))
        biggest = sizes.max()
        edge_labs = set(labels[:, :16].ravel()) | set(labels[:, -16:].ravel())
        objs = ndimage.find_objects(labels)
        for lab in range(1, n + 1):
            size = sizes[lab - 1]
            line_like = False
            if objs[lab - 1] is not None:
                sy, sx = objs[lab - 1]
                bw, bh = sx.stop - sx.start, sy.stop - sy.start
                line_like = (
                    size < 0.15 * bw * bh
                    and max(bw, bh) > 40
                    and size < 0.5 * biggest
                )
            if (
                size < max(30, 0.02 * biggest)
                or line_like
                or (lab in edge_labs and size < 0.18 * biggest)
            ):
                cell[labels == lab] = CANON


def drop_edge_bleed(cell):
    """Remove detached components jammed against the cell's L/R edge — a
    neighbour pose's weapon/limb/wing that the plain VALLEY cut sliced into
    this cell (the 'weapon from one frame on another' defect). Only fires on
    the valley fallback: the component / divider paths already keep each
    creature in its own cell. The creature plus its own held items is ONE
    central dense component and is preserved; only blobs whose centroid sits
    in the outer ~18% margin AND are disconnected from the body are swept, so
    an in-cell projectile near the creature survives."""
    cw = cell.shape[1]
    content = np.sqrt(((cell - CANON) ** 2).sum(axis=2)) > FG_DIST
    labels, n = ndimage.label(content, structure=np.ones((3, 3)))
    if n <= 1:
        return
    sizes = ndimage.sum_labels(np.ones_like(labels), labels, range(1, n + 1))
    main = int(np.argmax(sizes)) + 1
    objs = ndimage.find_objects(labels)
    margin = max(8, int(0.18 * cw))
    for lab in range(1, n + 1):
        if lab == main or objs[lab - 1] is None:
            continue
        sy, sx = objs[lab - 1]
        cx = (sx.start + sx.stop) / 2.0
        if cx < margin or cx > cw - margin:
            cell[labels == lab] = CANON


def main():
    if len(sys.argv) < 3:
        raise SystemExit("usage: slice_row.py ROW.png OUTDIR")
    row_path, outdir = Path(sys.argv[1]), Path(sys.argv[2])
    arr = np.asarray(Image.open(row_path).convert("RGB")).astype(np.float32)

    # Canonical per-creature chroma (env CHROMA_HEX > chroma.json >
    # description.md) pins the background colour the same way for every
    # stage. When it is absent (legacy/standalone) crop_to_field votes.
    known = chroma_known.known_chroma(row_path)
    arr, bg = crop_to_field(arr, known)
    # Canonical fill = the SOURCE chroma colour (green for mushrooms,
    # magenta for flowers), NOT a hardcoded magenta. Forcing magenta
    # made the downstream keyer eat magenta-adjacent creature pixels
    # (pink/coral/violet mushrooms vanished). Keeping the source colour
    # means the keyer removes a colour the creature does not contain.
    global CANON
    CANON = bg.astype(np.float32)
    # Guard: if a canonical chroma is declared but the row actually
    # rendered on a very different colour, the wrong --chroma reached
    # image_gen — surface it (sibling to SLICE_BAD) before it propagates.
    if known is not None:
        detected = chroma_known.robust_bg(arr)
        if np.linalg.norm(np.asarray(known, np.float32) - detected) > 60:
            print(f"CHROMA_MISMATCH: {row_path.name} declared {list(map(int, known))} "
                  f"but rendered ~{detected.astype(int).tolist()} — wrong chroma to image_gen?")
    arr = normalize_bg(arr, bg)
    h, w, _ = arr.shape
    print(f"chroma field {w}x{h} of {row_path.name} (canon bg {bg.astype(int).tolist()})")
    content = np.sqrt(((arr - CANON) ** 2).sum(axis=2)) > FG_DIST

    cuts = divider_cuts(content, w)
    masks = [None] * 8
    method = "divider"
    if cuts:
        print("sliced on detected divider grid")
    else:
        comp = component_frames(content)
        if comp:
            cuts = [(x0, x1) for x0, x1, _ in comp]
            masks = [keep for _, _, keep in comp]
            method = "component"
            print("sliced by component clustering (8 creatures)")
        else:
            cuts = valley_cuts(content, w)
            method = "valley"
            print("no grid, no 8-component split — valley cuts (edge-bleed sweep on)")

    outdir.mkdir(parents=True, exist_ok=True)
    body_px = []
    for i, ((x0, x1), keep) in enumerate(zip(cuts, masks), start=1):
        cell = arr[:, x0:x1].copy()
        if keep is not None:  # mask out the other creatures' pixels
            cell[content[:, x0:x1] & ~keep[:, x0:x1]] = CANON
        clean_frame(cell)
        if method == "valley":  # plain cut can drag in a neighbour's weapon
            drop_edge_bleed(cell)
        out = outdir / f"frame_{i:02d}.png"
        Image.fromarray(cell.astype("uint8")).save(out)
        # QC: largest dense connected component = the creature body
        cc = np.sqrt(((cell - CANON) ** 2).sum(axis=2)) > FG_DIST
        lab, k = ndimage.label(cc, structure=np.ones((3, 3)))
        biggest = max((ndimage.sum_labels(np.ones_like(lab), lab, range(1, k + 1))),
                      default=0) if k else 0
        body_px.append(int(biggest))
        print(f"  {out.name}: {x1 - x0}x{h}")

    # SLICE QC: every frame should hold a creature BODY of comparable
    # size. A frame whose largest component is a small fraction of the
    # row median means the cut landed on an effect/gap (projectile in
    # the gap) or split the creature — the row must be regenerated.
    # Exception: a DEATH animation legitimately dwindles to nothing as
    # the creature collapses/dissolves, so its tail frames are expected
    # to be tiny — skip the body-size QC there (splits are already
    # prevented upstream by component_frames' spacing/width sanity).
    anim = row_path.name.split("_row")[0]
    med = float(np.median(body_px)) if body_px else 0
    bad = [] if anim == "death" else [
        i + 1 for i, b in enumerate(body_px) if med and b < 0.45 * med]
    if bad:
        print(f"SLICE_BAD: frames {bad} have no full creature body "
              f"(body px {[body_px[i-1] for i in bad]} vs median {int(med)}) "
              f"— regenerate {row_path.name}")


if __name__ == "__main__":
    main()
