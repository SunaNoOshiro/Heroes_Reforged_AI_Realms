#!/usr/bin/env bash
# Regenerate one or more creatures' ANIMATION ROWS from scratch via Codex
# image_gen, then re-slice / normalize / export / transcode and re-ledger.
# The identity REFERENCE is kept (reused), so the creature still looks the
# same — only the per-animation poses are re-rolled, picking up the current
# generator fixes (hit-recoil directive, edge-bleed slicer) + the deterministic
# corrections (area size-equalize, despill, natural-collapse death).
#
#   usage: bash scripts/asset-pipeline/regen.sh <slug> [<slug> ...]
#   e.g.:  bash scripts/asset-pipeline/regen.sh thornquake-howitzer warden-captain
#
# RUN THIS IN A TERMINAL WHERE `codex` IS LOGGED IN (ChatGPT auth) — it spawns
# ~5 image_gen calls per creature. The unit id is the slug with '-' -> '_'.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PL="$ROOT/scripts/asset-pipeline"

[ $# -ge 1 ] || { echo "usage: $0 <slug> [<slug> ...]" >&2; exit 2; }

for slug in "$@"; do
  anim=$(ls "$ROOT"/resources/packs/*/animations/"$slug".anim.json 2>/dev/null | head -1)
  [ -n "$anim" ] || { echo "SKIP $slug: no anim.json found" >&2; continue; }
  pack=$(echo "$anim" | sed -E 's|.*/packs/([^/]+)/.*|\1|')
  unit="${slug//-/_}"
  echo "=== regenerating $slug  (pack=$pack unit=$unit) ==="

  # 1. drop the generated rows + export so the pipeline re-renders them via
  #    image_gen (reference.png is kept on disk -> reused, identity stable).
  rm -f "$PL/creatures/$slug/images/rows/"*_row_raw.png
  rm -rf "$PL/creatures/$slug/export"

  # 2. reset the ledger so the driver re-processes this unit.
  for k in reference sprite sprite:hiq portrait icon animset; do
    node "$ROOT/scripts/assets.mjs" reset "unit:${unit}:${k}" >/dev/null 2>&1 || true
  done

  # 3. regenerate (spawns codex image_gen per row) + transcode + validate + done.
  ( cd "$ROOT" && npm run assets:generate-pack -- --pack "$pack" --unit "$unit" --force-generate )
done

echo "=== regen complete. Review the sprites, then commit. ==="
