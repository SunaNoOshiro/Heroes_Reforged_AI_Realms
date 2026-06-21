---
name: asset-gen-loop
description: >-
  Run, debug, or supervise the autonomous asset-generation loop in
  `docs/planning/codex-asset-generation-loop.md`. Triggers: "generate
  assets", "run the asset loop", "next pending asset", "assets:next",
  "assets:assemble", "assets:done", "assets:seed-template",
  "assets:eval-sheet", "creature sprite", "Emberwild assets",
  "4-group flow", "chroma-key strip", "sheet-qc", "STUCK: <id>",
  "FAIL: <id>", "assets:generate-pack", "generate a pack",
  "regenerate pack", "new approach", ".new_approach". Enforces the
  manifest-driven loop, the new-approach generator
  (`assets:generate-pack`, canonical for full creature animation sets),
  the seeded-reference codex workflow, 4-group / 3-poses-per-call rule,
  post-assembly sheet-QC (`assets:eval-sheet` + responsive-cell
  re-assembly), sequential `assets:done` calls, and ledger /
  restricted-file invariants.
---

# Codex Asset-Generation Loop

This skill is the single source of truth for **how to run and supervise**
the autonomous asset-generation loop. The canonical procedure (per-role
dimension table, strip prompts, retry prompts) lives in
[`docs/planning/codex-asset-generation-loop.md`](../../../docs/planning/codex-asset-generation-loop.md).
This file encodes the entry conditions, ordering, guardrails, and
anti-cheat rules — not a duplicate of the prompt itself.

> **Two front-ends, one back-end — pick the right one.** To generate
> or regenerate a creature's **full animation set**, the canonical path
> is now the **new approach** `npm run assets:generate-pack` (one
> reference + per-animation rows on a common scale-normalized body,
> ~6 `image_gen` calls/creature; see
> [`docs/planning/new-approach-integration.md`](../../../docs/planning/new-approach-integration.md)).
> The **codex 4-group loop** documented throughout the rest of this
> skill (`assets:codex-loop`) is the predecessor — use it for one-off
> debugging and as the reference for the **shared back-end**
> (`assets:assemble`, sheet-QC, dynamic chroma, override-cell, ledger
> / contract gates) that both front-ends drive. Caveat: the new
> approach's generator lives in the **local-only, git-ignored
> `.new_approach/` scratch dir** (not committed), so
> `assets:generate-pack` only runs where that dir already exists; on a
> fresh clone it fails until `.new_approach/scripts/` is restored
> (promotion into `scripts/` is the tracked follow-up). The generated
> pack files it has already produced are committed and self-contained.

Use this skill when:
- the user asks to run, resume, or supervise the asset loop
- the user is debugging a single stuck asset (validation FAIL, no-blob
  detected, identity drift across strips, etc.)
- the user wants to spot-check a contact sheet and write rejections
- the user wants progress reported (`assets:status`) or wants the next
  ID surfaced
- the user is planning which bucket (`--kind=image|sprite|tile|atlas`)
  to drain next

Do **not** use this skill for:
- generating raw image content from Claude Code itself — Claude Code
  has no built-in `image_gen` tool. Image bytes are produced inside a
  Codex session (or another agent with `image_gen`). This skill drives
  the workflow around those calls.
- editing the manifest, the progress ledger, or any script under
  `scripts/` (see § 6 — those are read-only).
- generating audio (`.ogg`/`.mp3`) or JSON config entries — those are
  out of scope and the loop skips them.

---

## 0. System map (visual)

End-to-end flow + module dependency diagrams (mermaid) live in the
canonical overview doc:
[`docs/planning/asset-gen-pipeline-overview.md`](../../../docs/planning/asset-gen-pipeline-overview.md).

- **Humans**: open the rendered version in the architecture wiki —
  `docs/architecture/architecture-wiki.html` → **Assets** tab →
  **Asset-gen pipeline** (mermaid SVGs render in-browser).
- **AI agents**: load the `.md` on-demand with `Read` when you need
  the system map. NOT loaded by default with the skill (saves tokens).

**One-line summary** (codex predecessor; the new approach
`assets:generate-pack` reuses the same assemble + QC + ledger
back-end): the operator runs `npm run assets:codex-loop`,
which spawns one `codex exec` per unit. Codex generates 4 group
strips via `image_gen`, chroma-keys them, calls
`assets:assemble --groups=...` to composite, runs the per-group QC
loop (`scripts/lib/qc-loop.mjs` → `animation-eval.mjs`), then the
auto-converging sheet-QC loop (`scripts/lib/sheet-vision.mjs` → codex
vision call + `magick-bbox.mjs` measurements). Outputs land in
`resources/packs/<pack>/assets/sprites/*.png` +
`animations/*.anim.json`; state in `mvp-asset-progress.json` (ledger)
and `mvp-asset-deliverables.json` (per-cell overrides).

---

## 1. Surface area (canonical commands)

All commands run from the repo root. Use `--silent` to keep stdout
clean for piping into `jq` or shell capture.

| Command | Purpose | Source |
|---|---|---|
| `npm run --silent assets:next -- --kind=image --id-only` | Next pending id in a bucket | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:show -- <id>` | Entry JSON (subject, role, palette, path) | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:prompt -- <id>` | Assembled text prompt for `image_gen` | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:validate -- <id>` | Dims / alpha / size check; exit 1 on failure | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:done -- <id>` | Mark done in `mvp-asset-progress.json` | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:status` | Overall progress one-liner | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run assets:generate-pack -- --pack <id> [--unit <id>] [--limit <n>] [--dry-run] [--no-generate] [--force-generate] [--chroma <green\|magenta>]` | **New approach — canonical creature generation.** For each pending `unit:<id>:sprite` in the pack: synthesize `.new_approach/creatures/<slug>/description.md` from the manifest `_subject`/`_desc` → run the template-transfer generator (`run_creature_pipeline.sh`, ~6 `image_gen` calls) → transcode to pack format (`to_pack.py`) → `assets:validate` → `assets:done` the 4 ids (reference, sprite, sprite:hiq, animset). Resumable (skips a unit whose `export/` exists unless `--force-generate`). **Requires a local `.new_approach/` scratch dir — git-ignored, not in the repo.** Outputs feed the same assemble/manifest/ledger/contract back-end. See [`new-approach-integration.md`](../../../docs/planning/new-approach-integration.md). | [`scripts/assets-generate-pack.mjs`](../../../scripts/assets-generate-pack.mjs) |
| `npm run --silent assets:assemble -- <id> --groups=1=g1.png,2=g2.png,3=g3.png,4=g4.png ...` | **Current (4-group flow):** assemble hi-Q master sheet + auto-downscale runtime sheet + animset emission. Requires a sibling `<id>:hiq` manifest entry. **Strip-resolution normalization (2026-05-29):** any input strip whose height ≠ 362 px is first resized to 362 px (aspect preserved) so mixed 1×/2× strips can't poison the cross-cell torso-mass median; on by default, opt out with `--no-strip-normalize`. **Per-group scale calibration (2026-05-30):** because each phase is a separate `image_gen` call, a whole GROUP can drift in absolute scale; before the per-frame torso-mass clamp the assembler aligns each group's median torso to the cross-group reference (factor applied to the clamp comparison then divided back out → no-op for in-band cells, rescues only out-of-band groups that would otherwise pin at the 1.30× ceiling and render ~1.5× too big). Logged `[group-calibrate]`; opt out with `--no-group-scale-calibrate` (must call `node scripts/assets.mjs` directly — npm eats `--no-*` flags). **Interior-hole repair (2026-05-31):** before measurement + compositing each strip is scanned for TRUE interior holes (transparent pixels fully ENCLOSED by body — the chroma-key "transparent head / streak" casualty where iridescent fur drifted into the key's fuzz radius and got erased) and grassfire-inpainted from neighbouring body. Chroma- AND creature-agnostic — the PRIMARY extraction fix for multi-hue subjects where no single key colour is collision-free (auroral hound idle: 4–7 % of the torso punched out by GREEN, fully repaired). Border-connected gaps (legs, concavities) preserved. Logged `[hole-fill]`; opt out with `--no-hole-fill`. **Intra-phase height-equalize (2026-06-01):** torso-mass scaling keeps the BODY constant but lets a pose's silhouette HEIGHT vary, so a head-raised idle frame reads taller/bigger than its siblings even at equal torso. Within each LOOP phase (idle, locomotion — NOT one-shot combat/death, whose frames have intentional height progression like a strike lunge or a recoil→fall→lie collapse, so equalizing them would flatten the animation and wrongly shrink the death-strip recoil that the HIT sequence reuses), any cell whose torso-scaled silhouette HEIGHT exceeds the group median by >10 % is SHRUNK toward it (shrink-only, capped at 0.80×, SKIPS airborne frames so a flight lift survives; cross-PHASE standing-vs-lying differences are kept). Fixes the residual "idle frame 3 bigger" that mass-equalization can't (auroral idle cell 2 height 92→81 px) and works on existing strips via re-assembly. Logged `[height-equalize]`; opt out with `--no-height-equalize`. **Fill-the-cell scale (2026-06-01):** the render scale sizes the creature so its LARGEST pose's full silhouette fills ~88 % of its AUTHORED cell, measured along that pose's max-axis (a WIDE creature fills the cell WIDTH, a TALL one the HEIGHT). Replaces the old anchor on the generic role-default cell, which left EVERY creature at ~50 % of its (larger) per-asset cell — wasted padding, units read small (phoenix idle 47→59 %, move 66→82 %; wolf move ~63→87 %). Escalator-proof: the target is derived from FIXED inputs (the content's max full/torso ratio + the manifest cell), so the largest pose lands <100 % and the responsive-cell grow never fires — avoiding the runaway "anchor on the current cell → wings overflow → cell grows → sync persists → grows more" loop. Compact poses (folded-wing idle) still fill a bit less = genuine wings-room. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:assemble -- <id> --candidates-a=... --candidates-b=... ...` | **Legacy (K=2 two-strip flow):** kept for backward compat / debugging. Single-output, no hi-Q. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:seed-template -- --reference=<png> --type=<...> --chroma=<color> --cells=3 --out-dir=<dir>` | Build seeded sprite-strip template. `--cells=3` emits a 1086×362 template — one strip per animation phase (chroma-tinted dashed-frame layout v5, 2026-05-27). Solid chroma rectangle with a thin (4-px) **dashed** chroma-tinted frame outline around each cell's 272×272 safe zone; reference creatures composited centered inside each framed safe zone (~75% cell area). Frame color sits inside the chroma-key kill zone so chroma-key removes both chroma and frame in one pass — no flatten step. The v5 dash pattern (12-px dash, 6-px gap) is a stronger "layout guide, not a border" visual signal than v4's solid outline — drove the change: auroral_hound 2026-05-27 produced gray rectangles at the v4 frame positions (the AI substituted solid green guides with neutral gray, which the chroma-key step cannot remove). **`--chroma=<color>` is manifest-locked: read it from the `Chroma profile:` line in `assets:prompt` output (default `green` per pack `_defaults._chroma`); see [`docs/planning/asset-template-system.md`](../../../docs/planning/asset-template-system.md).** | [`scripts/seed-sprite-template.mjs`](../../../scripts/seed-sprite-template.mjs) |
| `npm run --silent assets:pick-poses -- ...` | Contour-aware K=2 picker. **Not used by the 4-group flow** (single-shot per group). Retained for legacy/debug. | [`scripts/pick-poses.mjs`](../../../scripts/pick-poses.mjs) |
| `node scripts/assets.mjs eval-animation <strip> --group=<name> [--cells=<N>] [--facing=left\|right] [--json]` | Heuristic animation evaluator: direction-consistency (head-end heuristic), walk-cycle alternation (locomotion only), attack progression (combat only), pose anatomy variance. Emits diagnostic JSON + debug bundle under `.tmp/debug/assets-eval-animation/<label>-<ts>/`. Exit 1 on flags. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs flip-cell <strip> --cell=<i> --out=<dst> [--cells=<N>]` | Mirror a single cell horizontally. Used by the QC loop to fix direction mismatches without regenerating the whole strip. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs override-cell <asset-id> --cell=<i> [--target-fill=<f>] [--multiply-target-fill=<factor>] [--padding-px=<n>] [--direction=left\|right]` | Append/update a per-cell override on the asset's `_painted_cells_overrides` map in the manifest. Per-asset overrides win over the shared painted_cells template. `--target-fill` upper bound is **1.5** (raised from 1.0) so the vision QC can enlarge under-sized cells; `--multiply-target-fill=<f>` reads the current effective target_fill and multiplies (used by the sheet-QC `rescale` action). | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs override-cell <asset-id> --cell=<i> --clear` / `--clear-all` | **Sanctioned override reset (2026-05-29).** `--clear` drops one cell's override (and deletes the now-empty map); `--clear-all` wipes the whole `_painted_cells_overrides` map. Use this to recover from runaway `target_fill` pollution instead of hand-editing the restricted manifest. Rejects any update flag (`--target-fill`, etc.) and `--clear` without `--cell` (exit 2). | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs resolve-chroma <asset-id> --chroma=<name> --reason=<text> [--unit-work=<dir>] [--persist-chroma] [--swap-count=<n>] [--json]` | **Dynamic chroma resolution** (2026-05-28). Persists a chroma choice for a UNIT. Always writes `<unit-work>/chroma.json` sidecar; with `--persist-chroma`, also writes back `_chroma` on every asset of the unit in the manifest (atomic full-JSON rewrite, mirrors `override-cell` semantics). The driver's auto-chroma loop calls this automatically when the empirical re-check on a generated reference detects a chroma collision (see § 5.7). | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs eval-sheet <asset-id> [--sheet=<path>] [--check-animation-flow] [--fallback=heuristic\|none\|always] [--codex-bin=<>] [--dry-prompt] [--json] [--no-debug-bundle] [--out=<json>]` | **Vision-LLM + heuristic** QC pass over an ALREADY-ASSEMBLED sheet (Phase 4b). Per cell: measures **torso MASS** (eroded opaque-pixel count — the pose-invariant PERCEIVED-SIZE signal; wings/tails/fur erode away) plus bbox/bodyBbox/area for reporting. Per group: median perceived size. Sends the sheet image + measurements + medians + per-phase rules to the vision LLM, which is the AUTHORITATIVE size judge (compare bodies by EYE, ignore appendages; set per-frame `airborne` for fully-aloft frames, GROUNDED incl. all movement by default). Merges with the deterministic per-group heuristic (perceived-size outliers with tight pose-invariant bounds + cell-overflow; area is fallback-only). Parses `rescale` / `flip` / `override` / `regen` actions. `--check-animation-flow` adds a per-phase 3-cell strip review pass (one extra codex call per phase). `--fallback=always` (the driver's default) unions vision + heuristic; vision wins on overlapping cells. Debug bundle under `.tmp/<unit-dir>/debug/sheet-eval-<ts>/`. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs assemble … --responsive-cell [--no-manifest-sync] [--no-body-anchor]` | Let assemble grow/shrink the cell/sheet dim to fit enlarged poses (`target_fill > 1`) or shrink back to role default when over-bumps are reverted (**bidirectional** as of 2026-05-26 v3 — no more monotonic ratcheting). Cell dim rounded to multiples of 16; **non-square is allowed** (e.g. runtime 128×96 ↔ hi-Q 256×192 → ratios 2× / 2× pass validation). The pose-scale anchors on the **role-default** hi-Q cellMin, NOT the grown cell, so `target_fill > 1` produces a bigger cell with the character at its desired enlargement — without this anchor, growth was an infinite escalator. Manifest `_dim`/`_cell_dim` and animset.json `frameSize` sync in lockstep unless `--no-manifest-sync` is set. **`--body-anchor` is auto-ON with `--responsive-cell`** (2026-05-26 v4): the per-cell composite anchors on the body-bbox center (post-erosion) instead of the bbox center, so the character body stays at a fixed x across frames — eliminating the few-pixel horizontal "wobble" that bbox-center caused on poses with extended weapons. Pass `--no-body-anchor` for the legacy single-chain magick path. | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs regen-group <asset-id> --group=<name> [--dry-run]` | Print the codex-driver invocation that re-renders ONE group strip via `--only-group=<phase>`. Manual fallback when auto-regen is disabled; the driver now spawns this automatically when sheet-QC emits `regen` actions (see § 10 `--auto-regen`). | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `node scripts/assets.mjs qc-group <asset-id> --group=<name> --strip=<path> [--cells=<N>] [--facing=left\|right] [--max-retries=<N>] [--json]` | Per-group QC loop: `eval-animation` → `autoDecide` → `flip-cell` / `override-cell` (regen is operator-resolved) → re-eval. Debug bundle at `.tmp/debug/qc-loop/<asset>-<group>-<ts>/`. The codex driver invokes this automatically after each sprite session (disable with `--skip-qc`). | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:declean-frame-leak -- --in=<png> [--out=<png>\|--in-place] --cells=<N>` | Post-chroma-key scrubber for leftover frame-guide pixels (gray rectangles + soft-matte halo at the v4/v5 cell-frame positions). Runs deterministically — reads `LAYOUT` / `CELL_FRAME_THICKNESS` / `POSE_TARGET_FILL` from `seed-sprite-template.mjs` and scales bands to the strip width. Kills opaque-but-low-saturation pixels (re-painted gray frames) AND low-alpha pixels (soft-matte halo) **inside the narrow band region only** — character pixels outside the band are untouched. Idempotent. The codex driver runs this on every group strip after the session exits (gated by `--auto-declean-frames`, default ON). | [`scripts/declean-frame-leak.mjs`](../../../scripts/declean-frame-leak.mjs) |

The manifest is at
[`docs/planning/mvp-asset-deliverables.json`](../../../docs/planning/mvp-asset-deliverables.json);
the progress ledger is at
[`docs/planning/mvp-asset-progress.json`](../../../docs/planning/mvp-asset-progress.json).
Both are read-only outside of the dedicated `assets:done` write path.

External tools the loop depends on:
- `magick` — ImageMagick v7 (`brew install imagemagick`)
- `sips` — built-in on macOS
- `jq` — `brew install jq` if missing
- `remove_chroma_key.py` — ships with the Codex `imagegen` skill at
  `~/.codex/skills/.system/imagegen/scripts/remove_chroma_key.py`

## 2. Workflow at a glance

```
per run:
  WORK=".tmp/$(date +%Y%m%d)" ; mkdir -p "$WORK"
  # Nested per-date / per-unit layout. One date-root per day,
  # one unit-folder shared by all of that unit's assets.

per asset:
  1. ID = assets:next --kind=<bucket> --id-only             (stop if empty)
  2. Derive workspace:
       if   ID matches "unit:<slug>:<kind>"  → UNIT_SLUG=<slug>
                                              UNIT_WORK="$WORK/$UNIT_SLUG"
                                              ASSET_WORK="$UNIT_WORK/$kind"
       else                                  → ASSET_WORK="$WORK/_misc/${ID//:/_}"
     mkdir -p "$ASSET_WORK"
     assets:show   > "$ASSET_WORK/entry.json"
     assets:prompt > "$ASSET_WORK/prompt.txt"
     extract PACK, ROLE, REL, TARGET
  2b. (UNIT VISUALS ONLY — sprite/portrait/icon/reference) the canonical
      reference lives in the pack at
      resources/packs/<pack>/assets/references/<slug>.png AND mirrored
      at $UNIT_WORK/reference-alpha.png for $UNIT_WORK-local reads.
      Pulling order: if the pack path exists (`unit:<slug>:reference`
      already done), copy it to $UNIT_WORK/reference-alpha.png and
      reuse. Otherwise the FIRST visual asset of this unit must be
      `unit:<slug>:reference` — generate it, save to BOTH the pack
      path AND $UNIT_WORK/reference-alpha.png, mark done, then
      continue with sprite/portrait/icon.
  3. read role → dims + alpha policy from the table in the planning doc
  4. build the image_gen prompt (subject block + chroma-key suffix if
     alpha required; identity directive for unit-portrait/unit-icon)
  5. image_gen → $GEN
  6. remove_chroma_key.py (if alpha) → SRC
  7. sips -z H W "$SRC" --out "$TARGET"
  8. (CREATURE SPRITES ONLY) sprite-sheet special case — see § 5
  9. assets:validate ; on success assets:done ; else log FAIL

stop conditions:
  - assets:next returns empty for the current bucket → move to next
    bucket (image → sprite → tile → atlas)
  - 5 consecutive FAILs → halt and report
```

The detailed step list, role table, chroma-key colors, retry prompts,
and contact-sheet review pass live in
[`docs/planning/codex-asset-generation-loop.md`](../../../docs/planning/codex-asset-generation-loop.md).

## 3. Per-unit scratch folder layout

```
$WORK/                                   # .tmp/<YYYYMMDD_HHMMSS>/ — one root per driver run (time suffix added 2026-05-27 so same-day re-runs don't clobber prior strips)
├── <unit_slug>/                         # one folder per unit, shared by all its assets
│   ├── reference-raw.png                # raw image_gen output for :reference
│   ├── reference-alpha.png              # chroma-keyed cutout (mirrors the pack file)
│   ├── reference/
│   │   ├── entry.json                   # assets:show unit:<slug>:reference
│   │   └── prompt.txt                   # assets:prompt unit:<slug>:reference
│   ├── sprite/                          # creature-sprite assets
│   │   ├── entry.json
│   │   ├── prompt.txt
│   │   ├── seeded-template.png          # seed-sprite-template.mjs --cells=3
│   │   ├── group-1-idle-{raw,.png}      # raw → chroma-key (single step)
│   │   ├── group-2-locomotion-{raw,.png}
│   │   ├── group-3-combat-{raw,.png}
│   │   └── group-4-death-{raw,.png}
│   ├── sprite-hiq/                      # only entry.json + prompt.txt; the PNG is
│   │   │                                # emitted directly by assets:assemble into the pack
│   │   ├── entry.json
│   │   └── prompt.txt
│   ├── portrait/                        # unit-portrait
│   │   ├── entry.json
│   │   ├── prompt.txt
│   │   ├── raw.png
│   │   └── alpha.png
│   ├── icon/                            # unit-icon
│   │   ├── entry.json
│   │   ├── prompt.txt
│   │   ├── raw.png
│   │   └── alpha.png
│   └── animset/                         # anim-metadata (no PNG; emitted by assets:assemble)
│       └── entry.json
│
└── _misc/                               # non-unit assets keep per-id workspaces
    └── <ID_SAFE>/
        ├── entry.json
        ├── prompt.txt
        └── ...
```

The 4-group flow does **not** produce strip-A-* / strip-B-* files (legacy K=2 naming) or a `contact.png` / `pick-report.json` (those were picker outputs). If a group looks bad on review, regenerate only that group — one `image_gen` call.

**Unit-reference is a manifest asset (`unit:<slug>:reference`).** It is
generated FIRST per unit, shipped into the pack at
`resources/packs/<pack>/assets/references/<slug>.png`, and mirrored at
`$UNIT_WORK/reference-alpha.png` for local reads by the sprite /
portrait / icon flows. The reference is built ONCE per unit. Reuse it
across all later assets of that unit — do NOT regenerate identity per
asset.

## 4. 4-group / 3-poses-per-call rule (sprite-sheet flow)

Each creature-sprite is generated as **four single-shot calls**, one
per animation phase:

| Group | Cells | Phase | Poses |
|---|---|---|---|
| 1 | 0,1,2 | idle | idle A, idle B, neutral anchor |
| 2 | 3,4,5 | locomotion | stride A, passing, stride B |
| 3 | 6,7,8 | combat | windup, contact (damage), recover |
| 4 | 9,10,11 | death | hit recoil, falling, lying |

Net: 4 `image_gen` calls per sprite, each producing a 3-pose 1086×724
strip. **No K=2 candidate-and-pick step.** Each call is final; if a
group looks wrong on review, regenerate **only that group** — one
call, not a strip pair.

**Why 3-per-call beats 6-per-call:** doubles per-pose pixel budget
inside the AI canvas (each pose gets ~724 px wide vs ~362 px before),
reduces inter-pose interference within one image, and lets the AI
focus on a single animation context (only idle, only walking, only
fighting, only dying) per call — fewer cross-phase identity drifts.

**Why no K=2:** the larger per-pose budget plus phase-isolated prompts
makes single-shot quality high enough that the picker fallback rarely
fired even in the legacy flow. Removing it cuts cost in half and
eliminates the median-anchor edge cases (a single contour-detection
failure could poison the picker's anchor pool). The assembler's
per-cell normalization step (2026-05-24 v3, replacing the prior
MAX-anchor shared-scale) further reduces the need for re-pick by
height-normalizing every cell independently to a target fill ratio.

**Mid-call retry:** still permitted. If `image_gen` returns a bad
strip — pose missing, two poses merged, character drifted, chroma
flattened into the silhouette — regenerate that group ONLY. The
retry prompt in the planning doc tightens containment and reloads
the seeded template + identity reference. After 3 retries on the
same group, log `STUCK: <id> — group <N> stuck` and leave whatever
is in place for manual review.

**Output:** `assets:assemble --groups=...` writes TWO files in one
call — the hi-Q master at `<slug>-hiq.png` (2× runtime cell size) and
the runtime sprite at `<slug>.png` (magick-downscale of the master).
Mark BOTH the runtime sprite AND its `:hiq` sibling done via separate
sequential `assets:done` calls (animset still done separately too —
see § 5 step 14).

## 5. Sprite-sheet special case (creature-sprite)

For `creature-sprite` assets only (skip non-`minimum` tiers — they
need an out-of-scope per-frame IP-Adapter pipeline). The pipeline is:

1. Skip-check on `_frame_budget` — only `minimum` is in scope.
2. Pick cell size from the body-plan table (humanoid/quadruped/colossal
   × medium/large/huge); when in doubt, pick smaller.
3. Pick `CHROMA` / `CHROMA_NAME` / `BOUNDARY` / `SAFEZONE` from the
   palette-conflict table in
   [`docs/planning/codex-asset-generation-loop.md` § "select chroma-key"](../../../docs/planning/codex-asset-generation-loop.md).
   Default green; magenta for green-heavy subjects; blue for
   magenta-heavy subjects OR for any glow-emitting subject (fire-mage,
   light-caster, lightning, sun-ember, or any unit whose visual
   signature includes a bright emissive flame, orb, halo, rune-light,
   or aura on or around the body). For glow-emitting subjects, blue
   is mandatory — green chroma gets painted onto the character as
   "magical aura" even when the prompt forbids it. The Emberwild
   roster mapping in that section already classifies each unit.
4. Build `$UNIT_REFERENCE` via `image_gen` if it doesn't already exist
   (step 2b above).
5. `assets:seed-template --cells=3` — builds a 1086×362 seeded
   template. Chroma-tinted frame layout v4 (2026-05-23): solid
   chroma rectangle with a thin (4-px) chroma-tinted frame outline
   drawn around each cell's 272×272 safe zone. Pastes the scaled
   creature cutout centered inside each framed safe zone at 272×272
   (~75 %). Frame color sits inside the chroma-key kill zone so it
   removes cleanly. The visible frames give the AI an explicit
   "stay inside this box" cue; 45-px chroma margin between each
   frame and the slice line (at x=362, x=724) leaves headroom for
   action poses. Single chroma-key step in post-process (no
   flatten). Writes `$ASSET_WORK/seeded-template.png`. `view_image`
   it to spot-check fit.
6. Load BOTH `seeded-template.png` AND `reference-alpha.png` into the
   conversation before EACH group `image_gen` call. Order matters:
   seeded template wins on scale / placement; alpha reference is
   identity-only. The same seeded template is reused across all 4
   group calls — the per-phase variation comes from the prompt's
   `ai_pose_directive` blocks (cells 0-2 idle, 3-5 locomotion, 6-8
   combat, 9-11 death), not from a different template.
7. Group 1 — idle (cells 0-2): single `image_gen` call with the
   seeded-preserve directive + the three idle pose directives from
   `prompt.txt`.
8. Single-step post-process for the group output (chroma-tinted
   frame layout v4):
   - `remove_chroma_key.py --input group-N-<phase>-raw.png
     --key-color $CHROMA --out group-N-<phase>.png --soft-matte
     --transparent-threshold 12 --opaque-threshold 220 --despill`.
   - No flatten step. Both the chroma fill and the chroma-tinted
     frame share one chroma-key kill zone, so chroma-key alone
     removes both. Pipeline is identical to the reference-image
     pipeline.
9. Quick visual verify: 3 distinct characters centered inside the
   272×272 safe-zone boxes (which were at cell offsets x = 45 / 407
   / 769 in the template, but the frame itself is now keyed out so
   look at character positions), none crossing the conceptual cell
   boundaries. The strip is usually 1086×362 but `image_gen` often
   returns an integer multiple (commonly 2172×724 at 2×) — that is
   fine and needs **no** hand-downscale; `assets:assemble`
   deterministically normalizes any strip whose height ≠ 362 px back
   to 362 px (aspect preserved) before measuring (§ step 11). Judge
   by character placement, not exact pixel dims.
10. Repeat steps 6-9 for groups 2 (locomotion, cells 3-5), 3 (combat,
    cells 6-8), and 4 (death, cells 9-11). Reload the same
    seeded-template + reference-alpha before EACH group's call —
    never reuse a prior group's output as identity reference (avoids
    cross-group drift).
10.5. **Group-bbox validation — FATAL-only (gate before assemble).** Run
    `npm run --silent assets:validate-group-bbox -- --groups=1=group-1-idle.png,...,4=group-4-death.png --fatal-only`
    on the four chroma-keyed groups. With `--fatal-only`, the
    validator exits 1 ONLY when a cell is EMPTY (AI rendered nothing)
    or BOUNDARY-touched (character clipped to the cell edge — the
    assembler will slice it). Intra-group size variance and cross-
    group spread emit `[ADVISORY]` lines but exit 0 — they are
    resolved post-assembly by the sheet-QC pass (vision-LLM →
    `target_fill` overrides via `assets:override-cell
    --multiply-target-fill` → `--responsive-cell` re-assembly).
    Loop: regen FATAL groups only (cap 2 attempts per group, then
    proceed and let the operator inspect). **DO NOT regen on
    advisory lines** — that's what burned 40 min of session time in
    the pre-2026-05-25 prompt.
11. `assets:assemble <id> --groups=1=group-1-idle.png,2=group-2-locomotion.png,3=group-3-combat.png,4=group-4-death.png`.
    **Strip-resolution normalization (2026-05-29):** before anything
    else, the assembler resizes any input strip whose height ≠ 362 px
    back to 362 px (aspect preserved), so mixed 1×/2× strips can no
    longer poison the cross-cell torso-mass median (the bug that
    produced runaway `target_fill` overrides — giants next to specks).
    On by default; opt out with `--no-strip-normalize`. This makes a
    hand-downscale step unnecessary. Then it reads the runtime asset's
    `:hiq` sibling from the manifest to determine hi-Q cell size,
    slices each group into cells, and **per-cell normalizes** each
    cell to a consistent bbox height (default 92 % of the hi-Q cell
    height; per-pose `target_fill` overrides honored from
    `painted_cells`).
    Composites the hi-Q master sheet, then magick-downscales to the
    runtime sheet at a uniform integer ratio (e.g. 2×). Both files
    are validated automatically; the uniform-downscale invariant in
    `validateAsset` rejects mismatched hi-Q ↔ runtime cell ratios.
12. **Phase 2 — visual review.** `view_image` the hi-Q sheet
    (`<slug>-hiq.png`) and confirm each animation phase reads
    cleanly. If a group is bad, regenerate THAT GROUP only (one
    `image_gen` call) and re-run `assets:assemble`. No
    `rejections.json` mechanism — there are no alternates to fall
    back to, the fix is always "regen the bad group."
13. `assets:assemble --groups=...` writes the hi-Q sheet, the
    runtime sheet, AND the animset JSON in one call; it runs
    `assets:validate` internally for both sprite assets. Skip a
    standalone validate call.
14. Mark **all three** assets done **sequentially** — runtime
    sprite, hi-Q sibling, then animset:

    ```
    npm run --silent assets:done -- "$ID"
    npm run --silent assets:done -- "${ID}:hiq"
    ANIMSET_ID="${ID%:sprite}:animset"
    npm run --silent assets:done -- "$ANIMSET_ID"
    ```

    **Never run these in parallel** (`&`, `& wait`, concurrent
    invocations). The progress ledger is a single shared JSON file;
    concurrent writes race and one entry silently overwrites the
    other. There is a recorded incident where the animset write
    landed second and dropped the sprite-done entry.

## 5.5. QC loop (post-Codex per-group review)

The driver runs a **quality-control loop** after each sprite generation
session, before declaring the unit done. Goal: catch direction mismatches,
frozen walk cycles, non-monotonic attack progressions, and runaway pose-
size variance — and auto-fix what's fixable — without operator review.

**Workflow per group strip** (`.tmp/<date>/<unit>/sprite/group-N-<phase>.png`):

```
attempt = 1
while attempt ≤ --qc-max-retries (default 3):
  diag = eval-animation strip                # heuristic flags
  if diag.flags is empty: ACCEPT, break
  actions = autoDecide(diag)                 # map recommendations → flip / override / regen
  apply actions                              # flip-cell mutates strip path; override-cell mutates manifest
  attempt += 1
if not accepted: REJECT (operator resolves)
```

**Heuristics** (`scripts/lib/animation-eval.mjs`, magick-only, no ML):

1. **Direction** — topmost opaque pixel's x-position. If in left 40 % of cell
   → `facing: left`; right 40 % → `facing: right`; middle → `ambiguous`.
   Majority of non-ambiguous cells in the group sets the expected facing;
   outliers trigger a `flip` recommendation.
2. **Walk-cycle alternation** (locomotion only) — % of pixels in the bottom
   30 % of the cell whose binary opacity differs between consecutive frames.
   < 5 % = limbs frozen → `regen` recommendation.
3. **Attack progression** (combat only) — furthest reach in the facing
   direction across the 3 frames (windup / contact / recover). Contact must
   be the peak; otherwise `regen`.
4. **Pose anatomy variance** — bbox aspect-ratio and silhouette-area spread
   across the 3 cells. > 60 % spread on either → `regen`.

**Auto-actions** (`scripts/lib/qc-loop.mjs`):

- `flip` → `assets:flip-cell` (writes a new strip path, loop continues with it).
- `override` → `assets:override-cell` (mutates manifest; takes effect on next assembly).
- `regen` → driver auto-spawns `codex exec` scoped to `--only-group=<phase>`
  when `--auto-regen` is on (default). Capped by
  `--auto-regen-max-per-phase`. Without auto-regen, surfaced as `STUCK:`
  log + ledger entry for operator rerun.

**After-loop**: if all 4 groups accepted AND any group's strip path was
mutated (a flip-cell happened), the driver re-runs `assets:assemble
--groups=...` pointing at the QC-corrected strip paths so the final sheet
reflects the corrections.

**Debug bundles**: every QC attempt writes `attempt-N-diag.json` + a copy
of the strip to `.tmp/debug/qc-loop/<asset>-<group>-<ts>/`. The full
decision log lands in `qc-loop-log.json` at the end. Inspect these when a
unit lands `REJECTED` to see what the heuristics found and which actions
the loop attempted.

**Opt-out**: `--skip-qc` on the driver disables the loop entirely (legacy
behavior). Tune the retry cap with `--qc-max-retries=<N>`.

**Manual invocation** (outside the driver):

```bash
node scripts/assets.mjs eval-animation .tmp/<date>/<unit>/sprite/group-1-idle.png \
  --group=idle --cells=3 --json

node scripts/assets.mjs qc-group unit:<slug>:sprite \
  --group=idle --strip=.tmp/<date>/<unit>/sprite/group-1-idle.png \
  --cells=3 --max-retries=3
```

## 5.6. Sheet QC (post-assembly review + auto-converging loop)

After the per-group QC accepts all 4 strips and `assets:assemble` writes
the final sheet, the driver runs a **post-assembly review loop** that
iterates until the sheet converges (0 actions) or hits `--sheet-qc-max-
rounds`.

**Evaluator-agent routing (2026-05-28).** Every vision-LLM call in
this loop (and in the animation-flow pass below) routes through
[`scripts/lib/evaluator/index.mjs`](../../../scripts/lib/evaluator/index.mjs)'s
`evaluateImage` dispatcher. **All backends are CLI-only** — direct
HTTP API calls are forbidden (see § 6.A). Backends:

| Agent | Bin | Default model | When |
|---|---|---|---|
| `claude` (default) | `claude` (Claude Code headless via `claude -p`) | `claude-opus-4-7` | best vision; default |
| `codex` | `codex` (OpenAI Codex CLI — `codex exec`) | n/a | use when claude unavailable, or for codex-stub tests |
| `gemini` | `gemini` (Google Gemini CLI — `gemini -p`) | `gemini-2.5-pro` | use when claude/codex quotas exhausted; cheaper flash variants available via `--evaluator-model=flash` |
| `opencode` | `opencode` (OpenCode CLI) | n/a | **stub** — reserved slot for when the OpenCode CLI integration lands |
| `heuristic` | n/a (pure JS) | n/a | deterministic; wraps `heuristicSheetActions`; always available |

The driver auto-falls-back through the chain when a CLI isn't
installed (e.g. `claude → codex → gemini → heuristic`) and prints
`[eval-sheet] evaluator downgrade: …`. The eval-sheet result JSON
records `evaluatorAgent` + `evaluatorModel` + `evaluatorDowngrade`
for traceability.

**Per-call agent overrides** (in `scripts/assets.mjs#cmdEvalSheet`):

- `--evaluator-agent=<agent>` — global default for ALL eval calls
- `--evaluator-model=<opus|sonnet|haiku>` — model alias when agent supports it
- `--sheet-qc-agent=<agent>` — overrides for the sheet-QC call only
- `--anim-flow-agent=<agent>` — overrides for the animation-flow call only
- Env var `EVALUATOR_AGENT=<agent>` — process-wide default (lowest precedence)
- When `--codex-bin` is explicitly set, the driver defaults
  `--evaluator-agent=codex` (a custom codex-bin signals "test stub /
  custom build" intent; honor it unless the operator ALSO passed
  `--evaluator-agent`).

Three layers feed the loop:

1. **Deterministic heuristic** (`computeSheetBaselines` +
   `heuristicSheetActions` in [scripts/lib/sheet-vision.mjs](../../../scripts/lib/sheet-vision.mjs)).
   Per cell, the size signal is **PERCEIVED SIZE = torso MASS**: the
   opaque pixel count AFTER eroding thin extensions (`bodyMass()` in
   [scripts/lib/magick-bbox.mjs](../../../scripts/lib/magick-bbox.mjs)),
   expressed as an equivalent diameter. Wings, tails, fur and
   outstretched limbs erode away, so the metric tracks the creature's
   core regardless of pose — a crouch/lunge/spread-wing frame is NOT
   mis-sized by its appendages. The SAME metric anchors the assembler
   (`perceivedBodyMeasure` in [scripts/assets.mjs](../../../scripts/assets.mjs)),
   so the QC never fights the scaler. (`bbox`/`bodyBbox`/`area` are still
   measured and reported to the LLM, but are NOT the primary size signal.)
   Per group: median perceived size. Flags:
   - `small-body-h` / `large-body-h`: perceived size outside phase-aware
     bounds × group median. Because the metric is pose-invariant the
     bounds are TIGHT every phase (idle 0.90/1.12, locomotion 0.85/1.18,
     combat 0.84/1.20, death 0.82/1.20). Rescale factor =
     `group_median_perceived / cell_perceived`.
   - `small-area` / `large-area`: FALLBACK only — fires when torso mass
     can't be measured (a too-thin pose erodes to nothing). A flat/lying
     pose legitimately has low area and must NOT be flagged.
   - `overflow-w` / `overflow-h`: bbox past `0.92 × cell_dim` (hard
     constraint; forced shrink, bypasses damping).
   **Known limit:** torso mass equalizes the common case but cannot
   distinguish a "puffed"/splayed body (big bbox, normal mass → reads
   large) from a spread-wing crouch (big bbox, normal mass → reads
   fine). That perceptual call is the vision LLM's job (below).
2. **Vision LLM** (`buildSheetEvalPrompt` + codex call) — the
   AUTHORITATIVE size judge. Receives the sheet image + measurements +
   per-group medians + flags + per-phase rules. The prompt tells the
   model to judge size with its EYES, comparing the creature's BODY/torso
   across all frames, IGNORING wing/tail/fur/limb spread; the deterministic
   `body-size` number is a HINT, not authoritative (a puffed body reads
   larger at the same mass). It also sets per-frame VERTICAL anchoring via
   the `airborne` flag on an `override` action: GROUNDED by default —
   including ALL locomotion/movement (creatures move on their legs, even
   a bird), idle, and lying. `airborne: true` for frames off the ground
   with NO foot planted flat: sustained flight / leap apex / dive; a
   WINGED creature mid-strike with wings in an active beat (combat
   contact); or feet OBSCURED by an effect (flame/dust/motes) with no
   visible ground line (do NOT assume a hidden planted foot — if the
   wings are active, read it as airborne). The flow has NO landing phase
   (idle/locomotion/combat/death) — do NOT downgrade a winged strike to
   grounded by calling it a "landing". Returns `rescale` / `flip` /
   `override` / `regen` actions.
3. **Animation-flow LLM pass** (opt-in via `--check-animation-flow`).
   Extracts per-phase 3-cell strips from the assembled sheet, sends
   each strip to codex with phase-specific rules (combat-CONTACT must
   be the most prominent frame; locomotion-PASSING must match strides;
   death-progressive collapse; idle peers must be tightly similar).
   Returns the same action shapes but focused on sequence flow.

**Workflow** (`runSheetQcForUnit` in [scripts/assets-codex-driver.mjs](../../../scripts/assets-codex-driver.mjs)):

```
round = 1
while round ≤ --sheet-qc-max-rounds (default 5):
  result = assets:eval-sheet <unit-sprite> --fallback=always [--check-animation-flow]
  if result.actions empty: ACCEPT, break

  # Oscillation guard: cells whose rescale direction flipped between
  # rounds (1.3× then 0.7×, etc.) are PROMOTED from `rescale` to `regen`
  # — target_fill scales both axes uniformly and can't fit anatomy
  # that's the wrong shape.

  for each action:
    rescale  → override-cell --multiply-target-fill=<factor>   # damped 0.6× (overflow shrinks bypass damping)
    flip     → flip-cell on the relevant group strip
    override → override-cell --target-fill / --padding-px / --direction
    regen    → defer (collected); after all actions, if --auto-regen:
                 spawn codex --only-group=<phase> per affected phase
                 (cap: --auto-regen-max-per-phase, default 2)
  re-run assets:assemble --groups=... [--responsive-cell]
  round += 1
```

Action shape (LLM response):

```json
{
  "actions": [
    { "type": "rescale", "cell": 9, "relative_size": 0.55, "reason": "dominates row" },
    { "type": "flip",    "cell": 6, "reason": "wrong facing" },
    { "type": "override", "cell": 11, "target_fill": 1.2, "reason": "lying pose too small" },
    { "type": "regen",   "cell": 4, "reason": "passing pose doesn't fit stride sequence" }
  ],
  "ok_cells": [0, 1, 2, ...],
  "notes": "free text — discarded after logging"
}
```

`rescale` `relative_size` is the multiplier on the cell's CURRENT
effective `target_fill` (override > template > default 0.92), multiplied,
damped by 0.6× toward 1.0, and clamped to (0, 1.5]. Overflow shrinks
bypass damping (hard constraint).

`flip` at sheet level uses the global cell index (0-11); the driver maps
to (group, in-group-cell) and invokes `assets:flip-cell` on the strip.

`regen` is the only action the driver can't apply in-process. With
`--auto-regen` (default ON), the driver spawns a fresh `codex exec`
session scoped to `--only-group=<phase>` per affected phase, capped at
`--auto-regen-max-per-phase` attempts. Without auto-regen, regen
actions are surfaced as `STUCK:` log lines + aggregated in
`sheet-qc/summary.json#regenStuckCells` for the operator to rerun.

**Codex CLI image input**: the prompt builder probes `codex exec --help`
once and caches the capability at `.tmp/.codex-vision-cap`. If `--image`
or `--attach` is supported it passes the sheet image directly; otherwise
the helper embeds the PNG as a base64 data URL inside the prompt.

**`--responsive-cell`**: ON by default in the driver. Rescale actions
routinely push target_fill above 1.0; without responsive-cell those
poses clip to the existing 96×96 box. With responsive-cell the cell +
sheet dims grow (or shrink — **bidirectional** since v3) to fit. The
floor is the role-default cell dim; cells can't shrink below the role
default. The manifest entry and animset.json `frameSize` update in
lockstep (suppress with `--no-manifest-sync`).

**Non-square cells are valid** (v3 — square-promotion patch reverted).
The hi-Q ↔ runtime uniform-downscale invariant only requires
`ratio_w == ratio_h` and both integer (e.g. runtime 128×96 + hi-Q
256×192 → ratios 2× / 2× = valid). Allowing non-square growth means
wide poses (combat-contact strike, lying death) can extend horizontally
without forcing the cell taller — tall peers don't lose proportional
fill.

**Scale anchors on role-default hi-Q cellMin** when `--responsive-cell`
is on (v3). The pose-normalization scale is computed as
`target_fill × ROLE_DEFAULT_HIQ_CELLMIN / source_max_axis`, NOT
`target_fill × CURRENT_GROWN_CELLMIN / source_max_axis`. Without this
anchor, `target_fill > 1` is an infinite cell-growth escalator —
each assemble call sees the previous grown cell, projects a bigger
bbox against it, grows more. With the anchor: tf=1.06 + role 192
always projects to 204 hi-Q ≈ 112 runtime; cell stabilizes on the
next call.

**`--body-anchor`** (v4, auto-on when `--responsive-cell` is set;
opt-out via `--no-body-anchor`). Per-cell composite anchors on the
**body-bbox center** (post-erosion) instead of bbox center. Without
this, bbox-width variance between frames (e.g. idle frame 0 width=66
vs frame 1 width=70) shifts the character horizontally by half the
delta — a 1-8 px "wobble" during animation playback, very noticeable.
With body-anchor, the character body stays at a fixed cell-x across
all frames; only extended limbs/weapons move. Implementation: split
the per-cell magick chain into prescale → measure-body → composite-at-
offset (two magick spawns per cell instead of one — small CPU cost,
big visual win).

**Tests that assert on sheet/cell dims** must read live values via
`readSpriteDims(assetId)` (in
[scripts/__tests__/assets.test.mjs](../../../scripts/__tests__/assets.test.mjs))
rather than hardcoding the role default. Cells grow/shrink in response
to per-cell `target_fill` overrides; fixtures that hard-code 96×96 or
576×480 will break the first time responsive-cell mutates the live
ash_scout manifest.

**Opt-outs / tuning**:
- `--skip-sheet-qc` — disable the whole sheet-QC layer.
- `--sheet-qc-max-rounds=<N>` (default 5) — convergence cap.
- `--sheet-qc-fallback=heuristic|none|always` (default `always`) — how
  the heuristic interacts with the vision result. `always` unions both
  (vision wins on overlapping cells, heuristic fills the gaps).
- `--auto-regen` / `--no-auto-regen` (default ON) — whether to spawn
  codex on `regen` actions.
- `--auto-regen-max-per-phase=<N>` (default 2) — cap to avoid runaway
  codex spend on a phase that keeps regenerating to a bad result.

**Manual invocation**:

```bash
# 1. Inspect actions the vision model would recommend (without applying).
node scripts/assets.mjs eval-sheet unit:<slug>:sprite \
  --sheet=resources/packs/<pack>/assets/sprites/<unit>.png \
  --json

# 2. Apply a single rescale by hand (e.g. shrink cell 9 to 55% of current).
node scripts/assets.mjs override-cell unit:<slug>:sprite \
  --cell=9 --multiply-target-fill=0.55

# 3. Re-assemble with responsive cell to absorb any over-sized poses.
node scripts/assets.mjs assemble unit:<slug>:sprite \
  --groups=1=…,2=…,3=…,4=… --responsive-cell
```

**Debug bundle**: two levels of artifacts per unit, both under
`.tmp/<date>/<unit>/sprite/debug/`.

1. **Per-round sheet-qc bundle** at `sheet-qc/round-<N>/` (written by
   the driver's `runSheetQcForUnit`):
   - `sheet-before.png` — final sprite at the start of this round.
   - `overrides-before.json` — `_painted_cells_overrides` + `_dim` /
     `_cell_dim` snapshot before any action.
   - `eval-sheet-cli-result.json` — status + stdout/stderr tails of
     the `assets:eval-sheet` subprocess.
   - `eval-sheet-result.json` — eval-sheet's parsed output (actions
     + measurements + ok_cells).
   - `actions.json` — the actions the vision model returned (clean
     copy, what got applied).
   - `action-results.json` — per-action spawn outcome: status +
     stdout/stderr tails for every `override-cell` / `flip-cell` /
     `assemble` call. **First place to look when an action didn't
     produce the expected change.**
   - `overrides-after.json` — manifest snapshot after the actions
     applied. Diff against `overrides-before.json` to see what
     `target_fill` / `cell_padding_px` / `direction` changed.
   - `assemble-result.json` — re-assemble subprocess outcome (status +
     tails). On non-zero exit, full output also lands in
     `assemble-stdout.txt` + `assemble-stderr.txt`.
   - `sheet-after.png` — sprite after the re-assemble (only on
     success). Visual diff against `sheet-before.png` shows what the
     round actually changed.
   - `round-log.json` — terse round summary (outcome:
     `accepted | applied | assemble-failed | eval-sheet-crash`,
     action count, duration).
2. **Per-unit sheet-qc summary** at `sheet-qc/summary.json` aggregates
   every round (outcomes, action counts, final state). One file an
   operator reads first when investigating a unit.
3. **Per-unit consolidated qc-summary** at `qc-summary.json` ties
   together per-group QC (`runQcForUnit`) + sheet QC (`runSheetQcForUnit`)
   in ONE file — accepted groups, sheet-QC summary path, debug-bundle
   hints. This is the entry point for "what happened on this unit?"
4. **Per-group QC bundle** at `qc-loop-<group>-<ts>/` (written by
   `runQcLoop`):
   - `attempt-N-diag.json` — eval-animation diagnostic
   - `attempt-N-strip.png` — strip seen that attempt
   - `attempt-N-action-results.json` — per-action spawn outcome
     (flip / override / regen — status + stdout/stderr tails)
   - `qc-loop-log.json` — full attempt-by-attempt log including
     spawn details for failed actions
5. **Legacy per-call eval-sheet bundle** at `sheet-eval-round-<N>/`
   (written by `assets:eval-sheet` directly) still emits its
   prompt/snapshot/response artifacts; the new `sheet-qc/round-<N>/`
   directory is the driver-level wrapper that adds the before/after
   sheets + action results + manifest snapshots.

## 5.7. Dynamic chroma selection (auto-chroma swap loop)

After each unit's reference image is generated, the driver runs an
**auto-chroma loop** that detects when the chosen chroma color (e.g.
green) collides with the creature's body palette (e.g. auroral_hound's
teal pelt — green chroma-key eats teal highlights, leaving holes in
the silhouette). The loop swaps to a safer chroma and re-runs the unit.

### How it picks

1. **Deterministic pre-pick** at `assets:prompt` time (cheap, no LLM):
   - `extractHexColorsFromPrompt` scans the prompt for body / accessory
     / signature hex codes (palette primary + secondary + free-text
     subject blocks).
   - `pickChromaProfile` does maximin distance scoring vs the three
     profiles in [`scripts/seed-sprite-template.mjs#CHROMA_PROFILES`](../../../scripts/seed-sprite-template.mjs):
     `max over profiles of min RGB-distance over body colors`.
   - Tie-break to the manifest's `_chroma` within `tieEpsilon=15` RGB.
   - When the winner's min-distance is `< SAFE_THRESHOLD=200`, the
     prompt emits a `# Chroma safety: borderline — driver will run
     empirical re-check on the generated reference` comment so the
     operator (and the codex driver) know to run the empirical
     re-check after generation.

2. **Empirical re-check** at the driver level, runs in
   `runChromaAutoSwap` after the reference image lands:
   - **Measures the RAW pre-key reference `$UNIT_WORK/reference/raw.png`
     (rawMode), NOT the post-key `reference-alpha.png` (2026-05-30
     fix).** Reading the post-key cutout was a BLIND SPOT: the casualty
     pixels the chroma-key over-extracted (e.g. teal/azure fur adjacent
     to green) are ALREADY transparent there, so the current chroma's
     `collisionPx` always read 0 → the loop never swapped (the
     "transparent head" defect). On the RAW image those casualties are
     still opaque, so the over-extraction is visible. In rawMode the
     solid chroma fill is excluded by COLOR (within
     `backgroundExcludeRadius=32` of the chroma hex) to define the body;
     legacy alpha-mode (alpha > 50%) is the fallback when no raw exists.
   - `empiricalRecheck` counts body pixels within `tolerance=80` RGB of
     each candidate chroma.
   - Unsafe gate: **absolute** — `collisionPx > 500` AND
     `fraction > 0.02`. The **relative** gate (`relImprovementFactor=0.5`
     in the lib) is **DISABLED at the driver level
     (`relImprovementFactor:0`, 2026-05-31)**: it compared an ALTERNATIVE
     chroma on an image generated with the CURRENT chroma, where the
     dominant signal is chroma BLEED (present only for the current
     colour) — so an alternative always read ~0px and the loop
     ping-ponged green→magenta→green, burning a codex regen per hop and
     often landing back on the original colliding colour. Sub-2%
     "transparent head" casualties are now repaired by the assembler's
     interior-hole fill (see the `assets:assemble` row) instead of chased
     by a swap. `suggested` = the lowest-collision profile.

3. **Swap + retry** (cap: `--auto-chroma-max-swaps=2`):
   - **Oscillation guard (2026-05-31):** the driver NEVER swaps to a
     chroma already tried this unit (tracked in the sidecar's `tried`
     list). Each swap regenerates the reference and the recheck measures
     that fresh (bled) image, so re-trying an abandoned colour just
     restarts the bounce — when the only suggestion is one already tried,
     keep the current chroma and let the interior-hole fill repair any
     residual.
   - Write `$UNIT_WORK/chroma.json` sidecar `{ chosen, reason,
     swap_count, candidate_scores, tried }`.
   - `assets reset` every ledger entry for the unit's visuals
     (reference + sprite + sprite:hiq + portrait + icon + animset).
   - Re-spawn the codex session. The driver passes `chromaOverride`
     into `buildPerUnitPrompt`, which embeds the new chroma value
     verbatim into the seed-template invocation (`--chroma=magenta`)
     and adds an explicit `IGNORE the Chroma profile: line in
     prompt.txt` instruction so codex uses the override.
   - On the 3rd attempt (swap budget exhausted) the loop accepts the
     current reference + logs `[chroma] giving up — best-of-3`.

### Sidecar precedence

`scripts/lib/chroma-sidecar.mjs#resolveChromaForAsset` looks up the
chroma in this order:

1. `<unit-work>/chroma.json` (sidecar — auto-chroma swap result)
2. `asset._chroma` (per-asset manifest field)
3. `pack._defaults._chroma` (pack-level default)
4. `"green"` (ultimate fallback)

The sidecar is per-run scratch in `.tmp/<date>/<slug>/`. To persist a
chroma resolution back into the manifest, run `assets:resolve-chroma
unit:<slug>:sprite --chroma=<name> --reason=<text> --persist-chroma`.

### Opt-outs / tuning (driver flags)

- `--no-auto-chroma` — disable the loop entirely. Sessions run with
  whatever chroma the manifest specifies.
- `--auto-chroma-max-swaps=<n>` — cap swap attempts per unit
  (default: 2).

### Debug bundle

The swap log is stashed in the per-unit outcome
(`outcomes[].chromaSwaps`) and surfaced in
`run-summary.json#outcomes[].chromaSwaps`. Each swap records:
`{ swapped, newChroma, swapCount, reason, scoreboard: {green:..., magenta:..., blue:...} }`.

## 6. Hard prohibitions

**A. CLI-only AI access. No HTTP API calls, no Python image-gen
fallback.** Every AI tool in this loop — image generation AND vision
evaluation — runs as a CLI subprocess (`codex exec`, `claude -p`,
`gemini -p`, future `opencode -p`). Direct API calls (HTTP to
`api.openai.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`,
etc.) are forbidden. `scripts/image_gen.py`, `gpt-image-2`,
`gpt-image-1.5`, `generate-batch`, and any backend that opens a raw
HTTP connection to a provider endpoint are out of scope — even for
transparent-background, multi-variant, or specific-pixel-dimension
requests.

Rationale: CLI subprocesses respect per-tool auth (`codex login`,
`claude login`, `gcloud auth`), inherit their own quota / rate-limit
handling, and stay consistent with the operator's local agent
environment. Adding an HTTP backend means another API-key surface to
manage and another integration to maintain.

If the built-in `image_gen` tool inside the Codex session fails for
a specific asset, log `FAIL: <id> — built-in image_gen failed` and
move on to the next asset. Do not downgrade to a Python HTTP client.
Do not ask the user for `OPENAI_API_KEY` — the CLI tools handle auth
on their own.

New evaluator backends must wrap a CLI (see `scripts/lib/evaluator/`
for the existing claude/codex/gemini/heuristic shape). An "HTTP API
backend" PR is automatically out of scope under this rule.

**B. Never edit the manifest or the progress ledger.**
[`mvp-asset-deliverables.json`](../../../docs/planning/mvp-asset-deliverables.json)
is read-only outside the sanctioned write paths. The ledger
[`mvp-asset-progress.json`](../../../docs/planning/mvp-asset-progress.json)
is updated exclusively via `npm run assets:done <id>`. Hand-editing
either file desyncs the loop's view of pending work from reality.

**Sanctioned manifest-write paths** (the ONLY commands allowed to
mutate `mvp-asset-deliverables.json` mid-run, all using the same
read→mutate→atomic-rewrite pattern):

- `assets:override-cell <id> --cell=<i> [--target-fill | --multiply-target-fill | --padding-px | --direction]`
- `assets:override-cell <id> --cell=<i> --clear` / `assets:override-cell <id> --clear-all` (drops one / all per-cell overrides — the sanctioned recovery from runaway `target_fill` pollution)
- `assets:resolve-chroma <id> --chroma=<name> [--persist-chroma]` (with `--persist-chroma` only)
- `assets:assemble <id> --responsive-cell` (syncs `_dim` / `_cell_dim` when cell grows/shrinks; suppress with `--no-manifest-sync`)

**C. Never edit scripts from this skill.**
`scripts/assets.mjs`, `scripts/pick-poses.mjs`,
`scripts/seed-sprite-template.mjs`, `package.json`, and
`content-schema/schemas/` are read-only inside this skill. If the loop
needs a behavioral change, that's a separate task — write a
[`tasks/`](../../../tasks/) file or open a discussion, do not patch the
script mid-run.

**D. All asset writes confined to `resources/packs/<pack>/`.**
Every final binary lands under the resolved `TARGET` derived from
`entry.json`'s `_pack` + `.path`. Never write final assets into
`.tmp/`, `~/`, or any other location. Scratch files (`$ASSET_WORK/`)
are fine; final destinations must match the manifest.

**E. 4 groups, single-shot per group, hi-Q before runtime.** See § 4.
- 4 `image_gen` calls per sprite, one per animation phase (idle,
  locomotion, combat, death). 3 poses per call.
- No K=2 candidate-and-pick step. If a group is bad, regenerate that
  group only — never short-circuit to 3 groups or merge two phases
  into one call.
- `assets:assemble` always emits the hi-Q master FIRST, then the
  runtime sheet as a downscale. The hi-Q lives at `<slug>-hiq.png`
  and is committed to the pack — it's the source of truth for any
  future portrait / icon re-derivation.
- Mark hi-Q done in the ledger after the runtime sprite and before
  the animset (3 sequential `assets:done` calls per sprite).

The legacy K=2 mode (`--candidates-a / --candidates-b`) is still
supported in `assets:assemble` for backward compat / debugging the
old generated assets — but **do not generate new content with it**.
Re-runs of pre-2026-05-20 sprites count as "legacy reassembly" and
should be flagged in the report.

**F. Sequential `assets:done` only.** See § 5 step 14. Parallel ledger
writes silently drop entries.

**G. `--cell-mode=deterministic` is the default for assembled
sprites.** The seeded-preserve workflow keeps each strip's 6 cells at
fixed x-coordinates (cell N at x ∈ `[N×362, (N+1)×362)`).
Deterministic crop eliminates the "blob assigned to wrong cell"
failure mode that the heuristic mode had. Use heuristic only when
you know the input strips are not seeded-preserve.

**H. Do not pass `--strict` to `assets:assemble` on the first call.**
The synthetic strip is already gutter-padded; the picker is
intentionally forgiving about edge-touching source poses. `--strict`
re-enables `CLIP_CELL` against the synthetic strip and forces regens
that the picker would otherwise handle cleanly. The only failure mode
that warrants regen is `bands N: no pose blob detected`.

**I. The identity reference is one per unit, not per asset.** Build
`$UNIT_REFERENCE` once (step 2b) and reuse it for sprite, portrait,
and icon. Regenerating per asset is the cause of the "three close
variants" drift the seeded-reference flow was introduced to fix.
The chroma-key profile is also one per unit, not one per asset — if
the sprite needs blue chroma (glow-emitting unit, rule (b) in the
palette-conflict table), the portrait and icon for that same unit
use the same blue profile. Mixing chromas across a unit's asset
family produces inconsistent alpha-fringe behavior at composite
time and breaks the identity hold.

**J. Restricted files.** The loop treats the asset manifest, the
progress ledger, and every script in `scripts/` as read-only —
policy-level, enforced by this skill and by
[CLAUDE.md](../../../CLAUDE.md) ("Read-only on `scripts/`,
`package.json`, `content-schema/schemas/`,
`docs/planning/mvp-asset-deliverables.json`"). The deny-list at
[`.agents/settings.json#permissions.deny`](../../settings.json) and
[`.agents/codex.config.toml`](../../codex.config.toml) backs this up
only for a subset (notably `tasks/task-status.json` and the
mutation-gate scripts); these asset files are honor-system at the
tool layer today. The loop never edits them anyway; surface a
proposed diff to the owner first.

## 7. Failure modes & responses

| Symptom | Likely cause | Response |
|---|---|---|
| `assets:next` returns empty | Bucket drained | Move to next bucket: image → sprite → tile → atlas. All four empty = run complete. |
| `assets:validate` exit 1 on dims | `sips` resize wrong / wrong role table row | Re-derive `TARGET_W`/`TARGET_H` from the role table; `map-object` and `ui-edge` read `_dim` from `entry.json`. |
| `assets:validate` exit 1 on alpha | Forgot chroma-key removal or applied it to an alpha-FORBIDDEN role | Re-check role's alpha policy: `hex-tile`, `town-panorama`, `screen-backdrop` are opaque. |
| Chroma fringe remains after `remove_chroma_key.py` | Soft-matte threshold too lenient | Retry once with `--edge-contract 1`; if still bad, switch chroma color (palette overlap). |
| Chroma color (green / magenta / blue) painted as glow / aura / flame onto the character | Subject is glow-emitting and shares semantics with the chroma color — the AI treats the bright chroma field as lighting and extends the unit's magical signature in that color | Switch chroma per rule (b) in the planning doc's palette-conflict section. Most often: glow-emitting unit on green → use blue. Re-seed template, re-generate both strips. The strip-prompt's STRICT CONTAINMENT rule (6) ("CHROMA IS A MARKER, NOT LIGHTING") should also be present — verify it survived any prompt edits. |
| Character interior gutted after chroma-key (body stripped, only silhouette outline survives) | The AI painted chroma color onto the character (e.g., chroma-green ember veins on a green-profile sprite). The chroma-key step removes those pixels as background, leaving holes. | In the v4 chroma-tinted frame flow there is NO flatten step, so chroma-key is the only place character pixels can be lost. The fix is at the PROMPT level: enforce the COLOR GUARD clause in the driver prompt — character ember/glow/accent pixels must use palette colors (ember-orange, pyre-red, etc.), never the chroma color. Verify the agent's image_gen call includes the COLOR GUARD append. |
| `[FAIL] REGEN group N: frame guides leaked through chroma-key` (validate-group-bbox emits `frame-leak`) | The AI substituted the seed-template's chroma-tinted cell guide rectangles with neutral gray (the chroma-key step removes the original green but cannot touch gray). Or the chroma-key `--soft-matte` halo wraps the cell perimeter. Either way the result is a visible gray rectangle around each cell that would flash on every animation frame. | **Try declean FIRST** (no fresh image_gen call): `node scripts/declean-frame-leak.mjs --in=<strip> --in-place --cells=3`. Re-run the validator. If declean recovers the strip → done. If the validator still fails (real character clipping at the boundary), regen the group. The driver runs declean automatically post-chroma-key when `--auto-declean-frames` is ON (default). The v5 seed-template uses **dashed** frame guides (12-px on, 6-px off) which the AI is less likely to substitute with a solid neutral fill. |
| `assets:assemble` exit 1 with `bands N: no pose blob detected` | Pose missing or two poses merged | Regenerate the affected strip ONLY with the retry prompt; the other strip stays. Up to 3 attempts. |
| `assets:assemble` exit 0 with `[INFO] N cell(s) had edge-touching source poses` | Informational — synthetic strip already gutter-padded | Continue. Do not regen. |
| Contact-sheet green winner has wrong pose / identity drift / garbled limbs | AI drifted on that attempt | Write `rejections.json` (`"N-K"` to swap to other attempt, or `"N"` to fall back); re-assemble. |
| 3 strict-mode failures on same unit | Genuinely stuck | Log `STUCK: <id>`, leave assembled sheet for manual review, move on. |
| 5 consecutive FAILs across the run | Structural problem (missing `magick`, bad `sips` flags, env drift) | Halt, report, ask the user. Do not keep burning calls. |

## 8. Reporting

Every 10 assets:

```
npm run --silent assets:status | head -1
```

At loop exit:

- total processed
- count OK
- count FAIL (with ids)
- count STUCK (with ids)
- elapsed time

## 9. Three ways to invoke the loop

| Mode | When to use | How |
|---|---|---|
| **Driver mode (recommended)** | Unattended batch generation of a roster (10+ units). One fresh Codex session per UNIT — see § 11. | `npm run assets:codex-loop` |
| **Paste mode** | Ad-hoc work on a small set of ids; one long Codex session. The original flow in [`docs/planning/codex-asset-generation-loop.md`](../../../docs/planning/codex-asset-generation-loop.md). | Paste the loop block into a Codex chat. |
| **Supervisor mode (Claude Code)** | Debugging a stuck asset; reviewing contact sheets; writing `rejections.json`; preparing the prompt for hand-off. | This skill, driven from Claude Code. |

Claude Code has no built-in `image_gen` tool — the image bytes
themselves must come from Codex (or another agent with the
built-in). When the user asks Claude Code to "generate" an image,
say so explicitly: "I can drive the workflow, post-process, and
review, but the `image_gen` calls themselves need to run in Codex —
I'll prepare the prompt and scratch folder for hand-off, OR you can
run `npm run assets:codex-loop` and I'll watch the logs."

## 10. Driver mode — `npm run assets:codex-loop`

[`scripts/assets-codex-driver.mjs`](../../../scripts/assets-codex-driver.mjs)
spawns **one fresh `codex exec` session per UNIT**, drains that
unit's pending visuals (sprite + portrait + icon — animset is
auto-done by `assets:assemble`), then exits and spawns a fresh
session for the next unit. The fresh-session-per-unit pattern exists
to defeat the context-bleed failure mode where a long-running Codex
session starts emitting `image_gen` output unrelated to the current
sprite prompt after several successful units.

### Why per-unit, not per-asset

All three unit roles (sprite, portrait, icon) share `$UNIT_REFERENCE`
— the canonical creature reference built in step 2b of the planning
doc. Splitting roles across sessions loses that shared anchor and
brings back the "three close variants" drift the seeded-reference
flow was built to fix. So: one session per *unit*, not per *id*.

### Common invocations

```
# drain everything, all packs
npm run assets:codex-loop

# only one unit (debugging)
npm run assets:codex-loop -- --unit ash_hound

# dry-run: print the queue + first prompt, don't spawn codex
npm run assets:codex-loop -- --dry-run

# cap a run to N units (e.g. overnight)
npm run assets:codex-loop -- --max 5

# restrict to a pack
npm run assets:codex-loop -- --pack emberwild_faction
```

### Flag cheatsheet

| Flag | Default | Purpose |
|---|---|---|
| `--unit <slug>` | none | Process only this slug. |
| `--pack <id>` | all | Restrict to one pack. |
| `--max <n>` | none | Cap units processed this run. |
| `--timeout <s>` | 2400 | Per-unit session timeout (40 min — sprite + portrait + icon + buffer). |
| `--max-images-per-unit <n>` | 12 | Kill the session if Codex calls `image_gen` more than N times. Expected ~6 (reference + 4 strip attempts + portrait + icon). |
| `--max-consecutive-failures <n>` | 3 | Circuit breaker — halt after N consecutive units that land zero new ledger entries. |
| `--sandbox <mode>` | `workspace-write` | Codex `-s` value. |
| `--bypass-approvals` | off | Pass `--dangerously-bypass-approvals-and-sandbox` to Codex (only if `workspace-write` still prompts in your setup). |
| `--dry-run` | off | List units, render the first prompt, exit without spawning. |
| `--skip-qc` | off | Disable per-group heuristic QC (eval-animation + flip/override loop). |
| `--skip-sheet-qc` | off | Disable post-assembly sheet-QC (heuristic + vision LLM + animation-flow). |
| `--sheet-qc-max-rounds <N>` | 5 | Convergence cap for the sheet-QC loop. |
| `--sheet-qc-fallback <mode>` | `always` | `heuristic` (fallback only) / `none` (vision-only) / `always` (union vision + heuristic; vision wins on overlaps). |
| `--no-check-animation-flow` | off | Skip the per-phase animation-flow LLM pass inside eval-sheet (animation-flow is ON by default in the driver). |
| `--no-responsive-cell` | off | Force fixed cell dims during sheet-QC reassemblies (responsive-cell is ON by default; without it, target_fill > 1 will clip). |
| `--no-auto-regen` | off | Don't auto-spawn `codex --only-group=<phase>` on `regen` actions; surface them as STUCK log lines only (auto-regen is ON by default). |
| `--auto-regen-max-per-phase <N>` | 2 | Cap per-phase regen attempts to bound codex spend. |
| `--only-group <phase>` | none | (Used internally by auto-regen.) Restrict codex to one phase: `idle\|locomotion\|combat\|death`. Operators can pass it directly to redo a single strip. |
| `--evaluator-agent <agent>` | `claude` | Default backend for ALL vision-LLM eval calls (sheet-QC, animation-flow, chroma re-check). One of `claude\|codex\|gemini\|opencode\|heuristic`. **All backends are CLI-only.** Falls back through the chain (e.g. `claude → codex → gemini → heuristic`) if the CLI isn't available. |
| `--evaluator-model <model>` | per-agent default | Model alias. claude: `opus\|sonnet\|haiku` (default `opus-4-7`). gemini: `pro\|flash\|flash-lite` (default `2.5-pro`). codex: n/a. |
| `--sheet-qc-agent <agent>` | (uses `--evaluator-agent`) | Per-site override for the sheet-QC eval call. |
| `--anim-flow-agent <agent>` | (uses `--evaluator-agent`) | Per-site override for the animation-flow eval call. |
| `--chroma-eval-agent <agent>` | (uses `--evaluator-agent`) | Per-site override for the chroma re-check call (currently the heuristic backend is always used for the deterministic collision count; this flag is reserved for the optional Claude tier). |
| `--claude-bin <path>` | `claude` on PATH | Override the claude binary location. |
| `--gemini-bin <path>` | `gemini` on PATH | Override the gemini binary location. |
| `--opencode-bin <path>` | `opencode` on PATH | Override the opencode binary location (stub backend; not used until OpenCode CLI integration lands). |
| `--no-auto-chroma` | off | Disable the post-reference chroma collision check + auto-swap loop (see § 5.7). |
| `--auto-chroma-max-swaps <n>` | 2 | Cap chroma swap attempts per unit. After this many swaps the loop accepts the best-of-N reference and proceeds. |

### Pre-flight checklist

- `codex --version` works and `codex login status` reports
  "Logged in using ChatGPT" (subscription quota; no per-call $).
- The user's `~/.codex/config.toml` marks this project
  `trust_level = "trusted"` so `-s workspace-write` auto-approves
  writes without prompting. Otherwise add `--bypass-approvals`.
- `magick -version`, `sips -h`, `jq --version` all succeed (post-
  process tools the per-unit session calls).

### What the driver does NOT do

- It does not generate images itself. The driver is a process
  supervisor; `image_gen` runs inside the child Codex session.
- It does not edit the manifest, the progress ledger, or any script
  under `scripts/`. The ledger is the source of truth — the driver
  reads it before/after each session to decide success.
- It does not retry a unit. If Codex exits with zero new ledger
  entries for a unit, the driver records it as `NO_PROGRESS` and
  moves on (circuit breaker fires after 3 in a row).
- It does not handle non-unit assets (hex-tile, ui-button, etc.).
  Those still use paste mode in Codex, or run one-off through the
  legacy `assets:next` / `assets:show` / `assets:prompt` flow.

### Logs and scratch

Every run writes to `.tmp/codex-driver/<ISO-timestamp>/`:

```
.tmp/codex-driver/2026-05-19T…/
├── run-summary.json              # full outcome JSON for the whole run
├── ash_hound/
│   ├── prompt.txt                # the per-unit prompt fed to codex stdin
│   ├── session.jsonl             # raw codex --json event stream
│   └── last-message.txt          # codex agent's final message
├── pyre_hound/…
```

The session log is verbatim JSONL from `codex exec --json`. Useful
event types to grep: `image_generation_call`, `image_generation_end`,
`function_call`, `agent_message`, `task_complete`. The driver counts
these and surfaces them in `run-summary.json#outcomes[].session`.

## 11. Quick checklist before declaring a run done

- [ ] All four buckets (`image`, `sprite`, `tile`, `atlas`) report
      empty from `assets:next --id-only`.
- [ ] `assets:status` shows the expected `done`/`pending` split.
- [ ] No `STUCK:` asset is silently left as the last assembled sheet
      without surfacing it in the final report.
- [ ] Every sprite that landed also has its `animset` marked done
      (the two SEQUENTIAL `assets:done` calls in § 5 step 14).
- [ ] No final binaries outside `resources/packs/<pack>/`.
- [ ] No edits to `mvp-asset-deliverables.json`,
      `mvp-asset-progress.json`, `scripts/`, `package.json`, or any
      restricted file on the deny-list.
