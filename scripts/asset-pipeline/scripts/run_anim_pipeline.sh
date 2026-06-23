#!/usr/bin/env bash
# Run the full pipeline for ONE animation:
#   frames 1..8 (each chained on the previous, verified after
#   generation) -> sprite row -> preview GIF.
#
#   usage: scripts/run_anim_pipeline.sh <idle|move|attack|hit|death> [--force]
#
# Chain starts: idle chains its frame 1 on the base reference; every
# other animation chains its frame 1 on the approved idle frame 1, so
# all animations share identity, scale, and baseline. Without --force,
# frames that already exist are skipped (resume after a failure). A
# corrected frame in images/corrected/<anim>/ automatically replaces
# its original both as the next frame's reference and in the row.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <idle|move|attack|hit|death> [--force]" >&2
  exit 2
fi

ANIM="$1"
FORCE=0
[ "${2:-}" = "--force" ] && FORCE=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="$ROOT/images/base/character_base.png"

if [ "$ANIM" = "idle" ]; then
  if [ "$FORCE" -eq 1 ] || [ ! -f "$BASE" ]; then
    "$ROOT/scripts/generate_base.sh"
  fi
  PREV="$BASE"
else
  PREV="$ROOT/images/frames/idle/frame_01.png"
  [ -f "$PREV" ] || { echo "FAIL: $PREV missing — generate idle first" >&2; exit 1; }
fi

for N in 1 2 3 4 5 6 7 8; do
  NN="$(printf '%02d' "$N")"
  OUT="$ROOT/images/frames/$ANIM/frame_${NN}.png"
  PROMPT="$ROOT/prompts/$ANIM/0${N}_frame_${NN}.md"

  if [ "$FORCE" -eq 1 ] || [ ! -f "$OUT" ]; then
    "$ROOT/scripts/generate_frame.sh" "$N" "$PREV" "$PROMPT" "$OUT" "$ANIM"
  fi

  python3 "$ROOT/scripts/verify_frame.py" "$OUT" \
    --prev "$PREV" --base "$BASE" \
    --contact-sheet "$ROOT/reports/contact_${ANIM}_frame_${NN}.png"

  # a corrected frame takes precedence as the next frame's reference
  if [ -f "$ROOT/images/corrected/$ANIM/frame_${NN}.png" ]; then
    PREV="$ROOT/images/corrected/$ANIM/frame_${NN}.png"
  else
    PREV="$OUT"
  fi
done

python3 "$ROOT/scripts/assemble_row.py" "$ANIM"
python3 "$ROOT/scripts/make_preview_gif.py" "$ANIM"
python3 "$ROOT/scripts/overlay_check.py" "$ANIM"
python3 "$ROOT/scripts/bundle_sheet.py"
python3 "$ROOT/scripts/build_overview.py"
