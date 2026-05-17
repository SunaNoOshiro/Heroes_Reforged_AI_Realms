# Asset-generation templates

Visual layout guides loaded into the image_gen conversation as REFERENCE
images. The AI uses them as a **literal underlay** — the codex loop
asks image_gen to keep the template's chroma background AND boundary
marks intact, painting only the character into each safe zone. The
post-process step then strips the boundary marks back to chroma before
the standard chroma-key removal runs.

Why literal-preserve instead of guide-only: cells become **deterministic**.
`pick-poses.mjs --cell-mode=deterministic` crops by known x-coordinates
(0, 362, 724, 1086, 1448, 1810, 2172) instead of running connected-
components clustering. The picker never mis-assigns blobs to cells, and
K=2 attempts give clean alternates per cell without semantic drift risk.

These templates are **never** game runtime content. They're consumed by
the codex asset-generation loop (see
[`../codex-asset-generation-loop.md`](../codex-asset-generation-loop.md))
via `view_image` before each strip generation call.

## Filename convention

```
creature-strip-template-<TYPE>-<CHROMA>.png
```

- **TYPE** ∈ `humanoid | quadruped | heavy | winged` — picked from the
  creature's body silhouette (see table below).
- **CHROMA** ∈ `green | magenta | blue` — picked so the chroma-key
  doesn't overlap the character's palette (otherwise chroma-key removal
  eats part of the character).

Total: 12 templates, all **2172×724** with 6 cells of **362×724**.

This dimension matches `image_gen` (gpt-image-2)'s native output for
3:1 horizontal requests. Matching the AI's native resolution means
cell boundaries land exactly where the AI draws them — no rescaling
drift between template and output.

## TYPE — body silhouette

Safe-zone shapes encode the **visual size hierarchy** of creatures
(quadruped smallest, winged biggest). Per-creature output cell size is
controlled separately by `_cell_dim` in the manifest; pick-poses
normalizes per-creature so the cross-creature size feel comes from
`_cell_dim`, not these templates. The template safe zones just give
the AI an appropriate drawing area so it doesn't try to fill the
whole 724-tall cell with a wolf.

| Type | Safe-zone (W × H) | % cell area | Anchor | Use when |
|---|---|---|---|---|
| `quadruped` | 280×224 | 24% | bottom (56 px from bottom edge) | hounds, wolves, big cats — wide low silhouette on four legs |
| `humanoid` | 224×452 | 39% | bottom (56 px from bottom edge) | scouts, archers, mages, casters — tall standing pose |
| `heavy` | 280×536 | 57% | bottom (56 px from bottom edge) | knights, wardens, captains, ogres — full plate, large |
| `winged` | 304×504 | 58% | centered (110 px top + bottom) | phoenix, dragons, wyverns — biggest creatures, can fly |

Roster mapping (Emberwild MVP):

| Unit ID | Type |
|---|---|
| ash_scout, cinder_scout, ember_archer, ember_marksman, emberbinder, fireshaper | `humanoid` |
| ash_hound, pyre_hound | `quadruped` |
| cinder_knight, pyre_knight, warden, warden_captain | `heavy` |
| phoenix, immortal_phoenix | `winged` |

## CHROMA — background color

| Chroma | Hex | Boundary mark | Safe-zone shade (post-process target) | Use when creature palette is dominated by |
|---|---|---|---|---|
| `green` | `#00ff00` | `#ff00ff` magenta | `#4dff4d` light green | orange, red, brown, charcoal, gold, ash — anything without significant green. Default for Emberwild. |
| `magenta` | `#ff00ff` | `#00ff00` green | `#ff4dff` light magenta | green, forest, verdant — any future Verdant / Wildgrove / Tree-spirit faction |
| `blue` | `#0000ff` | `#ffff00` yellow | `#4d4dff` light blue | magenta, hot-pink, fuchsia. Also a safe fallback when creature carries both green AND magenta. |

The **boundary mark color** and **safe-zone shade** both matter for
post-processing: after AI generation, two `magick -fuzz X% -opaque`
passes flatten them back to chroma before chroma-key removal runs:

1. `-fuzz 50% -fill <chroma> -opaque <boundary>` — removes cell
   boundary lines. Fuzz needs to be wide because gpt-image-2
   anti-aliases the lines heavily — the feather pixels are ~180
   color units from the boundary color (e.g. `#A47291` 3px from a
   `#ff00ff` core). Fuzz 50% catches both core and feather. Safe
   for character palettes whose colors are >220 color units from
   the BOUNDARY hex.
2. `-fuzz 30% -fill <chroma> -opaque <safezone>` — normalizes the
   safe-zone semi-transparent overlay. Important: gpt-image-2 doesn't
   reproduce the safe-zone RECTANGLE at the exact same size across
   attempts (drifts by ~50-100 px in height per attempt). The
   color-specific flattening normalizes this — both attempts land at
   uniform chroma after this pass, so the cell PNGs are consistent
   regardless of safe-zone size drift.

The character must NOT use either the boundary mark color or the
safe-zone shade significantly. Chroma-color selection already
guards against this when the chroma is picked sensibly.

## Template anatomy (shared across all 12)

- **Background:** filled with the chosen chroma color (so the AI sees
  exactly what its output background should look like).
- **Cell boundaries:** 6 cell columns separated by 3 px vertical lines
  in the boundary mark color (magenta on green, green on magenta,
  yellow on blue). At x = 362, 724, 1086, 1448, 1810.
- **Safe zones:** per-cell, semi-transparent white rectangle whose
  dimensions and position come from the TYPE table above. The
  character's painted body must stay inside this rectangle; weapons /
  cloak / hair may brush the boundary but not cross it.
- **Silhouette hint:** a stick-figure shape drawn inside each safe
  zone in the **boundary mark color** (same color as the cell
  dividers). Per-type shapes: humanoid (head + body + arms + legs),
  quadruped (oval body + head + tail + four legs), heavy (humanoid
  in a wider safe zone), winged (humanoid + spread wings). The hint
  tells the AI body-plan + anchor + facing more concretely than the
  rectangle alone. **Why boundary-mark color:** the existing
  `-fuzz 50% -opaque <boundary>` post-process pass flattens it back
  to chroma along with the cell dividers — no extra step, no phantom
  skeleton left behind where the painted character doesn't fully
  cover the silhouette.
- **No ground line, no horizontal divider** — ground anchoring emerges
  naturally from the safe-zone's bottom edge.

## Codex-loop selection

The codex prompt picks `TYPE` from the creature's body shape and
`CHROMA` from its palette, then loads
`creature-strip-template-${TYPE}-${CHROMA}.png` via `view_image` and
passes it (alongside a per-character identity portrait) as the AI's
visual reference for each strip generation.

Post-processing chain after AI generates a strip:

1. `magick … -fuzz 12% -fill <chroma> -opaque <boundary>` — flatten
   boundary lines back to chroma so chroma-key removal treats them as
   background.
2. `remove_chroma_key.py --auto-key border` — produces alpha. The
   wider tolerance also catches the safe-zone semi-transparent overlay
   (lighter shade of chroma) as background.
3. `pick-poses.mjs --cell-mode=deterministic` — crops by known cell
   x-coords (362 px wide cells starting at x=0) and scores K=2
   alternates per cell for picking.

## Regenerating the templates

All 12 are authored by running the recipe below from this folder.
Cell dividers and silhouettes share the boundary-mark color (`MARK`)
so a single 3 px stroke pass paints both, and the existing
fuzz-50 boundary-flatten post-process erases the silhouette along
with the dividers in one go.

```bash
for TYPE in humanoid quadruped heavy winged; do
  case $TYPE in
    humanoid)  X1=69;  Y1=216; X2=293; Y2=668 ;;   # 224x452 anchored low
    quadruped) X1=41;  Y1=444; X2=321; Y2=668 ;;   # 280x224 anchored low
    heavy)     X1=41;  Y1=132; X2=321; Y2=668 ;;   # 280x536 anchored low
    winged)    X1=29;  Y1=110; X2=333; Y2=614 ;;   # 304x504 centered
  esac

  # silhouette per type — centered at cx=181 within each 362-wide cell
  case $TYPE in
    humanoid)  SILH=(
      "line  181,286    181,480"   "line  181,320    101,410"
      "line  181,320    261,410"   "line  181,480    131,640"
      "line  181,480    231,640"   "circle 181,256   211,256"
    ) ;;
    quadruped) SILH=(
      "ellipse 181,540  110,40 0,360" "ellipse 281,540  25,20 0,360"
      "line    71,540   50,510"       "line    101,580  101,660"
      "line    141,580  141,660"      "line    221,580  221,660"
      "line    261,580  261,660"
    ) ;;
    heavy)     SILH=(
      "line  181,220    181,480"   "line  181,240    90,440"
      "line  181,240    272,440"   "line  181,480    130,640"
      "line  181,480    232,640"   "circle 181,180   221,180"
    ) ;;
    winged)    SILH=(
      "line  181,200    181,500"   "line  181,500    131,600"
      "line  181,500    231,600"   "line  181,230    60,200"
      "line  181,230    70,260"    "line  181,230    302,200"
      "line  181,230    292,260"   "circle 181,170   211,170"
    ) ;;
  esac

  for CHROMA in green magenta blue; do
    case $CHROMA in
      green)   BG="#00ff00"; MARK="#ff00ff" ;;
      magenta) BG="#ff00ff"; MARK="#00ff00" ;;
      blue)    BG="#0000ff"; MARK="#ffff00" ;;
    esac

    SAFEZONE_ARGS=(); SILH_ARGS=()
    for dx in 0 362 724 1086 1448 1810; do
      SAFEZONE_ARGS+=(-draw "rectangle $((X1+dx)),${Y1} $((X2+dx)),${Y2}")
      for s in "${SILH[@]}"; do
        # Translate xy pairs by +dx. For `ellipse cx,cy rx,ry start,end`
        # only the first comma-pair is xy; rx,ry and angles must NOT
        # be shifted. For line/rectangle/circle all comma-pairs are xy.
        TRANS=$(echo "$s" | awk -v dx=$dx '{
          verb=$1
          for(i=2;i<=NF;i++){
            if($i~/,/){
              if(verb=="ellipse" && i>2) continue
              split($i,p,","); $i=(p[1]+dx)","p[2]
            }
          }
          print
        }')
        SILH_ARGS+=(-draw "$TRANS")
      done
    done

    magick -size 2172x724 "xc:$BG" \
      \( -size 2172x724 xc:none -fill "rgba(255,255,255,0.30)" \
         "${SAFEZONE_ARGS[@]}" \
      \) -composite \
      -strokewidth 3 -stroke "$MARK" -fill none \
      -draw "line 362,0 362,724"   -draw "line 724,0 724,724" \
      -draw "line 1086,0 1086,724" -draw "line 1448,0 1448,724" \
      -draw "line 1810,0 1810,724" \
      "${SILH_ARGS[@]}" \
      "creature-strip-template-${TYPE}-${CHROMA}.png"
  done
done
```

## Future templates

- Per-pose silhouette overlay templates (one per cell with a faint ghost
  of the target pose shape) — would further constrain pose layout but
  needs per-cell authoring effort. Not yet implemented.
- A `colossal` type (e.g. 360×360 centered) for hydra / titan / leviathan
  tier when those creatures land in the manifest.
