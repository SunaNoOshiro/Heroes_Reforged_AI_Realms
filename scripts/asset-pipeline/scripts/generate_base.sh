#!/usr/bin/env bash
# Generate the base character reference image via the codex CLI's
# built-in image_gen tool.
#
#   usage: scripts/generate_base.sh
#   output: images/base/character_base.png
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROMPT_FILE="$ROOT/prompts/00_base_character.md"
OUT="$ROOT/images/base/character_base.png"
LOG="$ROOT/reports/codex_base.log"

mkdir -p "$ROOT/images/base" "$ROOT/reports"

codex exec \
  --cd "$ROOT" \
  --ephemeral \
  -s workspace-write \
  --skip-git-repo-check \
  -o "$ROOT/reports/last_codex_message.txt" \
  - <<EOF 2>&1 | tee "$LOG"
You are an image-generation worker. Do exactly this, in order:

1. Call the built-in image_gen tool EXACTLY ONCE with the image
   description below. Request a high-resolution square image.
2. Copy the generated PNG to exactly this path: $OUT
3. Confirm the file exists at $OUT, then reply with exactly: DONE $OUT

Never use any Python/API image fallback — only the built-in image_gen
tool. If image_gen fails, reply BLOCKED with the error text.

Image description:

$(cat "$PROMPT_FILE")
EOF

if [ ! -f "$OUT" ]; then
  echo "FAIL: $OUT was not created (see $LOG)" >&2
  exit 1
fi
echo "OK: $OUT"
