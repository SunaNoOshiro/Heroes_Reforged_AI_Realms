#!/usr/bin/env bash
# Stage 2: generate a NEW creature's animation set from the approved
# template rows — ONE image_gen call per animation.
#
#   usage: scripts/run_creature_pipeline.sh <slug> [anim ...]
#
# Needs creatures/<slug>/description.md. Flow per animation:
#   1. generate_creature_row.sh  — one codex image_gen call with the
#      creature reference + the template's assembled 8-frame row;
#      produces creatures/<slug>/images/rows/<anim>_row_raw.png
#   2. slice_row.py              — cut the raw row into 8 frames
#   3. assemble_row.py --dir     — re-key, align, and rebuild a clean
#      equal-cell row (+ transparent + QC composite)
#   4. make_preview_gif.py --dir — looping preview
# The creature reference is generated first if missing. Existing raw
# rows are skipped, so a failed run resumes; delete a raw row (or fix
# single frames in creatures/<slug>/images/corrected/<anim>/) to redo.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <creature-slug> [anim ...]" >&2
  exit 2
fi

SLUG="$1"
shift
ANIMS=("$@")
[ ${#ANIMS[@]} -eq 0 ] && ANIMS=(idle move attack hit death)

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CDIR="$ROOT/creatures/$SLUG"
REF="$CDIR/images/reference.png"

# Resolve a python interpreter that actually has numpy/scipy/PIL. When
# this script is spawned by the Node driver, PATH is minimal and bare
# `python3` resolves to /usr/bin/python3 (no numpy) — so pin one that
# works. Honour $PYTHON first (driver passes it), then common locations.
PY="${PYTHON:-python3}"
if ! "$PY" -c 'import numpy, scipy, PIL' >/dev/null 2>&1; then
  for cand in "$HOME/miniconda3/bin/python3" "$HOME/anaconda3/bin/python3" \
              /opt/homebrew/bin/python3 /usr/local/bin/python3 \
              python3.13 python3.12 python3.11; do
    if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import numpy, scipy, PIL' >/dev/null 2>&1; then
      PY="$cand"; break
    fi
  done
fi
if ! "$PY" -c 'import numpy, scipy, PIL' >/dev/null 2>&1; then
  echo "FAIL: no python3 with numpy+scipy+Pillow found (set \$PYTHON)" >&2; exit 1
fi

[ -f "$CDIR/description.md" ] || { echo "FAIL: $CDIR/description.md missing" >&2; exit 1; }

# Resolve the ONE canonical chroma and export it so every child stage
# (generate_creature_row.sh, slice_row.py, assemble_row.py,
# export_creature.py, …) keys against the SAME colour instead of each
# re-detecting from pixels. Priority: chroma.json sidecar (name ->
# paint hex, written by the JS chroma-picker) > description.md
# "background:" hex > green default.
if [ -z "${CHROMA_HEX:-}" ]; then
  if [ -f "$CDIR/chroma.json" ]; then
    CHOSEN="$(grep -oE '"chosen"[[:space:]]*:[[:space:]]*"[a-z]+"' "$CDIR/chroma.json" | grep -oE '[a-z]+"$' | tr -d '"')"
    case "$CHOSEN" in
      green)   CHROMA_HEX="#00B140" ;;
      magenta) CHROMA_HEX="#FF00FF" ;;
      blue)    CHROMA_HEX="#2858C8" ;;
    esac
  fi
fi
if [ -z "${CHROMA_HEX:-}" ]; then
  CHROMA_HEX="$(grep -i background "$CDIR/description.md" | grep -oiE '#[0-9A-Fa-f]{6}' | head -1)"
fi
[ -z "${CHROMA_HEX:-}" ] && CHROMA_HEX="#00B140"
export CHROMA_HEX
echo "[chroma] $SLUG canonical CHROMA_HEX=$CHROMA_HEX"

if [ ! -f "$REF" ]; then
  "$ROOT/scripts/generate_creature_ref.sh" "$SLUG"
fi

for ANIM in "${ANIMS[@]}"; do
  RAW="$CDIR/images/rows/${ANIM}_row_raw.png"
  if [ ! -f "$RAW" ]; then
    "$ROOT/scripts/generate_creature_row.sh" "$SLUG" "$ANIM"
  fi
  # slice + QC: if a frame has no creature body (effect/projectile in
  # the gap, or a split creature), regenerate the row ONCE and re-slice
  SLICE_OUT="$("$PY" "$ROOT/scripts/slice_row.py" "$RAW" "$CDIR/images/frames/$ANIM" 2>&1)"
  echo "$SLICE_OUT"
  if echo "$SLICE_OUT" | grep -q SLICE_BAD; then
    echo "[slice-qc] $ANIM: bad cut detected — regenerating row once"
    rm -f "$RAW"
    "$ROOT/scripts/generate_creature_row.sh" "$SLUG" "$ANIM"
    "$PY" "$ROOT/scripts/slice_row.py" "$RAW" "$CDIR/images/frames/$ANIM"
  fi
done

# rows are independent generations, so each re-decides creature size
# (drift up to 1.5x measured) — rescale to the template's pose profile
"$PY" "$ROOT/scripts/normalize_scale.py" "--dir=creatures/$SLUG/images"

for ANIM in "${ANIMS[@]}"; do
  "$PY" "$ROOT/scripts/assemble_row.py" "$ANIM" "--dir=creatures/$SLUG/images"
  "$PY" "$ROOT/scripts/make_preview_gif.py" "$ANIM" "--dir=creatures/$SLUG/images"
  # onion-skin proportion check per animation
  "$PY" "$ROOT/scripts/overlay_check.py" "$ANIM" "--dir=creatures/$SLUG/images"
done

# one-glance proportion check across all five animations
"$PY" "$ROOT/scripts/bundle_sheet.py" "--dir=creatures/$SLUG/images"

# engine-ready transparent frames/strips + manifest for the main pipeline
"$PY" "$ROOT/scripts/export_creature.py" "--dir=creatures/$SLUG/images"

# one continuous idle->move->attack->hit->death animation (seam check)
"$PY" "$ROOT/scripts/combined_preview.py" "--dir=creatures/$SLUG/images"

# regenerate the all-creatures overview page
"$PY" "$ROOT/scripts/build_overview.py"
