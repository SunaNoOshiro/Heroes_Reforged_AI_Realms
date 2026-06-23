#!/usr/bin/env bash
# Generate ONE animation frame via the codex CLI's built-in image_gen
# tool, chained on the previous frame.
#
#   usage: scripts/generate_frame.sh <frame_number 1-8> <previous_image> <prompt_file> [output] [anim]
#
# Two images are attached to the codex session:
#   image 1 = base character reference  (identity)
#   image 2 = previous frame            (pose to continue from)
# Default output: images/frames/<anim>/frame_<NN>.png; pass a 4th
# argument to write elsewhere (e.g. images/corrected/<anim>/frame_<NN>.png
# for a redo). <anim> defaults to idle and names the session log.
set -euo pipefail

if [ $# -lt 3 ]; then
  echo "usage: $0 <frame_number 1-8> <previous_image> <prompt_file> [output] [anim]" >&2
  exit 2
fi

N="$1"
PREV="$2"
PROMPT_FILE="$3"
ANIM="${5:-idle}"
# Stage-1 builds the canonical (green) pose template, but honour an
# inherited CHROMA_HEX so the same generator can render on any chroma.
CHROMA_HEX="${CHROMA_HEX:-#00B140}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="$ROOT/images/base/character_base.png"
NN="$(printf '%02d' "$N")"
OUT="${4:-$ROOT/images/frames/$ANIM/frame_${NN}.png}"
LOG="$ROOT/reports/codex_${ANIM}_frame_${NN}.log"

for f in "$PREV" "$PROMPT_FILE" "$BASE"; do
  [ -f "$f" ] || { echo "FAIL: missing input $f" >&2; exit 1; }
done
mkdir -p "$(dirname "$OUT")" "$ROOT/reports"

codex exec \
  --cd "$ROOT" \
  --ephemeral \
  -s workspace-write \
  --skip-git-repo-check \
  -i "$BASE" \
  -i "$PREV" \
  -o "$ROOT/reports/last_codex_message_${ANIM}.txt" \
  - <<EOF 2>&1 | tee "$LOG"
You are an image-generation worker producing frame $N of 8 of the
"$ANIM" animation for a 2.5D game creature.

Two images are attached to this prompt:
- IMAGE 1 is the base character reference. It defines the character
  identity: anatomy, proportions, body mass, wing attachment points,
  tail base, leg length, talon shape, art style, and scale.
- IMAGE 2 is the previous animation frame. It defines the current pose.
  The new frame must read as the very next moment after IMAGE 2.

Do exactly this, in order:

1. Look at both attached images carefully.
2. Call the built-in image_gen tool EXACTLY ONCE. Build its prompt from
   the frame spec below PLUS a short description of the exact creature
   you see in the attached images, so identity is preserved.
3. Copy the generated PNG to exactly this path: $OUT
4. Confirm the file exists at $OUT, then reply with exactly: DONE $OUT

Never use any Python/API image fallback — only the built-in image_gen
tool. If image_gen fails, reply BLOCKED with the error text.

Frame spec:

$(cat "$PROMPT_FILE")

Non-negotiable constraints for the generated image:
- same creature identity and art style as IMAGE 1 (clean line art,
  light grayscale, no color on the creature)
- pose differs from IMAGE 2 only by the change described in the frame
  spec — respect the frame spec's motion budget
- full body, side view, facing right
- same scale as IMAGE 2, same ground line — the creature occupies the
  same region of the canvas and never slides along it
- absolute heights anchor to IMAGE 1, not IMAGE 2: unless the frame
  spec explicitly moves them, the head top and overall body height
  stay at IMAGE 1's values — small chained changes must never let the
  pose ratchet lower or smaller frame after frame
- one flat solid $CHROMA_HEX background, no shadow, no environment
- no text, labels, watermarks, borders, or UI elements
- exactly one creature, correct limb count (2 legs, 2 wings, 1 tail)
EOF

if [ ! -f "$OUT" ]; then
  echo "FAIL: $OUT was not created (see $LOG)" >&2
  exit 1
fi
echo "OK: $OUT"
