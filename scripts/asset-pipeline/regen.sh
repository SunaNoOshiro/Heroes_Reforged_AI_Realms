#!/usr/bin/env bash
# Regenerate one or more creatures' ANIMATION ROWS from scratch via Codex
# image_gen, then re-slice / normalize / export / transcode and re-ledger.
# The identity REFERENCE is kept (reused), so the creature still looks the
# same — only the per-animation poses are re-rolled, picking up the current
# generator fixes (hit-recoil directive, edge-bleed slicer) + the deterministic
# corrections (area size-equalize, despill, natural-collapse death + the
# to_pack death-speck hold-previous repair, action-frame height coherence, and
# death rear-up cap so a thin-limbed rear can't shrink the living creature).
#
#   usage: bash scripts/asset-pipeline/regen.sh [--chroma <green|magenta|blue>] \
#               <slug> [<slug> ...]
#   e.g.:  bash scripts/asset-pipeline/regen.sh thornquake-howitzer warden-captain
#          bash scripts/asset-pipeline/regen.sh --chroma blue sporepod-blightcaller
#
# --chroma SWITCHES the chroma-key colour (rewrites chroma.json + the
# description background, and drops the reference so identity re-keys on the
# NEW field). Use it when a creature's own colour collides with its chroma —
# e.g. a TEAL creature on GREEN chroma loses its teal (the keyer eats it);
# move it to blue. (magenta despills full-body, so avoid magenta for
# fuchsia/pink creatures; green eats teal/green; blue is safest for teal.)
#
# RUN THIS IN A TERMINAL WHERE `codex` IS LOGGED IN (ChatGPT auth) — it spawns
# ~5 image_gen calls per creature. The unit id is the slug with '-' -> '_'.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PL="$ROOT/scripts/asset-pipeline"
PY="${PYTHON:-python3}"

CHROMA=""
if [ "${1:-}" = "--chroma" ]; then CHROMA="${2:-}"; shift 2; fi
[ $# -ge 1 ] || { echo "usage: $0 [--chroma <green|magenta|blue>] <slug> [<slug> ...]" >&2; exit 2; }

for slug in "$@"; do
  anim=$(ls "$ROOT"/resources/packs/*/animations/"$slug".anim.json 2>/dev/null | head -1)
  [ -n "$anim" ] || { echo "SKIP $slug: no anim.json found" >&2; continue; }
  pack=$(echo "$anim" | sed -E 's|.*/packs/([^/]+)/.*|\1|')
  unit="${slug//-/_}"
  cdir="$PL/creatures/$slug"
  echo "=== regenerating $slug  (pack=$pack unit=$unit${CHROMA:+ chroma=$CHROMA}) ==="

  # 0. (optional) switch chroma: rewrite chroma.json + the description's
  #    "background:" line to the new colour, and drop the reference so identity
  #    re-keys on the new field.
  if [ -n "$CHROMA" ]; then
    "$PY" - "$cdir" "$CHROMA" <<'PYEOF'
import json, os, re, sys
cdir, c = sys.argv[1], sys.argv[2]
hexes = {"green": "#00B140", "magenta": "#FF00FF", "blue": "#2858C8"}
if c not in hexes:
    sys.exit(f"bad --chroma {c}")
hx = hexes[c]
# chroma.json (primary source the pipeline reads)
cj = os.path.join(cdir, "chroma.json")
d = {}
if os.path.exists(cj):
    try: d = json.load(open(cj))
    except Exception: d = {}
d["chosen"] = c
d["reason"] = f"manual chroma override -> {c}"
d.setdefault("tried", [])
if c not in d["tried"]:
    d["tried"].append(c)
json.dump(d, open(cj, "w"), indent=2)
# description background line (the AI is told this colour) — keep them in sync
dp = os.path.join(cdir, "description.md")
if os.path.exists(dp):
    s = open(dp).read()
    s2 = re.sub(r"background:\s*[^\n]*?#[0-9A-Fa-f]{6}[^\n)]*\)?",
                f"background: one single flat solid {c} ({hx})", s, count=1)
    open(dp, "w").write(s2)
print(f"  chroma -> {c} ({hx}); reference will re-key on the new field")
PYEOF
    rm -f "$cdir/images/reference.png"
  fi

  # 1. drop generated rows + export so the pipeline re-renders them via image_gen.
  rm -f "$cdir/images/rows/"*_row_raw.png
  rm -rf "$cdir/export"

  # 2. reset the ledger so the driver re-processes this unit.
  for k in reference sprite sprite:hiq portrait icon animset; do
    node "$ROOT/scripts/assets.mjs" reset "unit:${unit}:${k}" >/dev/null 2>&1 || true
  done

  # 3. regenerate (codex image_gen) + transcode + validate + done.
  ( cd "$ROOT" && npm run assets:generate-pack -- --pack "$pack" --unit "$unit" --force-generate ${CHROMA:+--chroma "$CHROMA"} )
done

echo "=== regen complete. Review the sprites, then commit. ==="
