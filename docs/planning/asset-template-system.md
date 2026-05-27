# Asset-generation templates

Layout / chroma / paste-behavior reference for the codex asset-gen
loop's sprite-strip templates. The seeder
([`scripts/seed-sprite-template.mjs`](../../scripts/seed-sprite-template.mjs))
builds every template **dynamically at call time** from constants
(`LAYOUT` + `CHROMA_PROFILES` + `TYPE_DEFAULTS`) and pastes the
unit's canonical creature reference into the centre of each cell —
nothing is loaded from disk by default. This doc describes the
layout the seeder produces; to see one for a specific unit, run the
seeder and `view_image` the output.

## Inspect what the seeder produces

```bash
# Render a sample template (any reference works as a stand-in):
node scripts/seed-sprite-template.mjs \
  --reference=resources/packs/emberwild_faction/assets/references/ash-scout.png \
  --type=humanoid --chroma=green --cells=3 \
  --out-dir=.tmp/template-preview

# Open the result:
open .tmp/template-preview/seeded-template.png
```

Repeat with `--chroma=magenta` or `--chroma=blue` to see each profile.

## Template anatomy (chroma-tinted frame layout, 2026-05-23 v4)

Each 1086×362 strip is a solid chroma rectangle with a thin (4-px
stroke) chroma-tinted **frame outline drawn around each cell's safe
zone**. The frame color lives inside the chroma-key kill zone
(max RGB delta 26 from chroma), so it removes cleanly along with
the chroma background — no flatten step, no divider cleanup pass.

```
  x:    0     45              317      362     407            679       724      769            1041     1086
        +-----+----------------+--------+-------+---------------+--------+--------+----------------+--------+
        |                                  solid chroma fill                                                |
        |     +--frame box----+           +--frame box-----+            +--frame box----+                   |
        |     |   safe zone   |           |   safe zone    |            |  safe zone    |                   |
        |     | (272×272 @45) |           | (272×272 @407) |            | (272×272 @769)|                   |
        |     |   ref @ inner |           |   ref @ inner  |            |   ref @ inner |                   |
        |     +---------------+           +----------------+            +---------------+                   |
        +-----+----------------+--------+-------+---------------+--------+--------+----------------+--------+
              cell 0 safe zone           cell 1 safe zone                cell 2 safe zone
```

Each cell is 362 wide; the inner safe-zone box is 272×272 with 45
px of chroma margin on every side. The assembler slices at
`x = 362, x = 724`. Frames give the AI a clear "keep the pose
inside this box" cue; the 45-px margin leaves headroom for action
poses (mid-leap combat, full stride) without crossing into the
neighbouring cell.

The reference creature is composited at the center of each
safe-zone box at 272×272 (~75 % of cell area). Post-process is a
single chroma-key step — frames and chroma both removed in one go.

## Why a chroma-tinted frame (not a colored divider or a transparent gap)

Three earlier attempts failed:

1. **Magenta divider line + flatten step** (v1, 2026-05-22 morning):
   needed `-fuzz X% -opaque magenta` before chroma-key. At 50 %
   fuzz the radius (≈221 RGB) sat 12 RGB from ember-orange — tight.
   At 70 % fuzz (≈309 RGB) the flatten ate the wolf body (charcoal
   sits 300 RGB from magenta). Verified failure: ash_hound run
   2026-05-22 18:31 produced sketch-line-only output.

2. **2-px transparent gap** (v2, 2026-05-22 afternoon): `image_gen`
   interpreted the alpha=0 input region as a checkerboard preview
   and painted opaque light-gray pixels into the gap area. Those
   pixels survived chroma-key as opaque "fake-transparency" stripes
   between cells.

3. **No divider at all** (v3, 2026-05-22 evening): solid chroma fill
   with only the reference composites marking cell positions. The
   AI rendered wide action poses (mid-leap combat, full-stride
   locomotion) that crossed the conceptual cell boundaries and got
   chopped by the assembler's fixed slice. Verified failure:
   ash_hound 2026-05-23 run produced leaping wolves with paws
   clipped at the next cell's edge.

The chroma-tinted frame (v4) gives the model an EXPLICIT visible
safe-zone box per cell while keeping the chroma-key step a single
pass. The frame color lives inside the kill zone (delta-26 from
chroma; verified 100 % transparent at `--transparent-threshold 12`
with `--despill`) so it removes cleanly without flatten.

## Cell-boundary rule (explicit visible frame)

The AI must paint **3 distinct characters inside the 3 framed
safe-zone boxes**. Each box is 272×272 starting at:

- cell 0: `(45, 45)` → `(317, 317)`
- cell 1: `(407, 45)` → `(679, 317)`
- cell 2: `(769, 45)` → `(1041, 317)`

The assembler slices at `x = 362, x = 724`. With 45 px chroma
margin between the frame and the slice line, action poses have
real headroom before they cross. The codex driver prompt enforces:

> Paint exactly one character inside each of the three visible
> framed boxes. The character must not cross the frame outline.
> If an action pose doesn't fit (mid-leap, full stride), shrink
> the character so the silhouette fits inside the frame.

## Reference-paste behavior

The unit's canonical creature reference is **resized to fit inside a
272×272 area** (aspect ratio preserved, longer dimension scaled to
272) and **centered both horizontally and vertically** inside each
framed safe zone. The chroma fill around the resized creature stays
chroma; the frame outline stays visible on top of the chroma.

All three body types use `gravity = center` by default:

| Type | Gravity | Use when |
|---|---|---|
| `humanoid` | center | every biped — scouts, archers, mages, knights, wardens |
| `quadruped` | center | hounds, wolves, big cats — wide-low silhouette on four legs |
| `colossal` | center | flyers — phoenixes, wyverns, hydras |

## CHROMA profiles

Profile is **locked per pack** via `mvp-asset-deliverables.json#packs[].
_defaults._chroma` (overridable per asset with `_chroma` on the
entry). The codex prompt builder emits a `Chroma profile:` line in
`assets:prompt` output; the seed-template invocation MUST pass that
value verbatim.

Pick a profile so the chroma color is FAR from the character's
palette — the chroma is the ONLY color the post-process actively
removes; everything else survives.

| Profile | Chroma (cell fill) | Use when creature palette is dominated by |
|---|---|---|
| `green` | `#00ff00` | orange, red, brown, charcoal, gold, ash. **Default for Emberwild.** |
| `magenta` | `#ff00ff` | green, forest, verdant — Verdant / Wildgrove factions |
| `blue` | `#0000ff` | magenta / hot-pink / fuchsia AND ice (cyan / pale-blue palettes). |

`CHROMA_PROFILES[*]` still carries legacy `outer`, `middle`, and
`boundary` keys in the source — these are retained as historical
documentation of palette-margin decisions and are no longer read by
the drawing code.

## Post-process pipeline (per generated strip)

Single chroma-key step. No flatten.

```bash
python remove_chroma_key.py \
  --input group-N-<phase>-raw.png \
  --out group-N-<phase>.png \
  --key-color $CHROMA \
  --soft-matte --transparent-threshold 12 --opaque-threshold 220 --despill
```

Identical to the reference-image pipeline. Character pixels survive
untouched unless the AI accidentally painted chroma onto the
character (the COLOR GUARD clause in the codex driver prompt
forbids that).

Then `assets:assemble` with `--cell-mode=deterministic` crops by
known cell x-coordinates (`0, 362, 724, 1086`) and reassembles the
four group strips into the runtime sprite sheet + hi-Q master +
animset.
