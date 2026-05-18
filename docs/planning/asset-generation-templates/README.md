# Asset-generation templates

Visual layout guides used by the codex asset-generation loop. The
seeder ([`scripts/seed-sprite-template.mjs`](../../../scripts/seed-sprite-template.mjs))
builds every template **dynamically from constants** —
[`LAYOUT`](../../../scripts/seed-sprite-template.mjs), `TYPE_DEFAULTS`,
and `CHROMA_PROFILES` — and pastes the unit's canonical creature
reference into a chroma-colored INNER square inside each cell. The
PNGs in this directory are documentation-only snapshots of the
seeder's output.

## What's here

One sample template PNG per chroma profile (3 total). All three are
**layout-identical and color-varied** — same zones at the same
coordinates, only the per-profile color set differs:

| File | Inner (chroma) | Boundary dividers | Middle (lighter chroma) | Outer (recovery) |
|---|---|---|---|---|
| `creature-strip-template-green.png` | green `#00ff00` | magenta `#ff00ff` | light green `#4dff4d` | red `#ff0000` |
| `creature-strip-template-magenta.png` | magenta `#ff00ff` | yellow `#ffff00` | light magenta `#ff4dff` | blue `#0000ff` |
| `creature-strip-template-blue.png` | blue `#0000ff` | yellow `#ffff00` | light blue `#4d4dff` | cyan `#00ffff` |

All three also share a WHITE frame on all four sides of every cell
(`#ffffff`, 201 px top + bottom, 20 px left + right) so each square
appears as a standalone "box" with visible space around it.

Regenerate via:

```bash
node scripts/generate-asset-templates.mjs
```

## Template anatomy

Each 2172×724 strip is divided into 6 cells of 362×724. Per cell, the
seeder draws **three visibly nested SQUARES (height = width)** + a
WHITE frame on all four sides, identical across all unit types and
chroma profiles (only the colors change). From outside-in per cell:

1. **WHITE frame (hard boundary)** — `#ffffff`, top + bottom 201 px,
   left + right 20 px. Wraps the OUTER square on every side so each
   cell shows a standalone "square-in-square-in-square" layout. Any
   character pixel in the WHITE frame is a LOUD failure. WHITE is
   **not** flattened in post-process and serves as the
   violation-detection signal.
2. **OUTER square (recovery zone)** — `322×322` at `(20, 201)`.
   Color is per-profile (red / blue / cyan). Character SHOULD NOT
   be here; if it bleeds in, `pick-poses` logs the overflow but
   still crops to the inner square. Soft fail.
3. **MIDDLE square (safezone)** — `262×262`, inset 30 px on every
   side from OUTER (at `(50, 231)`). Lighter chroma. Weapons,
   cloak, extended limbs, FX ARE allowed here. Flattened to chroma
   in post-process; pixels here become transparent after chroma-key.
4. **INNER square (character footprint)** — `202×202`, inset 30 px
   on every side from MIDDLE (at `(80, 261)`). Filled with pure
   CHROMA. Character body MUST fit here. **No inner-square flatten
   pass needed** — the chroma-key removal targets this square
   directly.
5. **BOUNDARY dividers** — 3 px stroke at `x = 362, 724, 1086, 1448,
   1810`, drawn over every other layer. Mark cell edges (drawn
   through WHITE side margins of adjacent cells, since OUTER doesn't
   touch the cell edge horizontally).

The unit's canonical creature reference is composited on top of the
chroma-colored INNER square. Transparent padding around the creature
lets the chroma show through, marking the silhouette outline that
chroma-key removal will discard.

## Reference-paste behavior

The reference creature is **resized to fit inside the 202×202 INNER
square** (aspect ratio preserved, longer dimension scaled to 202) and
**centered both horizontally and vertically** inside the square.
Transparent padding around the resized creature stays chroma.

All three body types use `gravity = center` by default:

| Type | Gravity | Use when |
|---|---|---|
| `humanoid` | center | every biped — scouts, archers, mages, knights, wardens, ogres |
| `quadruped` | center | hounds, wolves, big cats — wide-low silhouette on four legs |
| `colossal` | center | all flyers — dragons, phoenixes, wyverns, hydras, gryphons, harpies |

The `--gravity` flag can override this (e.g. `--gravity=south` to
push feet to the inner-square floor for a specific asset).

Roster mapping (Emberwild MVP):

| Unit ID | Type |
|---|---|
| ash_scout, cinder_scout, ember_archer, ember_marksman, emberbinder, fireshaper, cinder_knight, pyre_knight, warden, warden_captain | `humanoid` |
| ash_hound, pyre_hound | `quadruped` |
| phoenix, immortal_phoenix | `colossal` |

## CHROMA profiles

Pick a profile so the colors don't overlap the character's palette
(otherwise the flatten + chroma-key sequence eats part of the
character).

| Profile | Chroma (inner) | Boundary | Middle (lighter) | Outer (recovery) | Use when creature palette is dominated by |
|---|---|---|---|---|---|
| `green` | `#00ff00` | `#ff00ff` magenta | `#4dff4d` light green | `#ff0000` red | orange, red, brown, charcoal, gold, ash. **Default for Emberwild.** |
| `magenta` | `#ff00ff` | `#ffff00` yellow | `#ff4dff` light magenta | `#0000ff` blue | green, forest, verdant — Verdant / Wildgrove / Tree-spirit factions |
| `blue` | `#0000ff` | `#ffff00` yellow | `#4d4dff` light blue | `#00ffff` cyan | magenta, hot-pink, fuchsia AND ice (cyan/pale-blue palettes). Also safe fallback for mixed green + magenta. |

The OUTER color is **per-profile**, picked to be far from each
profile's expected creature palettes:

| Profile | Target creature palettes | OUTER | Why safe enough |
|---|---|---|---|
| green   | warm: orange/red/brown/charcoal/gold/ash (Emberwild) | red `#ff0000` | Emberwild's deepest red (pyre-red `#B82800`) is ~81 RGB units from pure red — just outside the 30 % fuzz radius of ~76. Bleed in the recovery zone is clipped anyway. |
| magenta | green/forest/verdant | blue `#0000ff` | forest palettes have ~0 pure blue |
| blue    | magenta/pink/fuchsia AND ice (cyan/pale-blue palettes) | cyan `#00ffff` | magenta-pink palettes have ~0 cyan. Ice palettes do contain cyan, but the OUTER zone is the recovery zone — anything that bleeds in is clipped intentionally. |

## Color extraction trade-offs

Each post-process flatten pass risks chewing character pixels whose
RGB values fall inside its fuzz radius. Verified margins (lower = closer
to the danger threshold; the fuzz radii are: BOUNDARY 50 % ≈ 127.5,
MIDDLE 30 % ≈ 76.5, OUTER 30 % ≈ 76.5, WHITE 15 % ≈ 38.25):

**Green profile** (default, Emberwild):
- ✅ CHROMA `#00ff00` vs warm Emberwild palette: min ~300 RGB
- ✅ BOUNDARY magenta vs warm: min ~233 RGB (well above 127.5)
- ✅ MIDDLE light-green vs warm: min ~183 RGB
- ⚠️  OUTER red vs pyre-red `#B82800`: ~81 RGB (5-unit margin above 76.5). Acceptable: OUTER is the recovery zone — character bleed there is clipped on crop anyway, and ember-orange `#F25C29` is ~102 RGB (safe).
- ✅ WHITE vs ash-white `#E8E0D5`: ~57 RGB (19-unit margin above 38.25). 15 % fuzz catches the WHITE frame + its AA feather without touching ash-white character pixels.

**Magenta profile** (forest/verdant — forward-looking):
- ✅ BOUNDARY yellow `#ffff00` @ 50 % fuzz: forest greens like leaf-green `#4dff4d` are ~281 RGB from yellow (well outside the 127.5 fuzz radius). Forest green `#228b22` is ~252 RGB. Safe.
- ✅ OUTER blue `#0000ff`: forest palettes have ~0 pure blue.
- ✅ MIDDLE light-magenta + CHROMA magenta: forest palettes have ~0 magenta.

**Blue profile** (magenta/pink/fuchsia + ice fallback):
- ⚠️  OUTER cyan `#00ffff` overlaps ice creature cyans. Same trade-off as green→red: the OUTER zone is recovery, so this is acceptable. Body cyan accents only land inside the INNER square anyway.
- OK for all other zones.

## Post-process pipeline (per generated strip)

Four flatten passes then chroma-key removal:

```
magick strip-X-raw-N.png \
  -fuzz 50% -fill $CHROMA -opaque $BOUNDARY  \   # cell boundary lines
  -fuzz 30% -fill $CHROMA -opaque $MIDDLE    \   # lighter-chroma safezone
  -fuzz 30% -fill $CHROMA -opaque $OUTER     \   # per-profile recovery zone
  -fuzz 15% -fill $CHROMA -opaque $WHITE     \   # WHITE frame (narrow fuzz)
  strip-X-flat-N.png
python remove_chroma_key.py --input strip-X-flat-N.png \
  --key-color $CHROMA ...
```

The INNER square is **already chroma** — no inner flatten pass is
needed. The WHITE frame is flattened at a **tight 15 % fuzz** —
narrow enough to catch the frame + its anti-aliased feather but NOT
character ash-white pixels (Emberwild's ash-white `#E8E0D5` is ~57
RGB units from pure white, outside the 15 % fuzz radius of ~38).
Without this 4th pass the WHITE frame would remain opaque after
chroma-key removal and `pick-poses` would treat it as character.

**Phase-2 violation detection** (does the agent paint into the
WHITE frame?) must inspect the RAW pre-flatten strip BEFORE the
flatten passes destroy the frame. Today this is a manual eyeball
check; Phase-2 will automate it in `pick-poses`.

Note the `--key-color $CHROMA` (NOT `--auto-key border`). After the
flatten passes the strip's border is uniform chroma (no longer
white), so `--auto-key border` would sample correctly here, but
EXPLICIT `--key-color` is safer — it targets only the chroma area
even if an attempt's border somehow drifted.

Then `assets:assemble` with `--cell-mode=deterministic` crops by
known cell x-coords (`0, 362, 724, 1086, 1448, 1810, 2172`) and
scores K=2 attempts per cell to recombine the best per pose-slot.

## Codex-loop selection

The codex prompt picks `TYPE` from the creature's body shape and
`CHROMA` from its palette, generates (or reuses) the canonical unit
reference, then invokes:

```
npm run --silent assets:seed-template -- \
  --reference=$WORK/unit-references/<slug>/reference-alpha.png \
  --type=<TYPE> --chroma=<CHROMA> --out-dir=$ASSET_WORK
```

The seeder chroma-removes the reference if needed, resizes it into
the inner square, recreates the 2172×724 layout from constants, and
composites the same cutout onto all 6 inner squares. The resulting
`$ASSET_WORK/seeded-template.png` is loaded via `view_image` before
each strip-generation call. The same canonical reference is also
loaded for unit-portrait and unit-icon generation so all three unit
assets share one identity.

## Why dynamic instead of hand-authored

- **Single source of truth.** The seeder code IS the spec. No
  pre-rendered PNG can drift from the constants.
- **Cheap to extend.** Adding a new chroma profile or body type is a
  constants edit — no need to hand-author 3 new PNGs.
- **Smaller repo.** 3 sample PNGs for visual documentation, down from
  the previous 9 hand-authored stick-figure templates.
- **Graceful degradation.** Three nested SQUARES + a WHITE frame on
  all 4 sides give the model an explicit "fit-here" affordance (the
  chroma inner square) while still tolerating limb / weapon overflow
  into the MIDDLE safezone and recovering from minor bleed into the
  per-profile OUTER recovery zone. Only the WHITE frame fails loudly.
- **One fewer flatten pass.** Inner square is chroma, so it dissolves
  directly under the chroma-key step — no per-profile inner-flatten
  pass needed in post-process.
