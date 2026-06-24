#!/usr/bin/env python3
"""Shared chroma-key algorithm — the single canonical implementation.

Used by assemble_row.py, make_preview_gif.py, and export_creature.py,
and importable from any future pipeline step:

    from chroma_key import keyed_rgba
    rgba = keyed_rgba(Image.open(path).convert("RGB"))

Rules (each one paid for by a measured failure):
- background colour detected from the canvas corners (median), so the
  same code keys green AND magenta chroma
- colour distance is euclidean RGB — a luminance metric reads grey
  shading as "close to green" and over-keys 27-32% of the creature
- only background CONNECTED to the canvas border (plus enclosed
  pockets >= MIN_HOLE_AREA px, e.g. the gap between legs) is keyed;
  smaller enclosed pockets (eyes, tight feather gaps) stay opaque
- semi-transparent edge pixels are despilled (bg colour un-mixed)
"""

import numpy as np
from PIL import Image
from scipy import ndimage

import chroma_known

# The flat chroma background is a TIGHT, uniform cluster (the raw field
# sits within ~25 of the key colour), so the keyable band is set tight:
# this removes the field cleanly while KEEPING a creature's own dark
# near-chroma shading — a mushroom's dark-green under-cap is ~59 from a
# bright-green key, which the old 60/120 band ate (transparent head).
# Measured: at 34/85 blightcaller's under-cap stays solid and the clean
# creatures gain no green edge-fringe (despill covers the 34-85 band).
DIST_LO = 34          # euclidean distance from bg: fully background
DIST_HI = 85          # euclidean distance from bg: fully creature
MIN_HOLE_AREA = 50    # enclosed bg pockets at least this big get keyed (see-through gaps)
MAX_HOLE_FRAC = 0.10  # enclosed transparent casualties up to this body-share are refilled
                      # (was 0.012 — 10x too tight; a FACE/MUZZLE-sized casualty
                      # under a hat/cap — e.g. sporepod-blightcaller's face hole
                      # at ~2.5% of body — shipped as a transparent gap. 0.10
                      # fills face/muzzle holes while keeping genuine >10%
                      # see-through gaps, e.g. coiled-tail negative space.)


def bg_color(img, known=None):
    """The flat chroma colour.

    `known` (an (r,g,b) tuple, the canonical per-creature chroma) wins
    outright. Otherwise fall back to saturation-gated agreement voting
    (chroma_known.robust_bg) — never a single fragile estimator, since
    the census proved corner-median alone breaks on letterbox rows and
    mid-median alone breaks when the creature fills the frame.
    """
    bg = chroma_known.robust_bg(np.asarray(img, dtype=np.float32), known)
    return tuple(int(round(v)) for v in bg)


def keyable_mask(bgish):
    """Background pixels that may become transparent: the border-connected
    region plus enclosed pockets >= MIN_HOLE_AREA px (genuine see-through
    gaps — between mace spikes, inside a slingshot Y, the bow opening).
    Keying enclosed gaps is REQUIRED so a green-keyed creature's openings
    don't bake the chroma in. The cost is that a creature whose own colour
    collides with its chroma (a green bioluminescent spot on green) loses
    those features — that creature belongs on a non-colliding chroma
    (the reference-derived auto-select handles it), not on a keyer hack."""
    labels, n = ndimage.label(bgish)
    border = np.unique(np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]]))
    sizes = ndimage.sum_labels(np.ones_like(labels), labels, range(1, n + 1))
    keep = {lab for lab in border if lab != 0}
    keep |= {lab for lab in range(1, n + 1) if sizes[lab - 1] >= MIN_HOLE_AREA}
    return np.isin(labels, sorted(keep)) & bgish


def fill_interior_holes(arr, alpha):
    """Repair enclosed transparent holes — alpha gaps fully surrounded by
    creature (chroma-key casualties INSIDE the silhouette). Any
    transparent component not connected to the border and smaller than
    MAX_HOLE_FRAC of the body is made opaque, its RGB inpainted from the
    nearest opaque pixel. A larger enclosed gap is treated as a genuine
    see-through opening and left alone."""
    # a "hole" is any enclosed region the keyer reduced below opaque —
    # this catches a SEMI-transparent green bio-spot (partially keyed
    # because its colour is near the chroma), not just fully-clear gaps
    transp = alpha < 0.9
    labels, n = ndimage.label(transp)
    if n == 0:
        return
    border = set(int(x) for x in np.unique(
        np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]])))
    body = int((alpha >= 0.9).sum())
    sizes = ndimage.sum_labels(np.ones_like(labels), labels, range(1, n + 1))
    holes = [lab for lab in range(1, n + 1)
             if lab not in border and sizes[lab - 1] <= MAX_HOLE_FRAC * body]
    if not holes:
        return
    hole_mask = np.isin(labels, holes)
    # inpaint RGB from the nearest opaque (non-transparent) pixel
    _, (iy, ix) = ndimage.distance_transform_edt(transp, return_indices=True)
    arr[hole_mask] = arr[iy[hole_mask], ix[hole_mask]]
    alpha[hole_mask] = 1.0


def despill_cast(arr, alpha, bg):
    """Suppress chroma SPILL that bled onto the creature's surfaces (the
    'pink/green/blue cast' the user saw on dark cloaks, weapons, edges — a
    bright chroma field reflects onto the body / the generator paints
    chroma-tinted shadows). Chroma-type-aware so it removes ONLY the cast,
    not design colour:

      magenta bg: spill = min(R,B) - G   (magenta = R AND B both above G)
      green  bg: spill = G - max(R,B)     (a green cast has G above both)
      blue   bg: spill = B - max(R,G)

    `max(0, ...)` means a pixel that does NOT carry the chroma signature is
    untouched: a RED robe (low B) gets 0 magenta-spill, ORANGE fire too, a
    BLUE gem gets 0 magenta-spill.

    SCOPE differs by chroma because of collision risk:
    - MAGENTA / (and the lone) BLUE chroma sit on NON-magenta / non-blue
      creatures (auto-select avoids the body palette), so the signature gate
      alone is safe and we despill the WHOLE body — that's what clears the
      interior cloak/weapon cast.
    - GREEN chroma, however, sits on several green-FOLIAGE creatures whose
      legit dark-green body also trips `G > max(R,B)`. Full-body green
      despill would gut the foliage. So green despill is confined to a THIN
      EDGE band next to the keyed-out field (where real spill concentrates)
      and run at half strength — it cleans the bright-green halo without
      touching interior leaves."""
    body = alpha >= 0.5
    if not body.any():
        return
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    bg_r, bg_g, bg_b = float(bg[0]), float(bg[1]), float(bg[2])
    if bg_r >= bg_g and bg_b >= bg_g:          # MAGENTA chroma — full body, signature-safe
        spill = np.maximum(0.0, np.minimum(r, b) - g)
        r[body] -= 0.7 * spill[body]
        b[body] -= 0.7 * spill[body]
    elif bg_g >= bg_r and bg_g >= bg_b:        # GREEN chroma — EDGE band only (foliage risk)
        edge = ndimage.binary_dilation(alpha < 0.5, iterations=4) & body
        spill = np.maximum(0.0, g - np.maximum(r, b))
        g[edge] -= 0.5 * spill[edge]
    else:                                       # BLUE chroma — edge band, conservative
        edge = ndimage.binary_dilation(alpha < 0.5, iterations=4) & body
        spill = np.maximum(0.0, b - np.maximum(r, g))
        b[edge] -= 0.6 * spill[edge]
    np.clip(arr, 0, 255, out=arr)


def keyed_rgba(img, known=None):
    """RGBA copy with the flat bg keyed out, interior protected.

    `known` pins the chroma to the canonical per-creature value so every
    stage keys against the SAME colour (no per-stage detection drift).
    """
    arr = np.asarray(img, dtype=np.float32)
    bg = np.array(bg_color(img, known), dtype=np.float32)
    dist = np.sqrt(((arr - bg) ** 2).sum(axis=2))

    alpha = np.clip((dist - DIST_LO) / (DIST_HI - DIST_LO), 0.0, 1.0)
    alpha[~keyable_mask(dist < DIST_HI)] = 1.0  # never key interior detail

    # despill: un-mix the bg colour out of semi-transparent edge pixels
    edge = (alpha > 0.0) & (alpha < 1.0)
    a = alpha[edge][:, None]
    arr[edge] = np.clip((arr[edge] - (1.0 - a) * bg) / np.maximum(a, 1e-3), 0, 255)

    # suppress chroma SPILL/cast that bled onto opaque creature surfaces
    # (the 'pink/green/blue left on a lot of frames' — interior, not just rim)
    despill_cast(arr, alpha, bg)

    # repair any enclosed transparent holes left inside the silhouette
    fill_interior_holes(arr, alpha)

    out = np.dstack([arr, alpha[:, :, None] * 255.0]).astype("uint8")
    return Image.fromarray(out, "RGBA")
