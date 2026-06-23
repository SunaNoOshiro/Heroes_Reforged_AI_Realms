#!/usr/bin/env bash
# Generate a NEW creature's full 8-frame animation row in ONE
# image_gen call, using an already-assembled template row as the pose
# reference.
#
#   usage: scripts/generate_creature_row.sh <slug> <anim>
#
# Attached images:
#   IMAGE 1 = creatures/<slug>/images/reference.png       (identity)
#   IMAGE 2 = images/final/<anim>_8_frame_row.png         (8 poses)
# Output: creatures/<slug>/images/rows/<anim>_row_raw.png
# (slice_row.py cuts it into frames afterwards.)
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "usage: $0 <creature-slug> <anim>" >&2
  exit 2
fi

SLUG="$1"
ANIM="$2"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CDIR="$ROOT/creatures/$SLUG"
REF="$CDIR/images/reference.png"
DESC="$CDIR/description.md"
TEMPLATE_ROW="$ROOT/images/final/${ANIM}_8_frame_row.png"
OUT="$CDIR/images/rows/${ANIM}_row_raw.png"
LOG="$CDIR/reports/codex_${ANIM}_row.log"

# Canonical chroma, resolved ONCE upstream: inherit the exported
# CHROMA_HEX (run_creature_pipeline.sh sets it from chroma.json >
# description), else read chroma.json here, else the description's
# "background:" line. A wrong chroma eats same-hue creature pixels
# (magenta on a pink/coral mushroom), so NEVER silently default —
# fail loud if nothing is declared.
if [ -z "${CHROMA_HEX:-}" ] && [ -f "$CDIR/chroma.json" ]; then
  CHOSEN="$(grep -oE '"chosen"[[:space:]]*:[[:space:]]*"[a-z]+"' "$CDIR/chroma.json" | grep -oE '[a-z]+"$' | tr -d '"')"
  case "$CHOSEN" in
    green)   CHROMA_HEX="#00B140" ;;
    magenta) CHROMA_HEX="#FF00FF" ;;
    blue)    CHROMA_HEX="#2858C8" ;;
  esac
fi
[ -z "${CHROMA_HEX:-}" ] && CHROMA_HEX="$(grep -i background "$DESC" | grep -oiE '#[0-9A-Fa-f]{6}' | head -1)"
[ -z "${CHROMA_HEX:-}" ] && { echo "FAIL: no chroma for $SLUG (set CHROMA_HEX, add chroma.json, or a 'background:' hex in $DESC)" >&2; exit 1; }

for f in "$REF" "$DESC" "$TEMPLATE_ROW"; do
  [ -f "$f" ] || { echo "FAIL: missing input $f" >&2; exit 1; }
done
mkdir -p "$CDIR/images/rows" "$CDIR/reports"

# Per-animation semantic directive. The base pose template defines the poses,
# but "hit" templates read too close to "attack" (both dynamic/forward), so we
# add an explicit recoil directive for the hit row to force a damage-REACTION
# distinct from the offensive attack row. (Empty for the other anims.)
ANIM_DIRECTIVE=""
if [ "$ANIM" = "hit" ]; then
  ANIM_DIRECTIVE="HIT-ANIMATION SEMANTICS — this row is the DAMAGE REACTION, not an attack:
- every cell shows the creature REACTING to being struck: recoiling,
  flinching, staggering, or knocked backward. Head snaps back or down, the
  body jerks/bends AWAY from an incoming blow, weight rocks onto the back foot.
- it is DEFENSIVE and pained, NEVER offensive — do NOT swing, lunge, thrust,
  aim, or fire, and show no weapon strike. A held weapon is gripped defensively
  (lowered, raised to guard, or thrown off-balance), not used to attack.
- it must read as clearly DIFFERENT from the attack row: attack drives FORWARD
  and reaches toward a target; hit rocks BACKWARD and contracts away from one.
  Exaggerate the recoil so a viewer can tell at a glance the creature is being
  hurt, not hurting something.
"
fi

codex exec \
  --cd "$ROOT" \
  --ephemeral \
  -s workspace-write \
  --skip-git-repo-check \
  -i "$REF" \
  -i "$TEMPLATE_ROW" \
  -o "$CDIR/reports/last_codex_message.txt" \
  - <<EOF 2>&1 | tee "$LOG"
You are an image-generation worker producing the complete 8-frame
"$ANIM" animation row for a game creature, by POSE TRANSFER from a
template sprite row.

Two images are attached to this prompt:
- IMAGE 1 is the creature's reference. It defines WHAT the creature
  looks like: anatomy, colors, proportions, rendering style.
- IMAGE 2 is the pose template: a sprite row of 8 cells, left to
  right, showing a DIFFERENT (grayscale) creature performing the
  "$ANIM" animation. It defines the POSE in every cell and the shared
  ground baseline. (IMAGE 2 may have divider lines — IGNORE them. Your
  output must NOT have any lines.)

Do exactly this, in order:

1. Study both attached images. Read the 8 poses of IMAGE 2 left to
   right and note each pose.
2. Call the built-in image_gen tool EXACTLY ONCE. Request the WIDEST
   landscape format available. Generate ONE image: 8 poses of IMAGE
   1's creature in a single horizontal row, left to right, where pose
   N matches IMAGE 2's cell N (pose 1 matches cell 1, … pose 8 matches
   cell 8), translated to this creature's anatomy. The 8 creatures are
   evenly spaced and separated ONLY by wide empty gaps of the flat
   chroma-key background color $CHROMA_HEX (the color stated in the
   creature design below) — draw NO divider lines, NO boxes, NO frames,
   NO grid of any kind. Just 8 creatures floating on one flat
   $CHROMA_HEX field.
3. Copy the generated PNG to exactly this path: $OUT
4. Confirm the file exists at $OUT, then reply with exactly: DONE $OUT

Never use any Python/API image fallback — only the built-in image_gen
tool. If image_gen fails, reply BLOCKED with the error text.

Creature design (must match IMAGE 1):

$(cat "$DESC")

${ANIM_DIRECTIVE}Non-negotiable constraints for the generated image:
- every cell shows IMAGE 1's creature — never the gray template
  creature; identical colors and rendering style in all 8 cells
- POSE FIDELITY: each cell COPIES its template cell's pose — do not
  invent new poses. If the template stands on the ground in a cell,
  the creature STANDS ON THE GROUND in that cell (no flying, no
  hovering, no leaping unless the template cell shows it); wings open
  only as far as the template cell's wings
- DISTINCT FRAMES: the 8 cells are 8 different frames of ONE motion —
  they must NOT be 8 identical copies. Reproduce the SMALL pose
  difference IMAGE 2 shows between each cell and the next. For a subtle
  animation like idle, exaggerate the template's breathing/weight-shift
  slightly so the motion is clearly VISIBLE frame-to-frame (e.g. body
  rises/sinks, head/cap and weapon dip and lift, limbs shift) while
  the creature stays in place — a viewer flipping through the 8 cells
  must see it move, not a frozen pose repeated
- SIZE FIDELITY: the creature fills the same fraction of its cell as
  the template creature fills of its cell — same body size in every
  cell, all cells sharing ONE ground baseline
- SEPARATION: a wide, completely empty $CHROMA_HEX gap between
  neighbouring creatures — no part of any creature (trunk, tail,
  tusk, staff, wing, limb) may come near or touch a neighbour. If a
  pose is wide, draw the creature slightly smaller so it fits with
  clear empty margin on BOTH sides. NO divider lines or boxes — the
  gaps alone separate the poses
- EFFECTS STAY IN-CELL: any projectile, beam, muzzle-flash, spell
  bolt, spore-cloud, or magic effect must stay CLOSE to the creature
  that casts it, fully inside that creature's own cell. NEVER draw a
  projectile, beam, orb, or effect floating out in the empty gap
  between two creatures, and never let a beam reach across the gap to
  the next creature — the gaps must stay 100% empty background. An
  attack that fires a bolt shows the bolt JUST leaving the weapon, next
  to the creature, not flying across the gap
- HELD ITEMS STAY ATTACHED AND STEADY: every weapon, staff, wand, bow,
  tool, or worn accessory stays FIRMLY in the creature's grip / on its
  body in ALL 8 cells, connected to the hand or body — INCLUDING the
  death sequence. NEVER draw a staff-head, orb, weapon, or any held/worn
  part detached, broken off, or floating as a separate piece. The
  creature and everything it holds is ONE connected silhouette in every
  cell. The item is also held in a CONSISTENT position/angle across the
  frames: a staff carried upright at the side stays at the side every
  frame — do NOT raise it high overhead in one cell and hold it low in
  the next; only the attack cells may swing/aim it. CRITICAL for the
  DEATH cells: as the creature sinks and collapses, the staff/weapon
  sinks and falls WITH it, still gripped in or touching the hand and
  landing beside the body — it must NEVER drift upward, hover, or float
  away as a separate object while the body drops. Creature + staff = one
  silhouette even lying dead.
- POSTURE — STAY ON ITS FEET: a bipedal/upright creature keeps its feet
  planted and torso upright through idle, move, attack, and hit — it may
  lean, step, crouch slightly, or recoil, but it does NOT lie flat,
  sprawl prone, or drop its body to the ground. An upright caster casts
  from a STANDING posture. ONLY the death sequence may end the creature
  collapsed/lying down (and only in its later frames).
- LOCOMOTION STAYS GROUNDED: in the move/walk cells at least one foot is
  always on or skimming the ground — a normal stride, NOT a big leap or
  bound with both feet far off the ground. Keep the body height and the
  held item at the same level across all walk frames so the creature
  glides forward instead of bobbing or hopping up and down.
- full body, side view, facing right, in every cell
- flat solid $CHROMA_HEX chroma-key background in every cell (the exact
  color from the creature design), no shadow, no environment; keep that
  chroma color ENTIRELY off the creature — do NOT outline or shade the
  creature in the background color; edges end in the creature's own
  colors
- no text, labels, numbers, watermarks, or UI elements
- exactly one creature per cell, with THIS creature's correct anatomy
  and limb count as defined in the creature design above — when the
  template's anatomy differs (wings, leg count), translate the motion
  to this creature's own body parts as the design directs
EOF

if [ ! -f "$OUT" ]; then
  echo "FAIL: $OUT was not created (see $LOG)" >&2
  exit 1
fi
echo "OK: $OUT"
