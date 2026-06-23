#!/usr/bin/env python3
"""Canonical per-creature chroma — the single source of truth every
Python stage reads instead of re-sampling pixels.

Two functions:

- known_chroma(start) -> (r, g, b) | None
  Resolve the creature's CHOSEN chroma without looking at row pixels.
  Priority: env CHROMA_HEX (a #RRGGBB paint hex, injected by
  run_creature_pipeline.sh) > the nearest chroma.json sidecar's
  `chosen` NAME mapped to its PAINT hex > the nearest description.md
  "background:" hex. Returns None when nothing is declared (legacy /
  standalone runs), so callers fall back to robust_bg().

  The sidecar (written by the JS chroma-picker, scripts/lib/
  chroma-sidecar.mjs) stores a NAME ("green"/"magenta"/"blue"), NOT a
  hex. We map that name to the exact PAINT hex the packs actually draw
  (green #00B140, magenta #FF00FF, blue #2858C8) — never the
  chroma-picker FAMILY ANCHOR (#00ff00 / #ff00ff / #0000ff), which is
  only used for distance math and sits ~100 RGB off the real paint.

- robust_bg(arr, known=None) -> np.ndarray(3,)
  Detect the flat background of one image. If `known` is supplied it
  wins outright. Otherwise it resolves THREE estimators — modal,
  corner-median, mid-median — by saturation-gated agreement voting,
  because the empirical census proved no single estimator is robust:
    * a creature that FILLS the row makes mid-median sample the body
      (burrbomb idle/move -> brown [69,73,60]); modal+corner find the
      chroma.
    * a LETTERBOXED row (black bars + a small chroma field) makes
      modal+corner lock onto black [1,0,0]; mid-median finds the chroma.
  A chroma key is by definition a SATURATED colour, so estimators that
  are near-grey (black bars, or a desaturated creature body) are
  dropped when a saturated candidate exists; the survivors then vote by
  agreement. This resolves both classes WITHOUT a prior. The canonical
  known-chroma path (always set in the real pipeline) makes even
  adversarial fills unambiguous; voting is the legacy/standalone net.
"""

import json
import os
import re
from pathlib import Path

import numpy as np

# NAME -> exact PAINT hex (what image_gen is told to draw and what the
# keyer must match). Distinct from chroma-picker's family anchors.
PAINT_HEX = {
    "green": "#00B140",
    "magenta": "#FF00FF",
    "blue": "#2858C8",
}


def hex_to_rgb(h):
    h = h.strip().lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


def _resolve_name_or_hex(value):
    """A sidecar `chosen` may be a known NAME or a raw #hex."""
    if not isinstance(value, str):
        return None
    if value in PAINT_HEX:
        return hex_to_rgb(PAINT_HEX[value])
    if re.fullmatch(r"#?[0-9A-Fa-f]{6}", value):
        return hex_to_rgb(value)
    return None


def known_chroma(start):
    """Resolve the canonical chroma for the creature owning `start`.

    `start` may be a creature dir, its images/ dir, or any nested frame
    dir — we walk upward to the nearest chroma.json / description.md.
    Returns an (r, g, b) int tuple, or None when nothing is declared.
    """
    env = os.environ.get("CHROMA_HEX")
    if env:
        try:
            return hex_to_rgb(env)
        except (ValueError, IndexError):
            pass

    p = Path(start).resolve()
    if p.is_file():
        p = p.parent
    for d in [p, *p.parents]:
        sidecar = d / "chroma.json"
        if sidecar.is_file():
            try:
                rgb = _resolve_name_or_hex(json.loads(sidecar.read_text()).get("chosen"))
                if rgb is not None:
                    return rgb
            except (ValueError, OSError):
                pass
        desc = d / "description.md"
        if desc.is_file():
            for line in desc.read_text().splitlines():
                if "background" in line.lower():
                    m = re.search(r"#[0-9A-Fa-f]{6}", line)
                    if m:
                        return hex_to_rgb(m.group(0))
        if (d / ".git").exists():  # stop at repo root
            break
    return None


def _saturation(c):
    return float(c.max() - c.min())


def _modal(arr):
    """Mean of the most populous coarse-quantized colour bin."""
    flat = arr.reshape(-1, 3)
    q = (flat // 16).astype(np.int64)
    key = q[:, 0] * 256 + q[:, 1] * 16 + q[:, 2]
    vals, counts = np.unique(key, return_counts=True)
    top = vals[counts.argmax()]
    return flat[key == top].mean(axis=0)


def _corner_median(arr):
    corners = np.stack([arr[0, 0], arr[0, -1], arr[-1, 0], arr[-1, -1]])
    return np.median(corners, axis=0)


def _mid_median(arr):
    h = arr.shape[0]
    band = arr[h // 2 - h // 8: h // 2 + h // 8].reshape(-1, 3)
    return np.median(band, axis=0)


def _vote(arr):
    """Flat background colour by saturation-gated agreement voting."""
    arr = np.asarray(arr, dtype=np.float32)
    # modal first so ties resolve toward the row-dominant colour
    ests = {"modal": _modal(arr), "corner": _corner_median(arr), "mid": _mid_median(arr)}
    sats = {k: _saturation(v) for k, v in ests.items()}
    # a chroma key is saturated: drop near-grey estimators (black bars,
    # or a desaturated creature body) when any saturated candidate exists
    if max(sats.values()) >= 40:
        cand = {k: v for k, v in ests.items() if sats[k] >= 25} or ests
    else:
        cand = ests

    keys = list(cand)
    best = None
    for k in keys:
        cluster = [cand[j] for j in keys if np.linalg.norm(cand[k] - cand[j]) <= 40]
        if best is None or len(cluster) > best[0]:
            best = (len(cluster), np.mean(cluster, axis=0))
    return best[1].astype(np.float32)


# disagreement beyond this (RGB) means the declared chroma does not match
# what the image actually rendered on — trust the pixels, not the label
MISMATCH_DIST = 60


def robust_bg(arr, known=None):
    """Flat background colour.

    `known` (the canonical declared chroma) only PINS the value when it
    agrees with what the pixels actually show — then we return the exact
    declared paint hex for clean keying. When it DISAGREES (a stale or
    wrong declaration, e.g. a row that says green but rendered on
    magenta), the actual pixels win: keying a colour that isn't the
    background would leave the real background baked in. The mismatch is
    surfaced separately (slice_row's CHROMA_MISMATCH guard).
    """
    voted = _vote(arr)
    if known is not None:
        known = np.asarray(known, dtype=np.float32)
        if np.linalg.norm(known - voted) <= MISMATCH_DIST:
            return known
    return voted
