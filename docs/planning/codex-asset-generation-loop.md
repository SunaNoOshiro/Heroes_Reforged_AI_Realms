# Codex prompt — autonomous asset generation loop

Paste the block below into Codex (or any agentic coding tool that has access to the
built-in `image_gen` skill at `~/.codex/skills/.system/imagegen/SKILL.md`).

It drives the **assets:** workflow end-to-end: ask the manifest for the next pending
image asset, build a full text prompt, generate via `image_gen`, post-process (chroma-key
removal + resize to spec), validate against the role's dimensions / alpha / file size,
mark done, loop. Audio and JSON entries are skipped.

---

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
   requires alpha, pick a chroma-key color that doesn't overlap the subject's
   palette (default `#00ff00` green; use `#ff00ff` magenta if the subject is
   significantly green-toned; use `#0000ff` blue if the subject carries
   magenta — see "select chroma-key" in step 8 for the full rule). APPEND
   this suffix (per the imagegen skill's transparent-image workflow):

       Render on a perfectly flat solid ${CHROMA} chroma-key background for background
       removal. The background must be one uniform color with no shadows, gradients,
       texture, reflections, floor plane, or lighting variation. Keep the subject
       fully separated with crisp edges and generous padding. Do not use ${CHROMA}
       anywhere in the subject. No cast shadow, no contact shadow, no reflection,
       no watermark, and no text.

   If the role forbids alpha (hex-tile, town-panorama, screen-backdrop): no chroma-key
   suffix. Generate opaque on the natural environment background.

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
       call once with `--edge-contract 1`.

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

   Strip B MUST be generated with strip A as a visual reference (via the
   built-in view_image tool — load strip A into conversation context FIRST,
   then ask image_gen to keep the same character) so the character identity
   is identical across both strips: same face, body, armor, weapon, palette,
   scale, lighting direction.

   IMPORTANT — K=2 ATTEMPTS PER STRIP: each strip is generated TWICE (two
   image_gen calls with the same prompt). The contour-aware picker
   (scripts/pick-poses.mjs) then extracts every pose from every attempt
   and recombines the best per pose-slot. Net cost: 4 image_gen calls
   total (2 per strip) vs. 2 calls + retries on failure. Usually cheaper
   than a single retry, and far more resilient — a single bad pose in
   one attempt no longer forces a whole-strip regen.

   The assets:prompt output already enumerates all 12 cells with their pose
   directives and a "strip" field that says which strip each cell belongs to.
   For each strip, build the AI prompt as a multi-pose request with EXPLICIT
   containment rules so the slicer doesn't clip limbs or weapons.

   ----- SELECT BODY-TYPE + CHROMA-KEY + LAYOUT TEMPLATE -----

   Pick TWO axes for this creature:

   (a) TYPE — body silhouette. Drives the safe-zone shape in the
       template. Inspect the asset's _subject.archetype and physique:

       quadruped   — hounds, wolves, big cats, bears (wide low on 4 legs)
                     SAFE ZONE 280×224, anchored low — SMALLEST creatures
       humanoid    — scouts, archers, mages, casters (tall standing)
                     SAFE ZONE 224×452, anchored low — medium-sized
       heavy       — knights, wardens, captains, ogres (full plate, large)
                     SAFE ZONE 280×536, anchored low — large
       winged      — phoenix, dragons, wyverns (wide tall, flying/hovering)
                     SAFE ZONE 304×504, centered — BIGGEST creatures

       Safe-zone sizes encode the visual size hierarchy. pick-poses
       normalizes per-creature so cross-creature size feel actually
       comes from each creature's _cell_dim in the manifest; the
       template just gives the AI an appropriately-sized drawing area.

       Save:  TYPE="humanoid"   # or quadruped / heavy / winged

   (b) CHROMA — chroma-key color. Must NOT overlap the creature's
       palette, or removal eats part of the character. Each chroma
       has a paired BOUNDARY mark color used on the template's cell
       boundary lines — that color must ALSO be safe (not in the
       creature's palette), because the post-process step flattens
       boundary pixels back to chroma. SAFEZONE is the lighter
       shade that the template's semi-transparent safe-zone
       rectangles render as (≈ 30% white + 70% chroma) — the AI's
       reproduction drifts in safe-zone SIZE between attempts, so
       we flatten this shade to chroma in post-process to normalize:

       CHROMA="#00ff00"  CHROMA_NAME="green"    BOUNDARY="#ff00ff"  SAFEZONE="#4dff4d"  # default — for orange/red/brown/charcoal/gold/ash palettes (Emberwild)
       CHROMA="#ff00ff"  CHROMA_NAME="magenta"  BOUNDARY="#00ff00"  SAFEZONE="#ff4dff"  # for green/forest/verdant palettes
       CHROMA="#0000ff"  CHROMA_NAME="blue"     BOUNDARY="#ffff00"  SAFEZONE="#4d4dff"  # for magenta/hot-pink palettes, or as a safe fallback

       Default to green unless the creature carries significant green
       or magenta. Save CHROMA, CHROMA_NAME, BOUNDARY, AND SAFEZONE
       for the steps below.

   Roster mapping for the Emberwild MVP (all use CHROMA=green):

       humanoid:  ash_scout, cinder_scout, ember_archer, ember_marksman,
                  emberbinder, fireshaper
       quadruped: ash_hound, pyre_hound
       heavy:     cinder_knight, pyre_knight, warden, warden_captain
       winged:    phoenix, immortal_phoenix

   ----- GENERATE IDENTITY PORTRAIT (once per asset, BEFORE strips) -----

   Identity drift between attempts is the biggest quality problem with
   text-only multi-pose prompts. To lock the character's face/armor/
   weapon/palette before any strip generation, do ONE image_gen call
   that produces a clean, head-to-toe, neutral-pose portrait of the
   creature on a flat chroma background. Every strip call that follows
   will use this portrait as the IDENTITY REFERENCE (via the most
   recently generated_images output OR an explicit view_image), so
   each pose looks like the same character.

   Prompt for the identity portrait:

       {full subject block from $ASSET_WORK/prompt.txt — describing the character}

       Single full-body portrait of this character standing in a
       neutral, relaxed idle pose — facing 3/4 toward the viewer's
       right, weight on both feet, weapon held at the ready but not
       drawn, eyes forward, expression calm and focused.

       Output image: 1024 × 1024 pixels, character centered, feet
       near the bottom edge with a small visible footing zone,
       crown of the head ~120 px below the top edge. The character
       occupies roughly the central 60% of the canvas width.

       Render on a perfectly flat solid ${CHROMA} chroma-key
       background for background removal. The background must be
       one uniform color with no shadows, gradients, texture,
       reflections, floor plane, or lighting variation. Keep the
       subject fully separated with crisp edges and generous padding.
       Do not use ${CHROMA} anywhere in the subject. No cast shadow,
       no contact shadow, no reflection, no watermark, and no text.

   Run the call, save the result, and chroma-key remove it. This
   portrait is REFERENCE-ONLY — it never gets written to the sprite
   sheet. Its sole purpose is to anchor the AI's mental model of the
   character before the multi-pose strip calls:

       cp "$GEN_PORTRAIT" "$ASSET_WORK/identity-portrait-raw.png"
       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$ASSET_WORK/identity-portrait-raw.png" \
         --out "$ASSET_WORK/identity-portrait.png" \
         --auto-key border --soft-matte --transparent-threshold 12 \
         --opaque-threshold 220 --despill

   ----- LOAD TEMPLATE + IDENTITY PORTRAIT INTO CONTEXT -----

   BEFORE the first strip image_gen call, load BOTH references into
   the conversation in this order — template first (so AI registers
   the layout), portrait second (so it's the most recent image and
   most strongly weighted as the identity anchor):

       view_image docs/planning/asset-generation-templates/creature-strip-template-${TYPE}-${CHROMA_NAME}.png
       view_image "$ASSET_WORK/identity-portrait.png"

   The template is a 2172×724 reference image showing:
     - Background filled with the chosen chroma-key color
     - 6 cell columns separated by contrasting vertical boundary lines
       in the BOUNDARY color (at x = 362, 724, 1086, 1448, 1810)
     - A per-cell "safe zone" — semi-transparent white rectangle whose
       dimensions and position match the chosen TYPE (table above).
       The character's painted body must stay inside this rectangle;
       weapons/cloak/hair may brush but not cross it. Ground anchoring
       emerges from the rectangle's bottom edge for humanoid /
       quadruped / heavy; winged stays centered for flying poses.
     - A per-cell stick-figure SILHOUETTE HINT inside each safe zone,
       drawn in the same BOUNDARY color. It's a body-plan / anchor /
       facing cue (humanoid stickman, quadruped oval+4legs, etc.) —
       the AI paints its character ON TOP of this hint, NOT around it.
       The hint is in BOUNDARY color on purpose so the post-process
       boundary-flatten pass erases any pixels the character doesn't
       fully cover.

   2172×724 is gpt-image-2's NATIVE 3:1 horizontal output size — the
   AI will produce strips at this dimension naturally, and cell
   boundaries land at the template's x-coordinates without rescaling.

   ----- LITERAL-PRESERVE MODE (template stays in the output) -----

   The image_gen call asks the AI to PRESERVE the template's chroma
   background AND boundary marks intact, painting ONLY the character
   into each safe zone. Why: this makes cell positions deterministic
   in the output (boundary lines always at the template's x-coords),
   so the downstream pick-poses script can crop by known coordinates
   instead of running connected-components clustering. Boundary marks
   are stripped back to chroma in post-processing (see below) before
   chroma-key removal.

   The image_gen prompt MUST contain this preservation directive:

       PRESERVE THE TEMPLATE EXACTLY. The first image in this
       conversation is a 2172 × 724 layout template with a flat
       ${CHROMA} chroma-key background, 5 thin ${BOUNDARY}-colored
       vertical boundary lines (at x = 362, 724, 1086, 1448, 1810),
       and 6 semi-transparent white "safe-zone" rectangles. Your
       output must be EXACTLY 2172 × 724 pixels and must REPLICATE
       this template pixel-for-pixel — same chroma background, same
       boundary line positions and color, same safe-zone rectangles
       in the same locations. The ONLY additions are the 6
       characters, one painted into each safe zone.

       Inside each safe zone you'll also see a stick-figure
       silhouette in the ${BOUNDARY} color (humanoid stickman,
       quadruped oval+4legs, heavy stickman, or winged stickman+
       wings — depending on TYPE). This silhouette is a POSE
       HINT, not part of the layout: paint your character ON TOP
       of it so the character's pixels fully cover the silhouette.
       Do not preserve it, do not redraw it elsewhere — it tells
       you body-plan, anchor, and facing for this creature.

       Use the second image (the character portrait) as the strict
       IDENTITY reference. Every one of the 6 characters in the strip
       MUST be the same character as the portrait — identical face,
       hood, armor, weapon, scale, palette, lighting direction. Only
       the body pose changes between cells.

       Place each character ENTIRELY INSIDE its safe-zone rectangle.
       The painted body must NOT cross any ${BOUNDARY} boundary line.
       Feet anchor at the bottom edge of the safe-zone rectangle
       (or, for winged creatures, centered vertically inside the
       rectangle). Weapons / cloaks / hair MAY brush the safe-zone
       edge but must NOT cross the ${BOUNDARY} boundary lines into
       a neighboring cell.

   ----- PROMPT FOR STRIP A (idle + locomotion, cells 0-5) -----

       {full subject block from $ASSET_WORK/prompt.txt — describing the character}

       {The literal-preserve directive above already established
       dimensions, template-replication rules, identity reference,
       per-cell safe-zone placement, and boundary-line containment.
       This prompt only specifies the per-cell POSE directives.}

       SIX POSES IN STRIP A (left to right, painted into safe zones in cells 0-5):
         CELL 0 (safe zone at x≈[0, 362)):     {ai_pose_directive for cell 0 — idle A}
         CELL 1 (safe zone at x≈[362, 724)):   {ai_pose_directive for cell 1 — idle B}
         CELL 2 (safe zone at x≈[724, 1086)):  {ai_pose_directive for cell 2 — stride A}
         CELL 3 (safe zone at x≈[1086, 1448)): {ai_pose_directive for cell 3 — stride B}
         CELL 4 (safe zone at x≈[1448, 1810)): {ai_pose_directive for cell 4 — passing pose}
         CELL 5 (safe zone at x≈[1810, 2172]): {ai_pose_directive for cell 5 — contact pose}

       NO numbers, NO labels, NO text. The template's existing boundary
       lines and safe-zone rectangles MUST remain in their original
       positions — do not redraw them, do not omit them, do not move
       them. Only add the characters into the safe zones.

   ----- AFTER EACH STRIP A ATTEMPT IS GENERATED -----

   The image_gen call returns a path under ~/.codex/generated_images/.
   Run TWO image_gen calls with the strip-A prompt above. Save each as
   strip-A-raw-1.png and strip-A-raw-2.png.

   Then run the TWO-STAGE post-process per attempt: (1) flatten BOTH
   the boundary marks AND the safe-zone lighter shade back to chroma
   using color-specific `-opaque` (which is bounded around target
   colors, unlike global threshold), (2) chroma-key removal at
   normal tolerance on the now-uniform chroma background.

   Why two `-opaque` passes instead of one wide chroma-key threshold:
   the safe-zone lighter shade is ~109 units away from pure chroma in
   color space — too far to be caught by any chroma-key threshold
   that's safe for the character (would chew metallic highlights).
   `-fuzz 30% -opaque "$SAFEZONE"` is color-specific: it only flattens
   pixels NEAR the safe-zone color, leaving distant character pixels
   untouched. This also normalizes the per-attempt safe-zone SIZE
   drift — both attempts land at uniform chroma.

   Why fuzz 50% on BOUNDARY (not 15%): gpt-image-2 renders the
   boundary lines with heavy anti-aliasing — the core line is near
   pure magenta but the 2-3 pixels of feather around it are dark
   purple (e.g. `#A47291`, ~180 color units from `#ff00ff`). Fuzz
   15% catches only the core and leaves a 1-2px purple stripe in
   the cleaned strip, which becomes an opaque artifact after
   chroma-key removal. Fuzz 50% catches both core and anti-aliased
   feather. Risk: chars with saturated red (≥255 units from magenta)
   are safe; pure red (#FF0000 = 255 units) is right at the edge —
   if the creature has bright pure red, switch to CHROMA=blue or
   CHROMA=magenta so the BOUNDARY isn't magenta.

       # For each attempt $I in 1, 2:
       cp "$GEN_A_$I" "$ASSET_WORK/strip-A-raw-$I.png"

       # Stage 1: flatten BOUNDARY lines AND SAFEZONE shade to chroma
       magick "$ASSET_WORK/strip-A-raw-$I.png" \
         -fuzz 50% -fill "$CHROMA" -opaque "$BOUNDARY" \
         -fuzz 30% -fill "$CHROMA" -opaque "$SAFEZONE" \
         "$ASSET_WORK/strip-A-flat-$I.png"

       # Stage 2: chroma-key removal at normal tolerance — the strip
       # is now uniform chroma + character, no special handling needed
       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$ASSET_WORK/strip-A-flat-$I.png" \
         --out "$ASSET_WORK/strip-A-$I.png" \
         --auto-key border --soft-matte --transparent-threshold 12 \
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

   If any check fails, the attempt is salvageable IF the other
   attempt passed — pick-poses will pick the good one per cell. If
   BOTH attempts fail on the SAME cell (no character in cell N of
   either attempt, OR boundary line missing from both), regenerate
   strip A using the retry prompt below.

   The cleaned strip-A-${I}.png files are what pick-poses will read.

   IMPORTANT — between strip A and strip B, keep the IDENTITY
   PORTRAIT and TEMPLATE as the most recent context images, NOT
   strip A. Each strip-B attempt gets its own fresh references to
   anchor identity. Either rely on the most-recent generated_images
   sequence OR explicitly:

       view_image docs/planning/asset-generation-templates/creature-strip-template-${TYPE}-${CHROMA_NAME}.png
       view_image "$ASSET_WORK/identity-portrait.png"

   ----- PROMPT FOR STRIP B (combat + death, cells 6-11) -----

       {full subject block from $ASSET_WORK/prompt.txt}

       {Re-state the literal-preserve directive verbatim: 2172×724,
       same template-replication rules, character must match the
       identity portrait, painted body inside safe zones, no crossing
       boundary lines. The character must look IDENTICAL to the
       character in the identity portrait — same face, hood/armor,
       weapon, palette, scale, lighting direction, even though the
       body states (windup, hit, death) differ.}

       SIX POSES IN STRIP B (left to right, painted into safe zones in cells 6-11):
         CELL 6  (safe zone at x≈[0, 362)):     {ai_pose_directive for cell 6  — attack windup}
         CELL 7  (safe zone at x≈[362, 724)):   {ai_pose_directive for cell 7  — attack contact}
         CELL 8  (safe zone at x≈[724, 1086)):  {ai_pose_directive for cell 8  — attack recover}
         CELL 9  (safe zone at x≈[1086, 1448)): {ai_pose_directive for cell 9  — hit recoil}
         CELL 10 (safe zone at x≈[1448, 1810)): {ai_pose_directive for cell 10 — death falling}
         CELL 11 (safe zone at x≈[1810, 2172]): {ai_pose_directive for cell 11 — death lying}

       NO numbers, NO labels, NO text. The template's existing boundary
       lines and safe-zone rectangles MUST remain in their original
       positions.

   Call the built-in image_gen tool TWICE with this strip-B prompt.
   NEVER use the CLI fallback. Save attempts as strip-B-raw-1.png and
   strip-B-raw-2.png. Apply the SAME two-stage post-process and
   structure verification as strip A:

       # For each attempt $I in 1, 2:
       cp "$GEN_B_$I" "$ASSET_WORK/strip-B-raw-$I.png"

       magick "$ASSET_WORK/strip-B-raw-$I.png" \
         -fuzz 50% -fill "$CHROMA" -opaque "$BOUNDARY" \
         -fuzz 30% -fill "$CHROMA" -opaque "$SAFEZONE" \
         "$ASSET_WORK/strip-B-flat-$I.png"

       python "$HOME/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py" \
         --input "$ASSET_WORK/strip-B-flat-$I.png" \
         --out "$ASSET_WORK/strip-B-$I.png" \
         --auto-key border --soft-matte --transparent-threshold 12 \
         --opaque-threshold 220 --despill

       view_image "$ASSET_WORK/strip-B-raw-$I.png"  # verify dims, boundaries, 6 characters

   At this point $ASSET_WORK contains 4 cleaned strips:
   strip-A-1.png, strip-A-2.png, strip-B-1.png, strip-B-2.png — feed
   them to the assembler in the next step.

   ----- PICK + ASSEMBLE -----

   Hand the K candidates to assets:assemble with --candidates-a/--candidates-b.
   Because the literal-preserve workflow keeps each strip's 6 cells at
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
       - REGENERATE AT EXACTLY 3072 × 1024 pixels (3:1 horizontal). State
         this dimension explicitly to the model.
       - Make EVERY character occupy only the CENTER 60% of its cell
         (was 70% — be more conservative).
       - For the missing cells specifically, pull the body in: shorten
         the lunge, fold the wing tighter, tuck the cape closer, pull
         the dropped weapon to the body. Same intent, tighter footprint.
       - Leave at least 20% transparent / chroma-key padding on the LEFT
         and 20% on the RIGHT of every character (was 15%).
       - Bottom-half square placement still applies: top 512 px of every
         cell stays fully empty chroma-key.

       {then repeat the original LAYOUT CONTRACT and SIX POSES blocks for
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
