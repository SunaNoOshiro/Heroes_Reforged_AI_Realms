#!/usr/bin/env bash
# Generate a NEW creature's reference image from its description,
# using the base template creature for pose, scale, and composition.
#
#   usage: scripts/generate_creature_ref.sh <slug>
#   reads:  creatures/<slug>/description.md
#   output: creatures/<slug>/images/reference.png
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <creature-slug>" >&2
  exit 2
fi

SLUG="$1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CDIR="$ROOT/creatures/$SLUG"
DESC="$CDIR/description.md"
TEMPLATE="$ROOT/images/base/character_base.png"
OUT="$CDIR/images/reference.png"
LOG="$CDIR/reports/codex_reference.log"

for f in "$DESC" "$TEMPLATE"; do
  [ -f "$f" ] || { echo "FAIL: missing input $f" >&2; exit 1; }
done
mkdir -p "$CDIR/images" "$CDIR/reports"

codex exec \
  --cd "$ROOT" \
  --ephemeral \
  -s workspace-write \
  --skip-git-repo-check \
  -i "$TEMPLATE" \
  -o "$CDIR/reports/last_codex_message.txt" \
  - <<EOF 2>&1 | tee "$LOG"
You are an image-generation worker creating the reference image for a
NEW game creature.

One image is attached: the POSE AND COMPOSITION TEMPLATE — a
grayscale template creature standing in a neutral idle pose. Your new
creature is a DIFFERENT creature, but it must:
- stand in the SAME neutral pose (side view, facing right, both feet
  planted on the same ground line)
- occupy the SAME region of the canvas at the SAME scale
- read at a comparable level of detail

Do exactly this, in order:

1. Look at the attached template.
2. Call the built-in image_gen tool EXACTLY ONCE with the creature
   design below, posed and composed like the template. Request a
   high-resolution square image.
3. Copy the generated PNG to exactly this path: $OUT
4. Confirm the file exists at $OUT, then reply with exactly: DONE $OUT

Never use any Python/API image fallback — only the built-in image_gen
tool. If image_gen fails, reply BLOCKED with the error text.

Creature design:

$(cat "$DESC")
EOF

if [ ! -f "$OUT" ]; then
  echo "FAIL: $OUT was not created (see $LOG)" >&2
  exit 1
fi
echo "OK: $OUT"
