# Codex prompt — autonomous asset generation loop

> **Superseded for full creature generation.** The canonical way to
> generate / regenerate a creature's full animation set is now the
> **new approach** (`npm run assets:generate-pack`) — see
> [`new-approach-integration.md`](new-approach-integration.md). This
> codex 4-group loop is the predecessor; keep it as the reference for
> the **assembly + QC + contract back-end** (seed template, chroma
> profiles, `assets:assemble`, sheet-QC, per-role dimension table,
> ledger semantics) that the new approach reuses unchanged, and for
> one-off debugging or any asset bucket the new approach does not yet
> cover (e.g. audio). For the system map across both, see
> [`asset-gen-pipeline-overview.md`](asset-gen-pipeline-overview.md).

Paste the block below into Codex (or any agentic coding tool that has access to the
built-in `image_gen` skill at `~/.codex/skills/.system/imagegen/SKILL.md`).

It drives the **assets:** workflow end-to-end: ask the manifest for the next pending
image asset, build a full text prompt, generate via `image_gen`, post-process (chroma-key
removal + resize to spec), validate against the role's dimensions / alpha / file size,
mark done, loop. Audio and JSON entries are skipped.

---

## v2 — 4-group / 3-poses-per-call flow (CURRENT, 2026-05-20)

The big prompt block below is **legacy** (v1 K=2-two-strip flow). The
current creature-sprite pipeline supersedes it. For sprites only, use
the v2 sequence summarized here; everything else in the v1 block (per-
run setup, role-table lookup, chroma-profile selection, image_gen
rules, identity reference, validation, ledger semantics) still applies
verbatim.

**v1 → v2 mapping:**

| v1 (legacy) | v2 (current) |
|---|---|
| 2 strips × K=2 attempts = 4 `image_gen` calls | 4 single-shot calls, 1 per animation phase |
| Each call paints 6 poses | Each call paints 3 poses (~2× pixel budget per pose) |
| `--candidates-a / --candidates-b` + pick-poses | `--groups=1=p,2=p,3=p,4=p`, no picker |
| 2172×724 seeded template (`--cells=6`, nested-zones layout) | 1086×362 seeded template (`--cells=3`, solid chroma strip + chroma-tinted frame around each 272×272 cell safe zone; 2026-05-23 v4) |
| Output: 1 sprite (runtime size) | Output: 2 sprites — hi-Q master (`<slug>-hiq.png`, 2× cells) + runtime downscale |
| 2 sequential `assets:done` (sprite + animset) | 3 sequential `assets:done` (sprite, sprite:hiq, animset) |
| Reference is an ephemeral `$WORK/unit-references/<slug>/reference-alpha.png` | Reference is a manifest asset (`unit:<slug>:reference` → `assets/references/<slug>.png`), generated FIRST per unit and `assets:done`-marked before any sprite/portrait/icon |
| Workspace: `.tmp/<YYYYMMDD-HHMMSS>/<id-safe>/` (one folder per asset) | Workspace: `.tmp/<YYYYMMDD_HHMMSS>/<unit_slug>/<asset-kind>/` (one folder per unit per run, per-asset subfolders; time suffix added 2026-05-27 so same-day re-runs no longer clobber prior strips) |

**v2 per-sprite sequence (4 image_gen calls total):**

1. **Setup** — same as v1 §"Per-run setup" + §"Per-asset loop" steps 1–4
   (manifest lookup, `$UNIT_REFERENCE`, chroma-profile selection).
2. **Seeded template** — `npm run --silent assets:seed-template --
   --reference=$UNIT_REFERENCE --type=<...> --chroma=<color>
   --cells=3 --out-dir=$ASSET_WORK`. **Chroma-tinted frame layout**
   (2026-05-23 v4): solid 1086×362 chroma rectangle with a thin
   (4-px) chroma-tinted rectangle outline drawn around each cell's
   272×272 safe zone, and the reference creature composited centered
   inside each framed safe zone. The frame color sits inside the
   chroma-key kill zone so it removes cleanly along with the chroma
   background. Visible safe-zone boxes give the AI an explicit "stay
   inside this box" cue; the 45-px chroma margin between the frame
   and the slice line at x=362/x=724 leaves headroom for action
   poses (mid-leap combat, full stride). No flatten step in post-
   process — chroma-key removes both chroma and frame in one pass.
   See the v1 block below for the historical 4-zone nested layout
   and v3 for the no-divider intermediate that v4 replaced.
3. **Generate group 1 (idle, cells 0–2)** — load `seeded-template.png`
   + `reference-alpha.png` into the conversation, call `image_gen`
   with the seeded-preserve directive + the three idle `ai_pose_directive`
   strings from `prompt.txt`. Save the result as
   `$ASSET_WORK/group-1-idle-raw.png`.
4. **Post-process group 1** — chroma-key + frame-leak declean
   (chroma-tinted dashed-frame layout, 2026-05-27 v5):
   - `remove_chroma_key.py --input group-1-idle-raw.png --key-color
     $CHROMA --out group-1-idle.png --soft-matte
     --transparent-threshold 12 --opaque-threshold 220 --despill`.
   - `node scripts/declean-frame-leak.mjs --in=group-1-idle.png
     --in-place --cells=3` — scrub leftover frame-guide pixels
     (soft-matte halo at the v5 frame positions; gray rectangle
     residue if the AI substituted the dashed green guides with
     neutral gray). Idempotent. The codex driver runs this
     automatically when `--auto-declean-frames` is ON (default).
   No flatten step. Both the chroma fill and the chroma-tinted
   dashed-frame outline share one chroma-key kill zone (frame delta
   is ~26 from chroma; verified to key out cleanly with --despill).
   Pipeline is identical to the reference-image pipeline (step 2),
   plus the declean post-process specific to sprite groups.
   Character keeps every painted pixel except the actual chroma
   background and the frame outline.
5. **Verify group 1** — `view_image group-1-idle-raw.png`. Confirm
   dims 1086×362 (±20), 3 distinct characters centered roughly at
   x = 181 / 543 / 905, none crossing x = 362 or x = 724. If bad:
   regen this group only, max 3 retries, then `STUCK: <id> — group 1
   stuck`.
6. **Repeat for groups 2 (locomotion, cells 3–5), 3 (combat, cells
   6–8), 4 (death, cells 9–11).** Reload the SAME seeded-template +
   reference-alpha before each call — never use a prior group's
   output as identity reference. Each group has its own per-cell
   `ai_pose_directive` block in `prompt.txt`.

   **Scale anchor across all four calls — TORSO-CONSTANT, not
   bounding-box (CRITICAL, 2026-05-30).** Each animation phase is a
   SEPARATE `image_gen` call, so the model re-establishes the
   creature's absolute scale four independent times. The quantity that
   must stay constant across all four calls is the creature's TORSO /
   BODY CORE — the central body mass, EXCLUDING legs, neck, tail,
   wings, weapons, and breath/FX. Do NOT anchor scale on the bounding
   box (head-to-feet height, head-to-tail length, or the longest
   visible span): a compact idle crouch and a stretched locomotion
   leap have very different bounding boxes for the SAME animal, so
   matching the bounding box across phases renders the crouch's torso
   BIGGER than the run's — the exact "idle wolves bigger than the
   rest" defect. The seeded-preserve directive's legacy "IDENTICAL
   SCALE" rule (which measures the longest body dimension) is
   SUPERSEDED by this torso rule for v2 sprites. Concretely, in EVERY
   group call:
   - The seeded mannequin in each cell's safe-zone box is the scale
     reference. Draw the animated pose so its TORSO occupies the same
     fraction of the cell as the mannequin's torso (torso width ≈ the
     mannequin's torso width), regardless of how the limbs move.
   - The safe-zone frame is a CONTAINMENT bound (maximum extent), NOT
     a fill target. Let an extended pose's legs / tail / wings reach
     toward the frame, and let a compact pose leave more empty space
     around a SAME-SIZED torso. Never scale the whole creature UP just
     to fill the frame, nor DOWN just because a pose is compact.
   - Within one strip, every cell's torso matches within ~5%; ACROSS
     the four phase strips the torso must hold the same absolute size
     too — that is the only way the assembled sheet animates without
     the creature pulsing bigger/smaller between phases.

   **Silhouette consistency within a phase — POSE, not just scale
   (2026-06-01).** Torso-constant scale is necessary but NOT sufficient:
   two frames at the SAME torso mass still read as different sizes if
   one stands taller, rears, or raises its head. So within ONE phase the
   frames must ALSO share a constant SILHOUETTE ENVELOPE — same standing
   height, body bulk, head height and neck angle — varying ONLY the
   animated motion (idle: a subtle breath / weight-shift, NOT a raised
   head; walk: the legs; attack: the strike arc; death: the collapse).
   This is the PRIMARY (source-side) lever — the AI should not draw the
   outlier at all. The driver injects it as a HARD requirement into every
   group's `image_gen` instruction (`assets-codex-driver.mjs` ·
   `buildPerUnitPrompt`, "POSE-SIZE CONSISTENCY" block + the idle-group
   append). DOWNSTREAM, the assembler ALSO corrects a residual via an
   intra-phase HEIGHT-equalize backstop: within a LOOP phase (idle,
   locomotion — NOT the one-shot combat/death, whose frames have
   intentional height progression: a strike lunges, a death pose
   collapses recoil → fall → lie) it SHRINKS any cell whose torso-scaled
   silhouette HEIGHT exceeds the group median by >10 % back toward it
   (shrink-only, capped 0.80×, SKIPS airborne frames so a flight lift
   survives), so a head-raised idle frame is pulled into line on
   RE-ASSEMBLY with no regen (auroral idle cell-2: height 92→81 px).
   Logged `[height-equalize]`; opt out `--no-height-equalize`. Both are
   INTRA-phase only — cross-phase height differences (a lying death frame
   is shorter than a standing idle) are correct and intended; and only
   LOOPING phases are equalized, because one-shot sequences are MEANT to
   change size frame to frame.

   The assembler enforces the same definition downstream: it measures
   eroded TORSO MASS (not bbox) and per-group scale-calibrates each
   phase's median torso to the cross-group reference (the
   `[group-calibrate]` log line; `scripts/lib/magick-bbox.mjs` ·
   `calibratedBodyMeasure`). Generating at a constant torso keeps that
   correction near-zero and avoids the [0.78,1.30]×median clamp having
   to rescue an out-of-band phase (a phase whose torso overflows the
   ceiling renders ~1.5× too big before calibration catches it).
6.5. **Group-bbox validation — FATAL-only mode** (gate before assemble
   — split into fatal/advisory 2026-05-25). After all 4 chroma-keyed
   groups exist, run:

       npm run --silent assets:validate-group-bbox -- \
         --groups=1=$ASSET_WORK/group-1-idle.png,2=$ASSET_WORK/group-2-locomotion.png,3=$ASSET_WORK/group-3-combat.png,4=$ASSET_WORK/group-4-death.png \
         --fatal-only

   With `--fatal-only`, the validator exits 1 ONLY for:
   - **EMPTY cells** (AI rendered nothing in that cell) — must regen,
     the assembler has nothing to slice.
   - **BOUNDARY-touched cells** (character clipped to the cell edge) —
     must regen, the assembler's slice will cut the character.

   Intra-group size variance and cross-group spread emit `[ADVISORY]`
   lines but exit 0. Those are resolved post-assembly by the sheet-QC
   pass: vision-LLM evaluates the assembled sprite → emits `rescale`
   actions → driver calls `assets:override-cell --multiply-target-fill`
   → re-assembles with `--responsive-cell` (cell + sheet dim grow if
   needed). **The codex session must NOT regen on advisory lines** —
   that path burned 40 minutes of session time in the pre-2026-05-25
   prompt before the timeout killed the run.

   Loop: regen FATAL groups (max 2 attempts per group), proceed to
   assemble once the validator exits 0 (or after the regen cap is
   hit; the operator inspects failures manually).

7. **Assemble** — single `assets:assemble` call wires up all 4 groups
   and emits both the hi-Q master AND the runtime sprite + animset:

       npm run --silent assets:assemble -- "$ID" \
         --groups=1=$ASSET_WORK/group-1-idle.png,2=$ASSET_WORK/group-2-locomotion.png,3=$ASSET_WORK/group-3-combat.png,4=$ASSET_WORK/group-4-death.png \
         --cell-size=<runtime WxH from manifest> \
         --no-validate

   The assembler reads `${ID}:hiq` from the manifest to determine the
   hi-Q cell size (default 2× runtime), slices each group into N
   cells, and **per-cell normalizes** each cell's bbox height to
   `DEFAULT_CELL_FILL × hi-Q cell height` (default 0.92, per-pose
   `target_fill` overrides honored from `painted_cells`). This
   replaces the prior MAX-anchor shared-scale step: each cell is
   independent, so cross-group height parity is automatic. Composites
   the hi-Q sheet, then magick-downscales to the runtime sheet — the
   downscale ratio MUST be a uniform integer factor (e.g. ×2), and
   `validateAsset` rejects mismatched hi-Q ↔ runtime `_cell_dim`
   pairs (catches the historical 192×192 hi-Q ↔ 128×96 runtime
   non-uniform-squash bug).

   **Per-group scale calibration (2026-05-30):** the per-cell
   normalize sizes every cell so its eroded TORSO MASS matches the
   sheet median (clamped to [0.78,1.30]×median). Because each phase is
   a separate `image_gen` call, a whole GROUP can drift in absolute
   scale (auroral_hound's idle strip measured ~1.24× the other groups'
   torso mass). Before clamping, the assembler computes a per-group
   factor = cross-group-reference-median ÷ this-group's-median and
   applies it to the clamp comparison, then divides it back out — so a
   cell already inside the band is untouched (the factor is a no-op on
   render), while a group whose torso OVERFLOWS the ceiling is rescued
   to the median instead of pinning at 1.30× and rendering ~1.5× too
   big (`scripts/lib/magick-bbox.mjs` · `calibratedBodyMeasure`, logged
   as `[group-calibrate]`). This is the safety net for the cross-call
   drift the source-side torso-constant rule (step 6) aims to prevent;
   on a well-generated sheet it stays inert.

   **Interior-hole repair (2026-05-31):** before measurement and
   compositing, the assembler scans each group strip for TRUE interior
   holes — transparent pixels fully ENCLOSED by body (not reachable from
   the strip border) — and refills them (alpha→opaque, RGB grassfire-
   inpainted from neighbouring body). This repairs the chroma-key
   "transparent head / streak" casualty: wherever a creature's body
   colour drifts within the key's fuzz radius (the auroral hound's
   teal/azure aurora streaks vs a GREEN key dropped 4–7 % of the torso),
   the key punches see-through holes INTO the silhouette. It is chroma-
   AND creature-agnostic — the only robust extraction fix where NO single
   key colour is collision-free for a multi-hue subject. Leg gaps /
   concavities open to the border are exterior and untouched, so the
   silhouette is preserved (`scripts/lib/hole-fill.mjs`, logged as
   `[hole-fill]`; opt out with `--no-hole-fill`). This is now the PRIMARY
   casualty defence — the chroma auto-swap leans on it instead of chasing
   sub-2 % over-extraction.

   **Strip-resolution normalization (2026-05-29):** before slicing,
   the assembler resizes any input strip whose height ≠ the layout
   height (362 px, the `--cells=3` seed-template height) back to 362 px
   with the aspect preserved (so image_gen's native 2172×724 output →
   1086×362). The agent therefore no longer needs to downscale strips
   by hand. This closes a whole failure class: when the agent
   downscaled only SOME of the four group strips (observed: idle at 1×
   = 1086×362, the three auto-regen strips left at 2× = 2172×724), the
   mixed resolution poisoned the cross-cell torso-mass median — a 2×
   strip carries ~4× the pixel mass for the same creature, so the
   sheet-QC read the 1× cells as "tiny" and wrote runaway `target_fill`
   overrides (cell giants at 1.5, an empty speck at 0.115). The
   normalization is deterministic and on by default; opt out with
   `--no-strip-normalize`. It also means the `--cell-size=<runtime WxH>`
   hint above is a convenience, not a correctness requirement — the
   measurement no longer depends on the strip arriving at any
   particular resolution.

8. **Visual review** — `view_image` the hi-Q sheet at the manifest's
   hi-Q path (`<slug>-hiq.png`). One bad group = regen ONLY that
   group (one image_gen call), re-run group-bbox validation, then
   re-run `assets:assemble`. No contact-sheet rejection mechanism in
   v2; there are no K=2 alternates to swap to.

9. **Mark done** — sequential `assets:done` calls (never parallel,
   ledger races). The reference (if just generated this loop) was
   marked done in step 0; here we close out the sprite chain:

       npm run --silent assets:done -- "$ID"           # runtime sprite
       npm run --silent assets:done -- "${ID}:hiq"     # hi-Q master
       ANIMSET_ID="${ID%:sprite}:animset"
       npm run --silent assets:done -- "$ANIMSET_ID"

   **Step 0 (per unit, runs once before the sprite chain):**

       REF_ID="${ID%:sprite}:reference"
       if [[ $(npm run --silent assets:show -- "$REF_ID" | grep -c '"_status": "pending"') -eq 1 ]]; then
         # image_gen → $UNIT_WORK/reference-raw.png
         # remove_chroma_key.py → $UNIT_WORK/reference-alpha.png
         cp "$UNIT_WORK/reference-alpha.png" \
           "resources/packs/$PACK/assets/references/${UNIT_SLUG//_/-}.png"
         npm run --silent assets:done -- "$REF_ID"
       else
         # Reference already in pack — copy to workspace for local reads.
         cp "resources/packs/$PACK/assets/references/${UNIT_SLUG//_/-}.png" \
           "$UNIT_WORK/reference-alpha.png"
       fi

**v2 prohibitions:**

- Do NOT short-circuit to 3 groups (skip a phase). The animset
  references every cell; a missing group leaves transparent gaps.
- Do NOT merge two phases into one image_gen call. The pixel budget /
  identity-hold gain only materializes at 3 poses per call.
- Do NOT swap to `--candidates-a / --candidates-b` mid-loop. The
  legacy K=2 path bypasses the hi-Q output and produces a single
  runtime sheet — incompatible with the v2 manifest's `:hiq` entry.

---

> **⚠ LEGACY HISTORICAL DOC BELOW.** The prompt block that follows
> describes the **v1 K=2-two-strip flow** with the pre-2026-05-22
> nested-zones template (WHITE frame + OUTER + MIDDLE + INNER chroma
> per cell, 2172×724 or 1086×724 strips, 4 flatten passes in post-
> process). The seeder no longer produces that layout — it now emits
> the simple chroma + magenta-divider layout described in the v2
> section above. Keep this block for setup / chroma-key / identity-
> reference / ledger rules (those still apply verbatim), but ignore
> the template-anatomy and 4-flatten-pass details.

## Copy this prompt into Codex

````text
You are running in the repo's working directory (run `pwd` to confirm).
All paths below are relative to the repo root unless prefixed with
`$WORK` (the timestamped run-root under `.tmp/`) or `$ASSET_WORK`
(`$WORK/<id-safe>/` — per-asset scratch folder, one per loop iteration).

A manifest at `docs/planning/mvp-asset-deliverables.json` lists every game asset to
generate. The repo ships an `assets:*` workflow:

  npm run --silent assets:next     -- --kind=image --id-only       # next pending id
  npm run --silent assets:show     -- <id>                          # entry JSON
  npm run --silent assets:prompt   -- <id>                          # full text prompt
  npm run --silent assets:validate -- <id>                          # exits 1 on failure
  npm run --silent assets:done     -- <id>                          # mark done in ledger
  npm run --silent assets:status                                    # overall progress

The `imagegen` skill at `~/.codex/skills/.system/imagegen/SKILL.md` is available.

## Generation tool rules — strict

- ALWAYS use the built-in `image_gen` AI tool for every image generation in this loop.
- NEVER use the Python CLI fallback (`scripts/image_gen.py`, `gpt-image-2`,
  `gpt-image-1.5`, `generate-batch`, etc.). It is forbidden in this loop even when
  the request involves transparent backgrounds, multiple variants, or specific
  pixel dimensions.
- NEVER ask the user for `OPENAI_API_KEY`. The built-in `image_gen` tool needs none.
- If the built-in tool fails for a specific asset, log "FAIL: <id> — built-in
  image_gen failed" and move on to the next asset. Do NOT downgrade to the CLI.
- Transparent backgrounds: stay on the built-in tool and use the chroma-key workflow
  (#00ff00 background + the `remove_chroma_key.py` post-processing helper). That
  helper is a pixel-level color-to-alpha converter, NOT a generator — it transforms
  the AI-generated bitmap; it does not create new image content.
- Post-processing tools allowed in this loop: `remove_chroma_key.py` (chroma-key to
  alpha), `sips` (resize), `magick` (composite). These are deterministic pixel
  operations, not generators.

## Goal

Generate every pending IMAGE asset (kinds: image, sprite, atlas, tile). Skip every
audio (.ogg, .mp3) and JSON (.json) entry. Use `--kind=image` then `--kind=sprite`
then `--kind=tile` then `--kind=atlas` to drain those buckets one at a time.

## Per-run setup (once at the start)

Create a timestamped working directory under `.tmp/` so intermediate files
from this run don't collide with previous runs and stay scoped to the
repo. Do NOT write to `/tmp/` — the repo's `.tmp/` is gitignored and keeps
runs side-by-side for inspection.

    export WORK=".tmp/$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$WORK"

Inside `$WORK`, each processed asset gets its OWN subfolder (created in
step 1 of the loop) so its entry JSON, prompt text, raw/alpha PNGs,
strip attempts, contact sheet, and pick report all live together and
nothing gets overwritten when the loop moves to the next id. That makes
post-run review and debugging trivial: `ls .tmp/<run-id>/` shows one
folder per asset.

The path convention is:

    $WORK/<ID_SAFE>/<file>

where `ID_SAFE` = `$ID` with `:` replaced by `_` (e.g.
`unit:ash_scout:portrait` → `unit_ash_scout_portrait`). The loop sets
`ASSET_WORK="$WORK/$ID_SAFE"` per iteration; every `$ASSET_WORK/<file>`
reference below resolves under that subfolder.

## Per-asset loop

For each asset:

1. Get next id and set up the per-asset scratch folder:

    ID=$(npm run --silent assets:next -- --kind=image --id-only 2>/dev/null)
    [ -z "$ID" ] && break
    ID_SAFE="${ID//:/_}"
    ASSET_WORK="$WORK/$ID_SAFE"
    mkdir -p "$ASSET_WORK"

2. Read entry + assembled prompt:

    npm run --silent assets:show   -- "$ID" > "$ASSET_WORK/entry.json"
    npm run --silent assets:prompt -- "$ID" > "$ASSET_WORK/prompt.txt"

    PACK=$(jq -r '._pack'  "$ASSET_WORK/entry.json")
    ROLE=$(jq -r '._role'  "$ASSET_WORK/entry.json")
    REL=$(jq  -r '.path'   "$ASSET_WORK/entry.json")
    TARGET="resources/packs/$PACK/$REL"
    mkdir -p "$(dirname "$TARGET")"

2b. For unit visuals, ensure there is ONE canonical generated creature
    reference for the unit before making sprite / portrait / icon
    assets. This reference is the identity anchor for every visual asset
    of that unit.

    Derive the unit slug and shared reference folder:

        UNIT_SLUG=""
        UNIT_REF_DIR=""
        UNIT_REFERENCE=""
        if [[ "$ID" == unit:*:* ]]; then
          UNIT_SLUG="${ID#unit:}"
          UNIT_SLUG="${UNIT_SLUG%%:*}"
          UNIT_REF_DIR="$WORK/unit-references/$UNIT_SLUG"
          UNIT_REFERENCE="$UNIT_REF_DIR/reference-alpha.png"
          mkdir -p "$UNIT_REF_DIR"
        fi

    If this is a `creature-sprite`, `unit-portrait`, or `unit-icon`
    asset and `$UNIT_REFERENCE` does not exist yet, generate it FIRST
    with the built-in image_gen tool. Read `CHROMA_NAME` / `CHROMA`
    from the prompt's manifest-locked `Chroma profile:` line using the
    snippet in step 4 — do NOT re-derive from the subject palette
    (the boundary-color hazard is documented there). Use the
    subject block from `$ASSET_WORK/prompt.txt`, but override the
    current role framing:

        CANONICAL CREATURE REFERENCE for all visuals of this unit.
        Full-body character reference, clean neutral pose, facing right,
        same final design that sprite sheet, portrait, and icon must use.
        Show the complete silhouette, weapon, armor/clothing, face/head,
        body proportions, palette, and material rendering.
        No scene, no extra characters, no text.

        Render on a perfectly flat solid ${CHROMA} chroma-key background
        for background removal. The background must be one uniform color
        with no shadows, gradients, texture, reflections, floor plane, or
        lighting variation. Keep the subject fully separated with crisp
        edges and generous padding. Do not use ${CHROMA} anywhere in the
        subject. No cast shadow, no contact shadow, no reflection, no
        watermark, and no text. The bright ${CHROMA} field is a chroma-key
        marker, NOT lighting and NOT magical aura — do not paint any
        ${CHROMA} glow, flame, halo, rune-light, particle, or aura onto
        the character; the subject's magical signature (if any) uses only
        the colors named in the subject block's palette.

    Save the raw generated image and alpha cutout. Use the standard
    chroma-key flags — do NOT add `--edge-contract 1` here, even for
    glow-emitting units on blue chroma. Edge-contract shrinks the
    alpha matte by 1 px before feathering, which combined with
    `--despill` over-eats character pixels that carry subtle chroma
    undertones (the AI bleeds blue into warm-palette characters as
    faint ambient shading, even with the STRICT CONTAINMENT directive
    in place). Reserve `--edge-contract 1` for the chroma-fringe
    retry path documented in step 6a — never as a first-pass default.

        cp "$GEN_REFERENCE" "$UNIT_REF_DIR/reference-raw.png"
        python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
          --input "$UNIT_REF_DIR/reference-raw.png" \
          --out "$UNIT_REFERENCE" \
          --auto-key border --soft-matte \
          --transparent-threshold 12 --opaque-threshold 220 --despill

    For later unit assets, do NOT generate a new creature identity.
    Reuse `$UNIT_REFERENCE`. This is what keeps sprite, portrait, and
    icon looking like one character instead of three close variants.

3. Decide target dimensions and alpha policy from $ROLE. Use this table:

   creature-sprite      → sheet 768x480, cell 128x96, alpha REQUIRED, see "sprite-sheet special case" below
   unit-portrait        → 256x256, alpha REQUIRED
   unit-icon            → 64x64,   alpha REQUIRED
   hero-portrait        → 256x256, alpha REQUIRED
   hero-mapsprite       → 64x64,   alpha REQUIRED
   building-icon        → 64x64,   alpha REQUIRED
   building-overlay     → 192x192, alpha REQUIRED
   ability-icon         → 64x64,   alpha REQUIRED
   spell-icon           → 64x64,   alpha REQUIRED
   artifact-icon        → 64x64,   alpha REQUIRED
   hex-tile             → 32x32,   alpha FORBIDDEN  (no chroma-key, no removal)
   map-object           → 32x32 or 64x64 per entry  (read jq '._dim'), alpha REQUIRED
   resource-icon        → 32x32,   alpha REQUIRED
   stat-icon            → 32x32,   alpha REQUIRED
   status-icon          → 32x32,   alpha REQUIRED
   ui-button            → 192x48,  alpha REQUIRED
   ui-corner            → 64x64,   alpha REQUIRED
   ui-edge              → 64x16 or 16x64 (read jq '._dim'), alpha REQUIRED
   ui-tile              → 256x256, alpha REQUIRED
   ui-cursor            → 32x32,   alpha REQUIRED
   town-panorama        → 1600x900, alpha NOT REQUIRED (don't chroma-key)
   screen-backdrop      → 1920x1080, alpha NOT REQUIRED
   screen-frame         → 1920x1080, alpha REQUIRED (center transparent)
   faction-banner       → 128x128, alpha REQUIRED

4. Build the `image_gen` prompt. Take everything in `$ASSET_WORK/prompt.txt` verbatim
   (it carries style anchor, palette hex, role spec, subject block). If the role
   requires alpha, read `CHROMA_NAME` from the prompt's `Chroma profile:`
   line — but **prefer the sidecar `$UNIT_WORK/chroma.json` when it
   exists** (the driver's auto-chroma loop may have already swapped the
   chroma after an empirical re-check on the generated reference; see
   `.agents/skills/asset-gen-loop/SKILL.md` § 5.7). **The re-check
   measures the RAW pre-key reference (`reference/raw.png`) with the
   chroma fill excluded by color, NOT the post-key `reference-alpha.png`
   (2026-05-30 fix).** Measuring the post-key cutout was a blind spot:
   the casualty pixels the chroma-key over-extracted (teal/azure fur
   adjacent to green) are ALREADY transparent there, so the green
   collision always read 0px and the loop never swapped — the
   "transparent head" defect. On the RAW image those casualties are
   still opaque, so green's over-extraction is visible (auroral_hound:
   green 3709px / 0.90% vs magenta 0px). **The auto-swap now fires ONLY
   on the ABSOLUTE gate (>2% of the body genuinely erased); the old
   `relative` trigger is disabled (`relImprovementFactor:0`,
   2026-05-31).** That trigger measured an ALTERNATIVE chroma's collision
   on an image generated with the CURRENT chroma — but the dominant
   signal there is chroma BLEED (the AI rim-lighting the subject in the
   background colour), present only for the current colour, so an
   alternative always read ~0px and the loop ping-ponged
   green→magenta→green, burning a full codex regen per hop and often
   landing back on the original colliding colour. Sub-2% "transparent
   head" casualties are now repaired by the assembler's interior-hole
   fill instead of chased by a swap, and an **oscillation guard** refuses
   to swap to any chroma already tried this unit (tracked in the
   sidecar's `tried` list). The static palette-
   conflict table below is now a fallback / explanation for the
   automated picker in `scripts/lib/chroma-picker.mjs#pickChromaProfile`,
   which scores each candidate chroma against the unit's declared
   palette + signature hexes using maximin distance:

   | Profile | Chroma hex | Boundary | Eats palettes containing |
   |---|---|---|---|
   | `green`   | `#00ff00` | magenta `#ff00ff` | green/forest leaf tones, **teal/cyan iridescent fur** (auroral hound's signature), bright lime highlights |
   | `magenta` | `#ff00ff` | yellow `#ffff00`  | fire-yellow, gold, bright orange (50 % fuzz radius ~127 RGB), hot pink, fuchsia |
   | `blue`    | `#0000ff` | yellow `#ffff00`  | fire-yellow, gold, bright orange (same), **azure/cyan accents** (frost/ice palettes), pure blue rim light |

   Resolve the hex (prefer sidecar):

       # 1. Sidecar wins if it exists (auto-chroma swap result)
       if [[ -f "$UNIT_WORK/chroma.json" ]]; then
         CHROMA_NAME=$(jq -r '.chosen' "$UNIT_WORK/chroma.json")
       else
         CHROMA_NAME=$(grep -m1 '^Chroma profile:' "$ASSET_WORK/prompt.txt" \
           | sed -E 's/^Chroma profile: ([a-z]+).*/\1/')
       fi
       [[ -z "$CHROMA_NAME" ]] && CHROMA_NAME=green   # safe fallback (warm palettes survive)
       case "$CHROMA_NAME" in
         green)   CHROMA="#00ff00" ;;
         magenta) CHROMA="#ff00ff" ;;
         blue)    CHROMA="#0000ff" ;;
         *) echo "unknown chroma: $CHROMA_NAME" >&2; exit 1 ;;
       esac

   APPEND this suffix (per the imagegen skill's transparent-image workflow):

       Render on a perfectly flat solid ${CHROMA} chroma-key background for background
       removal. The background must be one uniform color with no shadows, gradients,
       texture, reflections, floor plane, or lighting variation. Keep the subject
       fully separated with crisp edges and generous padding. Do not use ${CHROMA}
       anywhere in the subject. No cast shadow, no contact shadow, no reflection,
       no watermark, and no text. The bright ${CHROMA} field is a chroma-key marker,
       NOT lighting and NOT magical aura — do not paint any ${CHROMA} glow, flame,
       halo, rune-light, particle, or aura onto the character; the subject's
       magical signature (if any) uses only the colors named in the subject's palette.

   If the role forbids alpha (hex-tile, town-panorama, screen-backdrop): no chroma-key
   suffix. Generate opaque on the natural environment background.

   Unit portrait / icon identity rule: when `$ROLE` is `unit-portrait`
   or `unit-icon`, load `$UNIT_REFERENCE` into the conversation before
   the image_gen call and append:

       Use the loaded canonical creature reference as the strict identity
       source. This asset must depict the SAME character: same face/head,
       body proportions, armor/clothing, weapon design, palette, material
       rendering, and lighting direction. Adapt only the framing required
       by this role (`unit-portrait` or `unit-icon`); do not redesign the
       character and do not introduce a variant.

   Creature sprites skip the generic generation in steps 4-7 and use the
   sprite-sheet special case below after `$UNIT_REFERENCE` exists.

5. Generate with the built-in `image_gen` tool. The skill saves to
   `$CODEX_HOME/generated_images/<name>.png`. Note the returned path as $GEN.

6. Post-process to match the spec:

   a. If alpha is REQUIRED: remove the chroma key.

       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$GEN" \
         --out "$ASSET_WORK/alpha.png" \
         --auto-key border --soft-matte \
         --transparent-threshold 12 --opaque-threshold 220 --despill

       Validate the alpha by spot-checking corners; if a fringe remains, retry the
       call once with `--edge-contract 1`. Edge-contract is ONLY for the
       chroma-fringe retry path — adding it to the first-pass default (including
       for glow-emitting blue-chroma units) gutted character interiors in
       practice. Reach for it only when you can SEE a fringe on the standard
       pass.

       Set SRC="$ASSET_WORK/alpha.png".

   b. If alpha is FORBIDDEN: SRC=$GEN.

7. Resize and save to $TARGET. Use `sips` (built-in on macOS):

       sips -z $TARGET_H $TARGET_W "$SRC" --out "$TARGET" >/dev/null

   $TARGET_W and $TARGET_H come from the role table in step 3. For roles whose
   dimensions vary per asset (map-object, ui-edge), read `_dim` from the entry JSON.

8. SPRITE-SHEET SPECIAL CASE — when $ROLE == "creature-sprite":

   First, skip non-minimum tiers — they need a per-frame IP-Adapter/LoRA pipeline
   that's out of scope for this loop:

       BUDGET=$(npm run --silent assets:show -- "$ID" | jq -r '._frame_budget // "target"')
       if [[ "$BUDGET" != "minimum" ]]; then
         echo "SKIP: $ID (frame_budget=$BUDGET — not in scope for this loop)"
         continue
       fi

   ----- CELL-SIZE EVALUATION (per creature) -----

   Decide the cell size for THIS creature before generating strips. The
   assembler accepts `--cell-size=WxH` to override the role default. Pick
   based on the creature's silhouette / lore — bigger creatures want bigger
   cells so their attack/lunge/death poses don't get per-cell width-fit
   compressed.

   Precedence (the assembler enforces this; you only need to pass the flag
   when you want to override the manifest):
     1. --cell-size CLI flag (THIS evaluation step)
     2. asset._cell_dim field in the manifest (manual lock per asset)
     3. role default from the manifest (currently 128x96 for creature-sprite)

   Read the asset entry's subject/lore (jq '.subject_brief, .creature_class,
   .name' from $ASSET_WORK/entry.json) and map to a cell size using this
   table. Round to one of these "common" sizes for tooling compatibility:

       humanoid medium    (scout, archer, mage, knight, skirmisher)  → 96x96
       quadruped medium   (wolf, hound, panther, hyena)              → 128x96
       heavy infantry     (orc, troll-small, ogre-small)             → 128x128
       large beast        (bear, lion, dire-wolf, boar-large)        → 144x128
       cavalry            (horseman, centaur, knight-mounted)        → 144x128
       huge creature      (dragon, wyvern, manticore)                → 192x144
       colossal           (hydra, titan, leviathan)                  → 192x192

   If unsure between two tiers, pick the SMALLER one — a small unit in a
   slightly-too-tight cell looks OK; a big unit in a way-too-small cell
   gets cropped. The downstream pick-poses pipeline can still per-cell
   shrink wide outliers safely.

   Save the chosen size to a variable for use in the assemble call:

       CELL_SIZE="128x96"   # or whatever the table says

   For minimum-tier sprites, the manifest's painted_cells block defines
   12 painted cells across 2 rows, generated as TWO horizontal strips:

     - STRIP A (cells 0-5, top row) = idle + locomotion poses
     - STRIP B (cells 6-11, second row) = combat + death poses

   Both strips MUST be generated from the same seeded reference template:
   a deterministic 2172×724 layout whose 6 INNER boxes already contain
   the same cropped, scaled creature cutout. Strip B should NOT use
   strip A as its main identity reference; re-load the seeded template
   and alpha reference so combat/death frames inherit the same scale,
   INNER box placement, face, armor, weapon, palette, and lighting as
   strip A.

   IMPORTANT — K=2 ATTEMPTS PER STRIP: each strip is generated TWICE (two
   image_gen calls with the same prompt). The contour-aware picker
   (scripts/pick-poses.mjs) then extracts every pose from every attempt
   and recombines the best per pose-slot. Net cost: 4 image_gen calls
   total (2 per strip) vs. 2 calls + retries on failure. Usually cheaper
   than a single retry, and far more resilient — a single bad pose in
   one attempt no longer forces a whole-strip regen.

   DO NOT short-circuit K=2. Always generate both attempts before
   inspecting either one. The picker needs both to score alternates per
   cell — if you only run one attempt because it "looked fine", the
   picker has no fallback for any cell that turns out to be bad in
   contact-sheet review. Conversely, do NOT retry image_gen mid-strip
   on a transient API error; just generate the second attempt as
   planned. The only legitimate regen trigger is the
   `no pose blob detected` failure described in the retry-prompt
   section below.

   The assets:prompt output already enumerates all 12 cells with their pose
   directives and a "strip" field that says which strip each cell belongs to.
   For each strip, build the AI prompt as a multi-pose request with EXPLICIT
   containment rules so the slicer doesn't clip limbs or weapons.

   ----- SELECT BODY-TYPE + CHROMA-KEY + LAYOUT TEMPLATE -----

   Pick TWO axes for this creature:

   (a) TYPE — body-plan tag. The LAYOUT is IDENTICAL across all three
       types. Each 362×724 cell has THREE visibly nested SQUARES
       (height = width) plus a WHITE frame on ALL FOUR sides (hard
       boundary):
         - WHITE frame  top 201 px, bottom 201 px, left 20 px, right
                        20 px — wraps the OUTER square on every side
                        so each cell shows a clear standalone
                        "square-in-square-in-square" layout. Any
                        character pixel in white is a LOUD fail.
         - OUTER square 322×322 at (20, 201). Filled with a per-profile
                        distinct color (red / blue / cyan — see CHROMA
                        table). Recovery zone: character SHOULD NOT
                        be here; if it bleeds in, the bleed detector
                        logs the overflow but pick-poses still crops
                        to the inner box. Soft fail.
         - MIDDLE square 262×262 at (50, 231), inset 30 px on every
                        side from OUTER. Filled with lighter chroma.
                        Safezone — weapons, cloak, extended limbs,
                        FX ARE allowed here.
         - INNER square 202×202 at (80, 261), inset 30 px on every
                        side from MIDDLE. Filled with pure CHROMA.
                        Character body MUST fit here. (No
                        inner-flatten pass needed in post-process:
                        this box is already chroma.)
       All three zones are SQUARES (height = width). The reference
       creature is always centered (both horizontally and vertically)
       inside the inner square. Type is currently a tag used by future
       per-type prompt tweaks; the seeded template PNG layout itself
       is identical across types.

       quadruped   — hounds, wolves, big cats, bears (wide low on 4 legs).
       humanoid    — every biped: scouts, archers, mages, casters,
                     knights, wardens, captains, ogres.
       colossal    — phoenix, dragons, wyverns, hydras, titans,
                     gryphons, harpies — ANY flyer.

       The agent sees three visibly nested SQUARES per cell (each
       wrapped by a WHITE frame on every side): OUTER (deep crimson / blue /
       cyan per profile) → MIDDLE (lighter chroma) → INNER (pure
       chroma — character body fits here). The character's body fits
       inside the 202×202 INNER square, NOT the 262×262 MIDDLE or
       322×322 OUTER. Weapons, cloak, extended limbs may extend into
       the MIDDLE square; they MUST NOT touch the OUTER square and
       MUST NOT touch the WHITE frame.

       Cross-creature size variation (a phoenix should look bigger
       than a hound at render time) comes from each unit's _cell_dim
       at sprite-sheet assembly time, NOT from the template. The
       template's job is consistency across the 6 cells of one strip,
       not absolute scale across creatures.

       The seeded cutout gives Imagegen a concrete size lock before
       animation: it should animate the body inside this footprint, not
       invent larger per-cell boxes or resize the character between
       cells. pick-poses still normalizes per-creature so cross-creature
       size feel comes from each creature's _cell_dim in the manifest.

       Save:  TYPE="humanoid"   # or quadruped / colossal

   (b) CHROMA — chroma-key color. Must NOT overlap the creature's
       palette, or removal eats part of the character. Each profile
       has FOUR colors: CHROMA (INNER box fill — also the chroma-key
       target), BOUNDARY (cell dividers), MIDDLE (lighter chroma —
       safezone ring), and OUTER (recovery zone — per-profile
       distinct color). BOUNDARY, MIDDLE, and OUTER all get flattened
       to CHROMA in post-process before chroma-key removal — they
       must each be safe vs the creature's palette. WHITE is the hard
       boundary (top/bottom bands) and is NEVER flattened — its
       presence after generation is the violation signal.

       CHROMA="#00ff00"  CHROMA_NAME="green"    BOUNDARY="#ff00ff"  MIDDLE="#4dff4d"  OUTER="#cc0044"  # default — for orange/red/brown/charcoal/gold/ash palettes (Emberwild); deep-crimson OUTER is ~140 RGB from pyre-red (was #ff0000 with only 5-unit margin against pyre-red AA edges)
       CHROMA="#ff00ff"  CHROMA_NAME="magenta"  BOUNDARY="#ffff00"  MIDDLE="#ff4dff"  OUTER="#0000ff"  # for green/forest/verdant palettes; YELLOW boundary (not green) so 50 % fuzz doesn't chew forest leaf-greens; blue outer is safe vs forest
       CHROMA="#0000ff"  CHROMA_NAME="blue"     BOUNDARY="#ffff00"  MIDDLE="#4d4dff"  OUTER="#00ffff"  # for magenta/hot-pink palettes AND ice creatures (cyan/pale-blue palettes); cyan outer overlaps ice palettes, but the OUTER zone is the recovery zone — character bleed there is intentionally clipped

       OUTER is per-profile, picked so it does not overlap each
       profile's expected creature palette. Even when bleed into the
       OUTER zone is unavoidable (e.g. for green-profile creatures
       with pyre-red accents), the OUTER zone is the "soft fail"
       recovery zone — bleed pixels are clipped during cropping, so
       a flatten that touches some character pixels there is fine.

       Default to green unless (a) the creature carries significant
       green or magenta in its palette, OR (b) the creature is
       GLOW-EMITTING — fire-mage, light-caster, lightning, sun-ember,
       or any unit whose visual signature includes a bright emissive
       flame, orb, halo, rune-light, or aura on or around the body.
       For (b), prefer BLUE chroma — blue is visually contradictory
       with warm-glow signatures, so the AI will not bleed it into
       the subject (whereas green reads as "magical aura" and ends up
       painted onto the character even when the prompt forbids it).
       Save CHROMA, CHROMA_NAME, BOUNDARY, MIDDLE, AND OUTER for the
       steps below.

   Roster mapping for the Emberwild MVP:

       CHROMA=green   (no glow signature):
         humanoid:  ash_scout, cinder_scout, ember_archer,
                    cinder_knight, warden, warden_captain
         quadruped: ash_hound, pyre_hound

       CHROMA=blue    (rule (b) — glow signature on or around body):
         humanoid:  emberbinder       (ember-orb staff, floating orb
                                       glow in every frame)
                    fireshaper        (rune-light on hands / glyphs
                                       at feet during cast)
                    pyre_knight       (heated-iron emissive seams in
                                       armor; ember-veins through
                                       plate)
                    ember_marksman    (ember-tipped arrows visible
                                       mid-pose; bowstring spark)
         colossal:  phoenix, immortal_phoenix
                                      (full-body flame plumage; the
                                       entire silhouette is emissive)

   ----- USE CANONICAL GENERATED REFERENCE (BEFORE strips) -----

   Identity drift between attempts is the biggest quality problem with
   text-only multi-pose prompts. Use the full-body creature reference
   generated in step 2b as the identity/scale source for this sprite.
   It is the same reference that unit portraits and unit icons load, so
   the whole unit asset family reads as one character. It can be either
   an alpha PNG or a flat-background image; the seeding script can
   auto-remove a border-sampled background when needed.

   Put that existing reference path in a variable. Examples:

       REFERENCE="$UNIT_REFERENCE"                         # canonical generated unit reference
       REFERENCE=".tmp/<previous-run>/<unit>/reference.png" # existing generated reference

   ----- BUILD SEEDED SAFE-ZONE TEMPLATE (deterministic, BEFORE strips) -----

   Run the template-seeding script. It builds the 2172×724 layout
   dynamically from constants — WHITE frame on all four sides of
   each cell (top + bottom 201 px, left + right 20 px), OUTER square
   (322×322 per cell, per-profile color red / blue / cyan — recovery
   zone), MIDDLE square (262×262, lighter chroma — safezone for
   weapons/extras), INNER square (202×202, pure CHROMA — character
   footprint), and BOUNDARY-colored cell dividers. Each nested zone
   is uniformly inset 30 px from the next, and all three zones are
   SQUARES (height = width). The seeder then crops/resizes the
   existing reference into the inner square and composites the same
   scaled creature on top of all 6 inner squares:

       npm run --silent assets:seed-template -- \
         --reference="$REFERENCE" \
         --type="$TYPE" \
         --chroma="$CHROMA_NAME" \
         --out-dir="$ASSET_WORK" \
         --reference-key=auto

   The command writes:

       $ASSET_WORK/template-source.png       # dynamically built base (WHITE + OUTER + MIDDLE + BOUNDARY)
       $ASSET_WORK/template-redrawn.png      # base + CHROMA-filled INNER boxes drawn per cell
       $ASSET_WORK/reference-alpha.png       # existing reference with alpha
       $ASSET_WORK/reference-safezone.png    # scaled inner-box-sized cutout (filename kept for back-compat)
       $ASSET_WORK/seeded-template.png       # final Imagegen layout reference

   Before using it, inspect the seeded template:

       view_image "$ASSET_WORK/seeded-template.png"

   Confirm that all 6 pasted creatures are the same size, sit fully
   inside their CHROMA-colored INNER squares (202×202), and that the
   surrounding MIDDLE square (262×262, lighter chroma) + OUTER square
   (322×322, per-profile color) + WHITE frame (all four sides) are
   intact in every cell. The character should visibly occupy the
   inner square and only the inner square. If the fit is too large,
   re-run `assets:seed-template` with `--fit=WxH` reduced by 10-15
   px and rebuild. If it is too small, increase `--fit` slightly but
   never let the reference exceed the MIDDLE square (262×262).

   ----- LOAD SEEDED TEMPLATE + IDENTITY PORTRAIT INTO CONTEXT -----

   BEFORE every strip image_gen call, load BOTH references into the
   conversation in this order:

       view_image "$ASSET_WORK/seeded-template.png"
       view_image "$ASSET_WORK/reference-alpha.png"

   The seeded template is the layout and scale authority. The alpha
   reference is only a high-detail identity reference. If the reference
   and seeded template disagree on size or placement, the seeded
   template wins.

   2172×724 is gpt-image-2's native 3:1 horizontal output size, so the
   AI will produce strips at this dimension naturally and the cell
   boundaries land at known x-coordinates without rescaling.

   ----- SEEDED-PRESERVE MODE (template stays in the output) -----

   The image_gen call asks the AI to preserve the seeded template's
   WHITE frame, OUTER boxes, MIDDLE boxes, INNER boxes, boundary
   marks, and per-cell creature footprint. The AI's job is to animate
   the pasted creature into the requested pose inside each INNER box,
   not to redesign the layout or invent a new character scale.

   The image_gen prompt MUST contain this preservation directive:

       PRESERVE THE SEEDED TEMPLATE EXACTLY. The first reference image
       is a 2172 × 724 seeded sprite-strip template. Per cell, it has
       (outside-in):
         - WHITE frame on all 4 sides (top + bottom 201 px each, left
           + right 20 px each)
         - 6 ${OUTER}-colored OUTER squares (322 × 322 each, inset
           20 px horiz / 201 px vert from cell edges) — the
           "recovery zone"
         - 6 ${MIDDLE}-colored MIDDLE squares (262 × 262 each, inset
           30 px on every side from OUTER) — the "safezone" where
           weapons / extras are allowed
         - 6 ${CHROMA}-colored INNER squares (202 × 202 each, inset
           30 px on every side from MIDDLE) — the character
           "fit-here" square
         - 5 thin ${BOUNDARY}-colored vertical dividers at x = 362,
           724, 1086, 1448, 1810
         - the SAME creature cutout pasted on top of each INNER square
           at the correct final scale

       All three nested zones are SQUARES (height = width).

       Your output must be EXACTLY 2172 × 724 pixels and must replicate
       the template layout pixel-for-pixel: same WHITE frame on all 4
       sides of each cell, same OUTER squares at the same positions
       and size, same MIDDLE squares, same INNER squares, same
       boundary lines, and the seeded creature in the same position
       and at the same scale.

       Treat the repeated seeded creature cutouts as strict pose-start
       mannequins. Animate them IN PLACE inside their INNER boxes. Do
       NOT shift the character, do NOT resize it, do NOT recolor the
       template regions, do NOT move any region, do NOT touch the
       WHITE frame. Pose motion may bend limbs, rotate weapon angle,
       adjust cloak flow, or tilt body posture.

       Use the second image (the alpha reference) only for
       high-detail identity: face, hood, armor, weapon design,
       palette, material rendering, and lighting. The seeded template
       is the authority for scale, position, and cell layout.

       STRICT CONTAINMENT — APPLIES TO EVERY TYPE (humanoid,
       quadruped, colossal). The five rules below are absolute:

       (1) INNER-SQUARE-SCALE. The character fits inside the INNER
           square (${CHROMA}-colored, 202 × 202) — NOT the MIDDLE
           square (262 × 262) or the OUTER square (322 × 322). The
           INNER square is the character's footprint; the MIDDLE
           square around it is overflow space for weapons / FX only.
           Do NOT scale the character up to fill the MIDDLE square.
           If the seeded cutout occupies the INNER square, the
           animated pose must also occupy the INNER square at the
           same scale.

       (2) INSIDE-MIDDLE-SQUARE-ONLY. ALL pixels of the character —
           body, weapons, cloak, hair, breath, flame, sparks, smoke,
           any FX or decoration — must stay ENTIRELY inside the
           MIDDLE square (262 × 262). Weapons MAY extend from the
           INNER square into the MIDDLE square (that's what the
           MIDDLE square is for), but MAY NOT touch the OUTER square
           and MAY NOT touch the WHITE frame. If the pose's natural
           geometry would push a weapon outside the MIDDLE square,
           ROTATE OR FOLD the weapon to fit: a raised sword should
           point up inside the square rather than extend past it;
           a long spear should be held vertical or angled inward.

       (3) WHITE FRAME IS INVIOLABLE. The WHITE frame on all four
           sides of every cell (top + bottom 201 px, left + right
           20 px) must remain pure white in the output. NO character
           pixel, NO shadow, NO bleed of any color may touch the
           WHITE frame. Any non-white pixel in the frame is a LOUD
           failure.

       (4) STRICT NO-OVERLAP. NO pixel — character, weapon, or FX —
           may cross any ${BOUNDARY}-colored vertical boundary line.
           The character in cell N never reaches into cell N-1 or
           N+1. Adjacent cells must be visually disjoint.

       (5) IDENTICAL SCALE. Every character across all 6 cells of the
           strip MUST be drawn at IDENTICAL scale. Measure the
           character's longest body dimension in cell 0 (head-to-feet
           height for humanoids, head-to-tail length for quadrupeds,
           and the longest visible span — wingtip-to-wingtip, neck-to-
           tail, or head-to-claw — for colossal). Every other character
           in the strip must match that measurement within 5%. Do NOT
           enlarge or shrink the character between cells. Cell-to-cell
           variance is reserved for POSE only, never SIZE.
           (SUPERSEDED for v2 sprites: anchor scale on the TORSO /
           body core, NOT the longest body dimension — see the v2
           "Scale anchor … TORSO-CONSTANT" block above. Matching the
           bounding box across phases inflates compact poses' torsos.)

       (6) CHROMA IS A MARKER, NOT LIGHTING. The bright ${CHROMA_NAME}
           field behind and around each creature (the INNER box,
           MIDDLE square, and BOUNDARY dividers) is a chroma-key
           marker for background removal — it is NOT lighting,
           atmosphere, magical aura, or environmental glow. Do NOT
           paint any ${CHROMA_NAME} glow, flame, halo, rune-light,
           particle, spark, breath, smoke, eye-light, weapon-edge
           emission, or aura onto the character. Do NOT tint the
           character's existing colors toward ${CHROMA_NAME}. The
           subject's magical signature (if any) uses ONLY the colors
           named in the subject block's palette — the chroma color is
           explicitly forbidden in every pixel of the character,
           weapons, FX, and effects.

       Feet anchor at the bottom edge of the INNER square (or, for
       colossal creatures, centered vertically inside the INNER
       square).

   ----- PROMPT FOR STRIP A (idle + locomotion, cells 0-5) -----

       {full subject block from $ASSET_WORK/prompt.txt — describing the character}

       {The seeded-preserve directive above already established
       dimensions, template-replication rules, identity reference,
       per-cell INNER box placement, and boundary-line containment.
       This prompt only specifies the per-cell POSE directives.}

       SIX POSES IN STRIP A (left to right, painted into the INNER
       boxes of cells 0-5):
         CELL 0 (x ∈ [0, 362)):     {ai_pose_directive for cell 0 — idle A}
         CELL 1 (x ∈ [362, 724)):   {ai_pose_directive for cell 1 — idle B}
         CELL 2 (x ∈ [724, 1086)):  {ai_pose_directive for cell 2 — stride A}
         CELL 3 (x ∈ [1086, 1448)): {ai_pose_directive for cell 3 — stride B}
         CELL 4 (x ∈ [1448, 1810)): {ai_pose_directive for cell 4 — passing pose}
         CELL 5 (x ∈ [1810, 2172]): {ai_pose_directive for cell 5 — contact pose}

       NO numbers, NO labels, NO text. The seeded template's existing
       layout — WHITE frame, OUTER boxes, MIDDLE boxes, INNER boxes,
       and BOUNDARY dividers — MUST remain in their original
       positions, colors, and sizes. Animate the seeded creature
       inside its INNER box; keep its scale, center, and footprint
       locked.

   ----- AFTER EACH STRIP A ATTEMPT IS GENERATED -----

   The image_gen call returns a path under ~/.codex/generated_images/.
   Run TWO image_gen calls with the strip-A prompt above. Save each as
   strip-A-raw-1.png and strip-A-raw-2.png.

   Then run the TWO-STAGE post-process per attempt: (1) flatten the
   BOUNDARY marks, the MIDDLE box (lighter chroma), the per-profile
   OUTER box, AND the WHITE frame back to chroma using four
   color-specific `-opaque` passes (bounded around target colors,
   unlike a global threshold); (2) chroma-key removal with EXPLICIT
   `--key-color "$CHROMA"` on the now-uniform-chroma + character
   image. The INNER box is ALREADY chroma so no inner flatten pass
   is needed.

   The WHITE flatten is the LAST pass and uses a tight 15 % fuzz —
   narrow enough that it catches the WHITE frame + its anti-aliased
   feather but NOT character highlights or ash-white palette colors
   (e.g. Emberwild's ash-white #E8E0D5 is ~57 RGB units from pure
   white, outside the 15 % fuzz radius of ~38). Without this pass,
   the WHITE frame would remain opaque after chroma-key removal and
   pick-poses would treat those pixels as character. Phase-2 violation
   detection (does the agent paint into the WHITE frame?) must
   inspect the RAW pre-flatten strip — that's why the doc above tells
   you to snapshot before the flatten passes destroy the frame.

   Why four `-opaque` passes instead of one wide chroma-key threshold:
   MIDDLE is ~109 units away from pure chroma in color space, the
   per-profile OUTER is even further (~250+ units), and WHITE is
   ~441 units away — too far to be caught by any chroma-key
   threshold that's safe for the character. The color-specific
   `-opaque` passes only flatten pixels NEAR each target color,
   leaving distant character pixels untouched. This also normalizes
   the per-attempt middle-box, outer-box, and WHITE-frame SIZE drift
   — all attempts land at uniform chroma.

   Why explicit `--key-color "$CHROMA"` instead of `--auto-key border`:
   the strip's border is now WHITE (the hard-boundary frame), not
   chroma. `--auto-key border` would sample white and key out white
   pixels — chewing any white highlights in the character. The
   explicit key-color targets only the now-uniform chroma area.

   Why surgical region paint on BOUNDARY (not `-fuzz % -opaque`):
   the fuzz-based approach has a hard structural conflict — the
   boundary color (magenta for green chroma; yellow for blue and
   magenta chromas) shares enough color space with one creature
   palette or another that the 50% fuzz needed to catch
   anti-aliased feather around the line ALSO catches legitimate
   character pixels. Two confirmed disasters:
     - blue profile + warm Emberwild palette: yellow boundary at
       50% fuzz chews gold trim (`#D9A441`, 118 units from yellow)
       and ember-orange (`#F25C29`, 169 units from yellow); the
       character interior gets painted chroma and stripped by
       chroma-key (emberbinder run, 2026-05-19).
     - green profile + pure-red creature (hypothetical but flagged
       in the original comment): magenta boundary at 50% fuzz
       chews bright red.
   Because boundaries are at FIXED, KNOWN x-coordinates (drawn by
   `seed-sprite-template.mjs` at x = 362, 724, 1086, 1448, 1810
   with a 3px stroke), the cleanest fix is to paint over those
   coordinate bands directly instead of color-matching. A 15px-wide
   band centered on each boundary (x ∈ [boundary-7, boundary+7])
   covers the 3px line + AA feather while staying ≥40px away from
   the MIDDLE square's character zone — so the paint cannot touch
   any character pixel regardless of palette.

       # For each attempt $I in 1, 2:
       cp "$GEN_A_$I" "$ASSET_WORK/strip-A-raw-$I.png"

       # Stage 1: flatten BOUNDARY (surgical) + MIDDLE + OUTER + WHITE to chroma.
       # The BOUNDARY pass paints over the 5 known boundary x-coords
       # directly — no color matching, so no palette conflicts. The
       # MIDDLE / OUTER / WHITE passes stay fuzz-based because those
       # zones cover wide areas and the per-profile colors are chosen
       # not to overlap the corresponding subject palettes.
       # OPTIONAL Phase-2 hook: before the flatten passes destroy the
       # WHITE frame, snapshot the raw strip and inspect pixels in the
       # WHITE-frame coordinates to detect bleed violations. Today
       # this is an eyeball check; pick-poses will automate it later.
       magick "$ASSET_WORK/strip-A-raw-$I.png" \
         -fill "$CHROMA" \
         -draw "rectangle 355,0 369,723" \
         -draw "rectangle 717,0 731,723" \
         -draw "rectangle 1079,0 1093,723" \
         -draw "rectangle 1441,0 1455,723" \
         -draw "rectangle 1803,0 1817,723" \
         -fuzz 30% -fill "$CHROMA" -opaque "$MIDDLE" \
         -fuzz 30% -fill "$CHROMA" -opaque "$OUTER" \
         -fuzz 15% -fill "$CHROMA" -opaque "$WHITE" \
         "$ASSET_WORK/strip-A-flat-$I.png"

       # Stage 2: chroma-key removal with EXPLICIT --key-color (the
       # border of the flattened strip is WHITE now, not chroma — so
       # --auto-key border would sample white and chew character
       # highlights). After the flatten passes the inner area is
       # uniform chroma + character; passing $CHROMA targets only that.
       #
       # Do NOT add `--edge-contract 1` here as a first-pass default,
       # even for glow-emitting blue-chroma units. It compounds with
       # `--despill` and over-eats character pixels that carry subtle
       # blue undertones the AI bleeds in from the seeded background.
       # The historical "warm-glow orbs need edge-contract" intuition
       # was wrong — verified by re-running emberbinder on blue chroma
       # with edge-contract and getting a gutted character. Reserve
       # `--edge-contract 1` for the chroma-fringe retry path only.
       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$ASSET_WORK/strip-A-flat-$I.png" \
         --out "$ASSET_WORK/strip-A-$I.png" \
         --key-color "$CHROMA" --soft-matte --transparent-threshold 12 \
         --opaque-threshold 220 --despill

   ----- VERIFY TEMPLATE STRUCTURE PRESERVED (per attempt, after post-process) -----

   The AI sometimes drifts on dimensions or re-renders boundary
   positions slightly off. Quick visual check on each raw strip:

       view_image "$ASSET_WORK/strip-A-raw-$I.png"

   Confirm three things, eyeballed against the template you loaded
   at the start:

     1. Image dimensions are 2172 × 724 (run `magick identify`
        if unsure: `magick identify -format "%wx%h" "$ASSET_WORK/strip-A-raw-$I.png"`).
        Tolerate ±20 px in either dimension.
     2. The 5 vertical boundary lines are roughly at x = 362, 724,
        1086, 1448, 1810. Tolerate ±15 px drift per line.
     3. All 6 cells contain a character (no empty cells, no merged
        pairs spanning a boundary).
     4. The WHITE frame around every cell — top + bottom 201 px
        each, left + right 20 px each — is still pure white in the
        RAW strip (`strip-X-raw-$I.png`, BEFORE post-process). Any
        character pixel, shadow, or color bleed in the frame is a
        hard violation — discard the attempt and rely on the other
        K=2 candidate. NOTE: the post-process pipeline flattens
        WHITE → chroma so pick-poses sees clean alpha. If you want
        to do this check programmatically, run it on the raw strip
        BEFORE the flatten passes. (Phase 2: pick-poses will
        snapshot the raw strip, compute this + `bleed_px` per cell,
        and write them to `pick-report.json`; today it's an eyeball
        check on the raw strip.)

   If any check fails, the attempt is salvageable IF the other
   attempt passed — pick-poses will pick the good one per cell. If
   BOTH attempts fail on the SAME cell (no character in cell N of
   either attempt, OR boundary line missing from both), regenerate
   strip A using the retry prompt below.

   The cleaned strip-A-${I}.png files are what pick-poses will read.

   IMPORTANT — between strip A and strip B, keep the SEEDED TEMPLATE
   and IDENTITY PORTRAIT as the most recent context images, NOT strip
   A. Each strip-B attempt gets its own fresh references to anchor
   identity, scale, and INNER box placement. Either rely on the
   most-recent generated_images sequence OR explicitly:

       view_image "$ASSET_WORK/seeded-template.png"
       view_image "$ASSET_WORK/reference-alpha.png"

   ----- PROMPT FOR STRIP B (combat + death, cells 6-11) -----

       {full subject block from $ASSET_WORK/prompt.txt}

       PRESERVE THE SEEDED TEMPLATE EXACTLY. The first reference image
       is a 2172 × 724 seeded sprite-strip template. Per cell, it has
       (outside-in):
         - WHITE frame on all 4 sides (top + bottom 201 px each, left
           + right 20 px each)
         - 6 ${OUTER}-colored OUTER squares (322 × 322 each, inset
           20 px horiz / 201 px vert from cell edges) — the
           "recovery zone"
         - 6 ${MIDDLE}-colored MIDDLE squares (262 × 262 each, inset
           30 px on every side from OUTER) — the "safezone" where
           weapons / extras are allowed
         - 6 ${CHROMA}-colored INNER squares (202 × 202 each, inset
           30 px on every side from MIDDLE) — the character
           "fit-here" square
         - 5 thin ${BOUNDARY}-colored vertical dividers at x = 362,
           724, 1086, 1448, 1810
         - the SAME creature cutout pasted on top of each INNER square
           at the correct final scale

       All three nested zones are SQUARES (height = width).

       Your output must be EXACTLY 2172 × 724 pixels and must replicate
       the template layout pixel-for-pixel: same WHITE frame on all 4
       sides of each cell, same OUTER squares at the same positions
       and size, same MIDDLE squares, same INNER squares, same
       boundary lines, and the seeded creature in the same position
       and at the same scale.

       Treat the repeated seeded creature cutouts as strict pose-start
       mannequins. Animate them IN PLACE inside their INNER boxes. Do
       NOT shift the character, do NOT resize it, do NOT recolor the
       template regions, do NOT move any region, do NOT touch the
       WHITE frame. Pose motion may bend limbs, rotate weapon angle,
       adjust cloak flow, or tilt body posture.

       Use the second image (the alpha reference) only for
       high-detail identity: face, hood, armor, weapon design, palette,
       material rendering, and lighting. The seeded template is the
       authority for scale, position, and cell layout. The character
       must look IDENTICAL to the alpha reference — same face,
       hood/armor, weapon, palette, scale, lighting direction — even
       though the body states (windup, hit, death) differ from strip
       A's idle / locomotion poses.

       STRICT CONTAINMENT — APPLIES TO EVERY TYPE (humanoid,
       quadruped, colossal). The five rules below are absolute:

       (1) INNER-SQUARE-SCALE. The character fits inside the INNER
           square (${CHROMA}-colored, 202 × 202) — NOT the MIDDLE
           square (262 × 262) or the OUTER square (322 × 322). The
           INNER square is the character's footprint; the MIDDLE
           square around it is overflow space for weapons / FX only.
           Do NOT scale the character up to fill the MIDDLE square.
           If the seeded cutout occupies the INNER square, the
           animated pose must also occupy the INNER square at the
           same scale.

       (2) INSIDE-MIDDLE-SQUARE-ONLY. ALL pixels of the character —
           body, weapons, cloak, hair, breath, flame, sparks, smoke,
           any FX or decoration — must stay ENTIRELY inside the
           MIDDLE square (262 × 262). Weapons MAY extend from the
           INNER square into the MIDDLE square (that's what the
           MIDDLE square is for), but MAY NOT touch the OUTER square
           and MAY NOT touch the WHITE frame. If the pose's natural
           geometry would push a weapon outside the MIDDLE square,
           ROTATE OR FOLD the weapon to fit: a raised sword should
           point up inside the square rather than extend past it;
           a long spear should be held vertical or angled inward.

       (3) WHITE FRAME IS INVIOLABLE. The WHITE frame on all four
           sides of every cell (top + bottom 201 px, left + right
           20 px) must remain pure white in the output. NO character
           pixel, NO shadow, NO bleed of any color may touch the
           WHITE frame. Any non-white pixel in the frame is a LOUD
           failure.

       (4) STRICT NO-OVERLAP. NO pixel — character, weapon, or FX —
           may cross any ${BOUNDARY}-colored vertical boundary line.
           The character in cell N never reaches into cell N-1 or
           N+1. Adjacent cells must be visually disjoint.

       (5) IDENTICAL SCALE. Every character across all 6 cells of the
           strip MUST be drawn at IDENTICAL scale. Measure the
           character's longest body dimension in cell 6 (head-to-feet
           height for humanoids, head-to-tail length for quadrupeds,
           and the longest visible span — wingtip-to-wingtip, neck-to-
           tail, or head-to-claw — for colossal). Every other character
           in the strip must match that measurement within 5%. Do NOT
           enlarge or shrink the character between cells. Cell-to-cell
           variance is reserved for POSE only, never SIZE.
           (SUPERSEDED for v2 sprites: anchor scale on the TORSO /
           body core, NOT the longest body dimension — see the v2
           "Scale anchor … TORSO-CONSTANT" block above. Matching the
           bounding box across phases inflates compact poses' torsos.)

       Feet anchor at the bottom edge of the INNER square (or, for
       colossal creatures, centered vertically inside the INNER
       square).

       SIX POSES IN STRIP B (left to right, painted into the INNER
       boxes of cells 6-11):
         CELL 6  (x ∈ [0, 362)):     {ai_pose_directive for cell 6  — attack windup}
         CELL 7  (x ∈ [362, 724)):   {ai_pose_directive for cell 7  — attack contact}
         CELL 8  (x ∈ [724, 1086)):  {ai_pose_directive for cell 8  — attack recover}
         CELL 9  (x ∈ [1086, 1448)): {ai_pose_directive for cell 9  — hit recoil}
         CELL 10 (x ∈ [1448, 1810)): {ai_pose_directive for cell 10 — death falling}
         CELL 11 (x ∈ [1810, 2172]): {ai_pose_directive for cell 11 — death lying}

       NO numbers, NO labels, NO text. The seeded template's existing
       layout — WHITE frame, OUTER boxes, MIDDLE boxes, INNER boxes,
       and BOUNDARY dividers — MUST remain in their original
       positions, colors, and sizes. Keep the seeded creature scale
       and footprint locked while changing only the pose.

   Call the built-in image_gen tool TWICE with this strip-B prompt.
   NEVER use the CLI fallback. Save attempts as strip-B-raw-1.png and
   strip-B-raw-2.png. Apply the SAME two-stage post-process and
   structure verification as strip A:

       # For each attempt $I in 1, 2:
       cp "$GEN_B_$I" "$ASSET_WORK/strip-B-raw-$I.png"

       # Same surgical BOUNDARY pass + fuzz MIDDLE/OUTER/WHITE as strip A.
       magick "$ASSET_WORK/strip-B-raw-$I.png" \
         -fill "$CHROMA" \
         -draw "rectangle 355,0 369,723" \
         -draw "rectangle 717,0 731,723" \
         -draw "rectangle 1079,0 1093,723" \
         -draw "rectangle 1441,0 1455,723" \
         -draw "rectangle 1803,0 1817,723" \
         -fuzz 30% -fill "$CHROMA" -opaque "$MIDDLE" \
         -fuzz 30% -fill "$CHROMA" -opaque "$OUTER" \
         -fuzz 15% -fill "$CHROMA" -opaque "$WHITE" \
         "$ASSET_WORK/strip-B-flat-$I.png"

       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$ASSET_WORK/strip-B-flat-$I.png" \
         --out "$ASSET_WORK/strip-B-$I.png" \
         --key-color "$CHROMA" --soft-matte --transparent-threshold 12 \
         --opaque-threshold 220 --despill

       view_image "$ASSET_WORK/strip-B-raw-$I.png"  # verify dims, boundaries, 6 characters

   At this point $ASSET_WORK contains 4 cleaned strips:
   strip-A-1.png, strip-A-2.png, strip-B-1.png, strip-B-2.png — feed
   them to the assembler in the next step.

   ----- PICK + ASSEMBLE -----

   Hand the K candidates to assets:assemble with --candidates-a/--candidates-b.
   Because the seeded-preserve workflow keeps each strip's 6 cells at
   FIXED x-coordinates (362 px wide cells, boundary lines at 362, 724,
   1086, 1448, 1810), pass --cell-mode=deterministic so pick-poses
   crops by known coordinates instead of running connected-components
   clustering. This eliminates the "blob assigned to wrong cell" failure
   mode that the old guide-only workflow had.

   The assembler then:
   - deterministically crops each input strip into 6 cells by known
     x-coords (cell N at x ∈ [N×362, (N+1)×362))
   - for each cell, scores the K=2 attempts by alpha density and
     proximity to the cell centerline (no blob-clustering needed)
   - picks the best non-rejected attempt per cell
   - writes 12 final-sized cell PNGs and the assembled sprite sheet

   DO NOT pass --strict on the first call. The picker is intentionally
   forgiving — edge-touching source poses are valid winners because the
   synthetic strip pads each cell with 20% gutter regardless. --strict
   re-enables the strip-level CLIP_CELL failure on the SYNTHETIC strip
   (which would never happen after pick-poses runs), so adding --strict
   here forces unnecessary regens.

       npm run --silent assets:assemble -- "$ID" \
         --candidates-a="$ASSET_WORK/strip-A-1.png,$ASSET_WORK/strip-A-2.png" \
         --candidates-b="$ASSET_WORK/strip-B-1.png,$ASSET_WORK/strip-B-2.png" \
         --cell-mode=deterministic \
         --cell-size="$CELL_SIZE" \
         --contact-sheet="$ASSET_WORK/contact.png" \
         --pick-report="$ASSET_WORK/pick-report.json"

   On exit 0 (the normal case): clean assembly. Look for the
   `[INFO] N cell(s) had edge-touching source poses` line — that's
   informational, NOT a failure. The synthetic strip already gutter-
   padded those cells; the output is valid. Continue to step 9.

   On exit 1 with `bands N: no pose blob detected` — THIS is the only
   failure mode that actually requires regen. It means at least one
   pose was completely missing OR two adjacent poses merged into one
   blob (centroid landed in the wrong band). Regenerate ONLY the
   affected strip using the retry prompt below.

   DO NOT regenerate strips just because the picker logged
   "touches-band-edge" or because individual source attempts had tight
   poses. The whole point of the K-attempts + contour-extract pipeline
   is to recover from those without an AI round-trip. Trust the picker;
   the synthetic strip is the source of truth from here.

   ----- PHASE 2: AI REVIEWS THE CONTACT SHEET (do this every time) -----

   After every successful assets:assemble call, REVIEW the contact sheet
   even if exit was clean. The picker scores by gutter + size + density
   only — it has no notion of pose semantics ("is this a death pose?")
   or character identity drift ("does the cell-7 wolf still look like
   the strip-A wolf?"). You catch those things; the picker doesn't.

   STEP 1: view the contact sheet

       view_image "$ASSET_WORK/contact.png"

   STEP 2: understand the layout

   The contact sheet is a grid of 12 rows × 2 columns (= K attempts).
   Each tile is the candidate pose cropped tight to its bounding box,
   rendered on a dark background at 120 px. Border colors:

       GREEN border = picker's winner for that cell (currently chosen)
       GRAY  border = alternate not chosen
       RED   border = previously rejected (only shows on re-runs)

   Row indexing — count rows from the TOP (no text labels are drawn):

       Row 0  → cell 0  → idle A (relaxed standing)
       Row 1  → cell 1  → idle B (subtle breath variation)
       Row 2  → cell 2  → stride A (left foot forward)
       Row 3  → cell 3  → stride B (right foot forward, mirror)
       Row 4  → cell 4  → passing pose (transitional, lowest body)
       Row 5  → cell 5  → contact pose (foot landing or weapon strike)
       Row 6  → cell 6  → attack windup (weapon drawn back)
       Row 7  → cell 7  → attack contact (weapon at full reach, damage frame)
       Row 8  → cell 8  → attack recover (weapon swinging back)
       Row 9  → cell 9  → hit recoil (knocked back, free hand raised)
       Row 10 → cell 10 → death falling (knees buckling)
       Row 11 → cell 11 → death lying (on the ground)

   STEP 3: review each row's green winner against alternates

   For each of the 12 rows, look at the GREEN-bordered tile and ask:

     (a) DOES THE POSE MATCH? Compare what's drawn to the "expected pose"
         in the row table above. If the winner shows the WRONG pose
         (e.g. row 7 should be "weapon at full reach" but the winner
         shows a standing idle), the AI mis-drew that cell.
     (b) DOES IDENTITY HOLD? Compare to the surrounding rows. Strip B's
         character (rows 6-11) must look identical to strip A's
         (rows 0-5) — same face, hood, armor, weapon, palette, scale.
         If the cell-9 character has a different cloak or weapon, the
         AI drifted on that attempt.
     (c) IS IT CLEAN? Look for garbled limbs, missing weapons, extra
         heads, color glitches, partial transparency artifacts.

   If a GRAY alternate looks better than the GREEN winner on any axis,
   write a rejection. Format:

       cat > "$ASSET_WORK/rejections.json" <<'EOF'
       {
         "rejections": [
           "7-0",
           "9-0",
           "11"
         ]
       }
       EOF

   Rejection syntax:
       "N-K" → reject attempt K (column K) for cell N (row N) →
               picker tries the next-best attempt for that cell
       "N"   → reject ALL attempts for cell N → picker falls back
               to its first eligible (often the same one); use only
               when both attempts are bad enough that you'd rather
               regenerate strip {A,B} entirely

   STEP 4: re-assemble with rejections

       npm run --silent assets:assemble -- "$ID" \
         --candidates-a="$ASSET_WORK/strip-A-1.png,$ASSET_WORK/strip-A-2.png" \
         --candidates-b="$ASSET_WORK/strip-B-1.png,$ASSET_WORK/strip-B-2.png" \
         --cell-mode=deterministic \
         --cell-size="$CELL_SIZE" \
         --contact-sheet="$ASSET_WORK/contact.png" \
         --pick-report="$ASSET_WORK/pick-report.json" \
         --ai-rejections="$ASSET_WORK/rejections.json"

   STEP 5: re-view the contact sheet. Repeat steps 2-4 until you're
   satisfied or the alternates aren't better than the winners.

   IMPORTANT: rejecting "N-K" tells pick-poses to skip attempt K for
   cell N, but if the OTHER attempt has no detected blob OR is also
   poor, the picker falls back to whichever it has — which may include
   the rejected one. If after one re-run the same bad pick comes back,
   regenerate the affected strip rather than rejecting again.

   COST: 1 extra vision call per unit on the first review pass; usually
   resolves in one round. Skip steps 3-5 if every green winner looks
   correct on first inspection.

   ----- RETRY PROMPT (only when pick-poses reports a missing/merged pose) -----

   Use this prompt ONLY for the genuine "no pose blob detected" failure
   above — not for edge-touching warnings. The tightening makes the
   missing/merged pose more likely to appear as its own blob in the next
   attempt. Loop up to 3 times.

       Your previous strip-$WHICH attempt was unusable for cells
       $MISSING_CELLS_IN_THIS_STRIP — either the pose was skipped
       entirely, or two adjacent poses merged into one shape with no
       gap between them.

       This time:
       - REGENERATE AT EXACTLY 2172 × 724 pixels (3:1 horizontal). State
         this dimension explicitly to the model.
       - Reload "$ASSET_WORK/seeded-template.png" and
         "$ASSET_WORK/reference-alpha.png" before the retry.
       - Keep EVERY character inside the same seeded INNER box;
         do not resize, recenter, or widen the pasted character.
       - For the missing cells specifically, pull the body in: shorten
         the lunge, fold the wing tighter, tuck the cape closer, pull
         the dropped weapon to the body. Same intent, tighter footprint.
       - Leave the OUTER box and WHITE frame untouched;
         no weapon, cloak, wing, tail, spark, shadow, or smear may
         enter them.

       {then repeat the seeded-preserve directive and SIX POSES blocks for
        the failing strip ONLY; the other strip stays as-is.}

   After 3 strict-mode failures on the same unit, stop retrying and log:
   "STUCK: $ID — 3 strict-mode failures, leaving the last assembled sheet
   in place for manual review". Move on to the next asset.

   The assembler outputs (on a successful run):
     - resources/packs/<pack>/<sprite.path>       RGBA sheet at resolved
                                                  sheet dim (e.g. 576x480
                                                  for 96x96 cells, 768x480
                                                  for 128x96 cells, etc.)
                                                  with 12 cells painted in
                                                  rows 0-1
     - resources/packs/<pack>/<animset.path>      <unit>.anim.json with all
                                                  5 sequences (idle, move,
                                                  attack, hit, death) and
                                                  event refs substituted to
                                                  the unit slug

   Skip step 9 (separate validate) — assemble runs validation on both files
   unless --no-validate is passed.

   After successful assembly, mark BOTH the sprite and the animset as done.
   Run the two calls SEQUENTIALLY — never in parallel. The assets:done
   ledger is a single shared JSON file; concurrent writes race and one
   entry will silently overwrite the other (a known incident from an
   earlier run dropped a sprite-done entry because the animset write
   landed second).

       # CORRECT: sequential bash invocation
       npm run --silent assets:done -- "$ID"
       ANIMSET_ID="${ID%:sprite}:animset"
       npm run --silent assets:done -- "$ANIMSET_ID"

       # WRONG: do NOT use & to background or & wait
       # npm run assets:done -- "$ID" &
       # npm run assets:done -- "$ANIMSET_ID" &
       # wait

   Notes:
   - Character consistency across 6 separate AI calls is imperfect with text-only
     prompts. Cells will drift slightly in style and detail. For an automated
     first-pass this is acceptable — the sheet shows a recognizable character in
     5 sequences. A later pass with IP-Adapter or a unit-specific LoRA can replace
     specific cells without touching the rest.
   - The "stride/CONTACT" cell (index 2) is shared between move and attack sequences,
     so its AI pose directive should be the most striking action pose — body fully
     extended into a stride OR a weapon strike at full reach, whichever reads more
     clearly for the unit. The damage event in attack lands on this cell.
   - Requires ImageMagick v7 (`magick`). If not installed: `brew install imagemagick`.

9. Validate:

       if npm run --silent assets:validate -- "$ID"; then
         npm run --silent assets:done -- "$ID"
         echo "OK: $ID"
       else
         echo "FAIL: $ID (file left in place at $TARGET for manual review)"
       fi

10. Loop back to step 1.

## Stop conditions

- `assets:next --kind=image --id-only` returns empty / stderr says "No assets match"
  → that bucket is drained. Continue with `--kind=sprite`, then `--kind=tile`, then
  `--kind=atlas`. When all four buckets are empty, the run is complete.
- 5 consecutive validation FAILs → halt and report. Something is structurally wrong
  (wrong sips invocation, missing ImageMagick, etc.); ask the user.

## Constraints

- Read-only on `scripts/`, `package.json`, `content-schema/schemas/`,
  `docs/planning/mvp-asset-deliverables.json`. Don't edit these files.
- The progress ledger at `docs/planning/mvp-asset-progress.json` is updated only via
  `npm run assets:done`. Don't hand-edit.
- All file writes are confined to `resources/packs/<pack>/`.
- If `npm run` exits non-zero unexpectedly, capture stderr and continue with the
  next asset; do not retry indefinitely.

## Reporting

After every 10 assets generated, print a one-line summary:

    npm run --silent assets:status | head -1

At the end (loop exit or stop condition), print:

- total processed
- count OK
- count FAIL
- elapsed time
- list of failed asset ids

Then exit.

START the loop now.
````

---

## How to run

1. Paste the block above into a Codex session. Codex will use the `image_gen` skill
   automatically because the task is "generate raster game assets."
2. The loop will draw on the assets workflow you already have (`assets:next`,
   `assets:prompt`, `assets:validate`, `assets:done`). Progress is persisted in
   [`mvp-asset-progress.json`](mvp-asset-progress.json), so you can stop and resume.
3. Pre-flight checks: `magick -version` should work (ImageMagick v7), `sips -h`
   should work (built-in on macOS), `jq --version` should work (`brew install jq`
   if not). The `remove_chroma_key.py` helper ships with the imagegen skill and uses
   Pillow (`uv pip install pillow`).
4. Optional dry run: ask Codex to do just the first 3 assets and then stop, so you
   can spot-check the output before letting it run unattended.

## QC loop (post-Codex review, 2026-05-25)

After each sprite generation, the driver runs a heuristic **quality-control
loop** per group strip BEFORE final assembly. Goal: catch direction
mismatches, frozen walk cycles, non-monotonic attack progressions, and
runaway pose-size variance — and auto-fix what's fixable.

**Per-group flow** (driver invokes for each of the 4 group strips):

```
attempt = 1
while attempt ≤ --qc-max-retries (default 3):
  diag = node scripts/assets.mjs eval-animation <strip> --group=<name> --json
  if diag.flags.length == 0: ACCEPT
  for action in autoDecide(diag):
    case action.type:
      "flip":     node scripts/assets.mjs flip-cell <strip> --cell=<i> --out=<new>
      "override": node scripts/assets.mjs override-cell <id> --cell=<i> --target-fill=... --padding-px=... --direction=...
      "regen":    STUB (Phase 4) — log + exit; operator reruns the unit
  attempt += 1
```

If all 4 groups are accepted AND any was modified (a flip happened), the
driver re-runs `assets:assemble --groups=<accepted-paths>` so the final
sheet reflects the QC corrections.

**Heuristics** (`scripts/lib/animation-eval.mjs`):
- Direction — topmost opaque pixel x-position → left/right/ambiguous.
- Walk-cycle alternation (locomotion) — frame-difference in bottom 30 %.
- Attack progression (combat) — reach must peak on the contact frame.
- Anatomy variance — bbox aspect + silhouette area spread.

**Per-cell manifest overrides** (written by `assets:override-cell`):
- `_painted_cells_overrides.<index>.target_fill` (0 < x ≤ 1).
- `_painted_cells_overrides.<index>.cell_padding_px` (integer ≥ 0).
- `_painted_cells_overrides.<index>.direction` ("left" | "right").
- `_painted_cells_overrides.<index>.airborne` (bool) — vertical anchor:
  grounded (default, incl. all movement) vs a modest lift for fully-aloft
  frames. Also a per-asset `_airborne: true` default for always-flying
  creatures (death still grounded).

The assembler reads these and merges per cell over the shared
painted_cells template defaults.

**Debug bundles**: every QC attempt writes to
`.tmp/debug/qc-loop/<asset>-<group>-<ts>/`:
- `attempt-N-diag.json` — eval-animation output per attempt.
- `attempt-N-strip.png` — the strip seen at that attempt.
- `qc-loop-log.json` — final decision log.

**Driver flags**:
- `--skip-qc` — disable the loop entirely (legacy behavior).
- `--qc-max-retries=<N>` — change the per-group retry cap (default 3).

**Manual invocation**:
```bash
node scripts/assets.mjs qc-group unit:<slug>:sprite \
  --group=idle --strip=.tmp/<date>/<unit>/sprite/group-1-idle.png \
  --cells=3 --max-retries=3
```

A `regen` recommendation from the per-group QC is now handled by the
**sheet-QC auto-regen path** (see § "Sheet QC" below): the driver
spawns a fresh `codex exec` session scoped to `--only-group=<phase>`
to re-render the offending strip, then re-evaluates. With
`--no-auto-regen` the per-group QC's `regen` recommendation still
exits the loop and surfaces as a STUCK log line for manual re-run.

## Sheet QC (post-assembly auto-converging review, 2026-05-26)

The per-group QC above runs heuristics on each 3-pose strip — it sees
one phase at a time, in isolation. Sheet-level defects (one cell
dominating its row, weak combat-contact frame, abrupt death sequence
break, wrong-anatomy pose) need a model that can SEE the assembled
sheet. The driver's Phase 4b runs an auto-converging loop on top of
the sheet, with THREE evaluation layers feeding it.

### Evaluation layers

1. **Deterministic heuristic**
   ([scripts/lib/sheet-vision.mjs](../../scripts/lib/sheet-vision.mjs)).
   The size signal is **PERCEIVED SIZE = torso MASS**: opaque pixel
   count AFTER eroding thin extensions (`bodyMass()` in
   [scripts/lib/magick-bbox.mjs](../../scripts/lib/magick-bbox.mjs)),
   as an equivalent diameter. Wings, tails, fur and outstretched limbs
   erode away, so it tracks the creature's core regardless of pose —
   the SAME metric the assembler anchors on (`perceivedBodyMeasure` in
   [scripts/assets.mjs](../../scripts/assets.mjs)), so the QC never
   fights the scaler. `bbox` / `bodyBbox` / `area` are still measured
   and reported to the LLM but are NOT the primary size signal.

   Per group: median perceived size. Flags:
   - `small-body-h` / `large-body-h`: perceived size outside phase-aware
     bounds × group median. Pose-invariant ⇒ TIGHT bounds every phase
     (idle 0.90/1.12, locomotion 0.85/1.18, combat 0.84/1.20, death
     0.82/1.20). Rescale factor = `group_median_perceived / cell_perceived`.
   - `small-area` / `large-area`: FALLBACK only — fires when torso mass
     can't be measured (too-thin pose erodes to nothing); a flat/lying
     pose legitimately has low area and is NOT flagged.
   - `overflow-w` / `overflow-h`: bbox past `0.92 × cell_dim` (hard
     constraint; forced shrink, bypasses damping).

   **Known limit:** torso mass equalizes the common case but cannot
   tell a "puffed"/splayed body (big bbox, normal mass → reads large)
   from a spread-wing crouch (big bbox, normal mass → fine). That
   perceptual call is the vision LLM's job.

2. **Sheet vision LLM** (`buildSheetEvalPrompt` + codex call) — the
   AUTHORITATIVE size judge. Receives the sheet image + measurements +
   per-group medians + flags + per-phase rules. The prompt tells the
   model to judge size by EYE — compare the BODY/torso across frames,
   IGNORE wing/tail/fur/limb spread; the deterministic `body-size`
   number is a HINT, not authoritative (a puffed body reads larger at
   equal mass). It also sets per-frame VERTICAL anchoring via `airborne`
   on an `override` action: GROUNDED by default — including ALL
   locomotion/movement (creatures move on their legs, even a bird),
   idle, and lying. `airborne: true` for frames off the ground with NO
   foot planted flat: sustained flight / leap apex / dive; a WINGED
   creature mid-strike with wings in an active beat (combat contact); or
   feet OBSCURED by an effect (flame/dust/motes) with no visible ground
   line — do NOT assume a hidden planted foot. The flow has no landing
   phase, so a winged strike is never downgraded to a "landing". Returns
   `rescale` / `flip` / `override` / `regen`.

3. **Animation-flow LLM pass** (`buildAnimationFlowPrompt`, opt-in via
   `--check-animation-flow` — default ON in the driver). Extracts
   per-phase 3-cell strips from the assembled sheet and sends each
   strip through codex with phase-specific rules: combat-CONTACT
   must be the most prominent of windup → contact → recover;
   locomotion-PASSING must match stride proportions; death-PROGRESSIVE
   collapse (each frame "more dead" than previous); idle peers must
   be tightly similar. Returns the same action shapes, focused on
   sequence flow.

### Action shapes

- `rescale`: `{ cell, relative_size, reason }` — multiplier on the
  cell's current effective `target_fill`. Applied via
  `assets:override-cell --multiply-target-fill=<factor>`. Damped by
  0.6× toward 1.0 to prevent overshoot; overflow shrinks bypass
  damping. Clamped to (0, 1.5].
- `flip`: `{ cell, reason }` — global cell index (0-11); driver maps
  to (group, in-group-cell) and invokes `assets:flip-cell`.
- `override`: `{ cell, target_fill?, padding_px?, direction?, airborne?, reason }`
  — direct manifest edit when `rescale` doesn't suffice. `airborne`
  (bool) sets per-frame vertical anchoring: grounded (feet on the
  baseline) by default — including all locomotion/movement, idle, and
  lying — and a modest lift above the baseline when `true` (frames off
  the ground with no foot planted flat: sustained flight, leap apex,
  dive, a winged creature's combat strike with active wings, or feet
  obscured by an effect with no visible ground line).
- `regen`: `{ cell, reason }` — the pose itself is wrong (anatomy,
  identity drift, mismatched animation). With `--auto-regen` (default
  ON) the driver spawns a fresh `codex exec` scoped to
  `--only-group=<phase>` per affected phase; capped at
  `--auto-regen-max-per-phase` attempts (default 2). Without
  auto-regen, surfaced as STUCK logs + aggregated in
  `sheet-qc/summary.json#regenStuckCells`.

### Convergence loop

```
round = 1
while round ≤ --sheet-qc-max-rounds (default 5):
  result = eval-sheet (heuristic ∪ vision ∪ animation-flow)
  if result.actions empty:  ACCEPT, exit
  oscillation guard:  cells whose rescale direction FLIPPED across
                      rounds REVERT to the assembler-normalized size
                      (clear the override) + lock — NOT a regen
                      (2026-05-31). The deterministic torso-mass
                      normalize already equalizes to ~7%, so an
                      oscillating cell is a QC artifact, not a defect;
                      promoting to regen just burned codex credits.
  apply rescale / flip / override
  if regen actions remain AND --auto-regen:
    for each phase with regen:  spawn codex --only-group=<phase>
  re-assemble [--responsive-cell]
  round += 1
```

### Driver flags
- `--skip-sheet-qc` — disable the whole sheet-QC layer.
- `--sheet-qc-max-rounds=<N>` — convergence cap (default 5).
- `--sheet-qc-fallback=heuristic|none|always` — how heuristic +
  vision actions are unioned (default `always`).
- `--responsive-cell` / `--no-responsive-cell` — grow OR shrink the
  cell dim to fit enlarged or reduced poses (default ON). The grow is
  **bidirectional** (v3): lowering a per-cell `target_fill` shrinks
  the cell on the next assemble; the floor is the role-default cell
  dim. **Non-square cells are valid** (v3 — square-promotion patch
  reverted): the hi-Q ↔ runtime uniform-downscale invariant only
  requires `ratio_w == ratio_h` and both integer (e.g. runtime 128×96
  + hi-Q 256×192 → 2× / 2× = valid). Wide poses (combat-strike,
  lying-death) extend horizontally without forcing the cell taller.
  **Scale anchors on a content-derived FILL target** (v5, 2026-06-01;
  superseded the v3 role-default anchor). The render scale (`fillScale-
  AnchorMin`) sizes the creature so its LARGEST pose's full silhouette
  fills `FILL_TARGET≈0.88` of the AUTHORED cell, measured along that
  pose's max-axis (a WIDE creature fills cell WIDTH, a TALL one HEIGHT).
  WHY it replaced the v3 role-default anchor: anchoring on the generic
  role-default cell left every creature at ~50 % of its own (larger)
  per-asset cell — wasted padding, units read small (phoenix idle 47 %).
  WHY it doesn't escalate (the v3 fear): the target is derived from
  FIXED inputs — the content's max (full ÷ torso) ratio + the manifest
  cell — so it's a fixed scale; the largest pose lands <100 % ⇒ the
  responsive grow never fires ("no expansion needed" every pass) ⇒ no
  feedback loop. (Naively anchoring on the *current* cell DOES escalate:
  body fills cell → wings overflow → cell grows → sync persists → grows
  more.) The manifest `_dim` / `_cell_dim` and animset `frameSize`
  update in lockstep; tests read live dims via `readSpriteDims(assetId)`
  and assert RELATIVE size effects (not absolute px, which the fill
  scale shifts).
- `--body-anchor` / `--no-body-anchor` — auto-ON when
  `--responsive-cell` is set (v4). Per-cell composite anchors on the
  **body-bbox center** (post-erosion) instead of bbox center. Without
  it, bbox-width variance between frames (e.g. idle 0=66 wide vs idle
  1=70 wide) shifts the character horizontally by half the delta —
  a 1-8 px wobble during animation playback. With it, the character
  body stays at a fixed cell-x across frames; only extended limbs /
  weapons move. Implementation: split per-cell magick chain into
  prescale → measure body → composite-at-offset (two spawns per
  cell, small CPU cost, big visual win). Use `--no-body-anchor` for
  the legacy single-chain magick path.
- `--check-animation-flow` / `--no-check-animation-flow` — per-phase
  3-cell strip review pass (default ON).
- `--auto-regen` / `--no-auto-regen` — auto-spawn codex on `regen`
  actions (default ON).
- `--auto-regen-max-per-phase=<N>` — cap per-phase regen attempts
  (default 2).

**Debug bundles** per round at
`.tmp/<date>/<unit>/sprite/debug/sheet-qc/round-<N>/` (written by the
driver):

- `sheet-before.png` / `sheet-after.png` — sprite snapshots bracketing
  the round (after = after re-assemble succeeded).
- `overrides-before.json` / `overrides-after.json` — manifest
  `_painted_cells_overrides` snapshots; diff to see what changed.
- `actions.json` — the vision model's action list.
- `action-results.json` — per-action `override-cell` / `flip-cell`
  spawn outcomes (status + stdout/stderr tails). First place to look
  when an action didn't produce the expected change.
- `eval-sheet-cli-result.json` + `eval-sheet-result.json` — eval-sheet
  subprocess result + parsed JSON.
- `assemble-result.json` (+ full `assemble-stdout.txt` /
  `assemble-stderr.txt` on failure) — re-assemble outcome.
- `round-log.json` — terse round-level summary
  (`accepted` / `applied` / `assemble-failed` / `eval-sheet-crash`).

A top-level `sheet-qc/summary.json` aggregates every round; a
`qc-summary.json` ties together per-group QC + sheet QC into ONE
entry-point file. The legacy `sheet-eval-round-<N>/` bundle (prompt +
raw codex response) is still emitted alongside.

**Codex vision capability**: probed once via `codex exec --help` and
cached at `.tmp/.codex-vision-cap`. If `--image`/`--attach` is supported
the image is passed as a file; otherwise the PNG is embedded as a
base64 data URL in the prompt.

## What this does NOT do (yet)

- **Per-frame sprite-sheet generation.** Creature sprites get an idle-pose placeholder
  in cell 0; the rest of the sheet is transparent. To produce real 20-frame sheets you
  need IP-Adapter / ControlNet / per-pose generation (covered in the earlier
  `style_guide.animation_template` notes). That's a separate pipeline; this prompt is
  for the first pass.
- **Audio.** OGG/MP3 generation is out of scope — different tool entirely (Suno, Udio,
  ElevenLabs SFX). Run a separate prompt for those.
- **JSON config files** (animsets, sound-banks). Those are hand-authored or generated
  by a different script once the binary assets are in place.
