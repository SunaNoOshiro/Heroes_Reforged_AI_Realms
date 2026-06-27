# Asset pipeline — new-approach creature generation

The creature **image generation** for the asset pipeline is produced by
the new-approach template-transfer generator, committed under
[`scripts/asset-pipeline/`](../../scripts/asset-pipeline/). It replaces the codex
4-group / 3-poses-per-call generation method for full creature
animation sets, while the existing pipeline's **assembly, manifest,
ledger, schema, and CI contracts are kept unchanged** — the new
generator feeds them through one adapter.

## Generate a whole pack (the canonical command)

```
npm run assets:generate-pack -- --pack emberwild_faction
```

> **Committed, ships with the repo.** The generator —
> [`scripts/asset-pipeline/`](../../scripts/asset-pipeline/) — is
> version-controlled: its `scripts/`, pose **templates** (`images/base`,
> `images/final/*_8_frame_row.png`) and `prompts/` are committed, so a fresh
> clone can generate (given Codex `image_gen`, plus python `numpy/scipy/PIL`
> and ImageMagick). Only the per-creature **scratch** it produces
> (`creatures/`, `export/`, `reports/`, previews) is git-ignored — safe to
> delete to reclaim space; a full regeneration recreates it. The game consumes
> the committed pack files (`resources/packs/`), never the generator or scratch.

This is THE pack-generation driver
([`scripts/assets-generate-pack.mjs`](../../scripts/assets-generate-pack.mjs)),
superseding the codex 4-group loop (`assets:codex-loop` /
`scripts/assets-codex-driver.mjs`). For every pending creature in the
pack (a `unit:<id>:sprite` deliverable not yet in the ledger) it:

1. synthesizes `scripts/asset-pipeline/creatures/<slug>/description.md` from
   the manifest's `_subject` / `_desc` (kept if already present),
2. runs the generation
   (`scripts/asset-pipeline/scripts/run_creature_pipeline.sh`),
3. transcodes to pack format (`to_pack.py`),
4. `assets:validate`s the 4 ids and, on pass, `assets:done`s them.

Flags: `--unit <id>` (one unit), `--limit <n>`, `--dry-run` (plan +
write descriptions only), `--no-generate` (re-transcode an existing
export), `--force-generate`, `--chroma <green|magenta>`. Generation is
resumable — a unit whose `export/` already exists is not re-generated
unless `--force-generate`.

The steps below describe the per-creature mechanics the driver runs.

## Why

The 4-group codex flow generates each animation phase as an
independent image, so anatomy/scale drift between phases and detail
re-randomizes per frame. The new-approach pipeline generates a creature from
one reference + per-animation rows on a common, scale-normalized creature
size, giving cleaner identity and smoother 8-frame animations for ~6
image generations per creature. See
[`scripts/asset-pipeline/README.md`](../../scripts/asset-pipeline/README.md).

## Corrections (deterministic, every generation)

The pipeline stages carry the recurring-defect corrections, applied on every
generation (and re-runnable from existing scratch rows with no `image_gen`):

- `normalize_scale.py` — torso-mass per-frame sizing, natural-collapse death
  (tunable via `NORM_DEATH_MODE` / `NORM_DEATH_CAP`), and height-equalize to
  rein in tall-pose outliers.
- `to_pack.py` (final pack authority, so it owns the last-word guards) —
  **death-speck hold-previous repair** (`DEATH_MIN_FRAC`): a death frame whose
  opaque area drops below the row's valid-frame median (a generator/chroma
  speck that would blink the creature out mid-collapse) is replaced by a copy
  of the nearest valid frame; **action-frame height coherence**
  (`ACTION_TALL_TOL` / `ACTION_SHORT_FLOOR`): a hit-recoil taller than the
  phase median is reined in, and a frame both short *and* narrow is lifted —
  but a short-but-wide horizontal lunge is left alone (not an undersize);
  **death rear-up cap** (`DEATH_TALL_RATIO`): a thin-limbed death rear-up
  (branches/antlers thrown up) whose bbox runs taller than 1.25× the idle
  median is the TALLEST frame and would set the whole-sheet scale, squashing
  every standing frame (sporepod's 1.74× rear-up left idle filling only 53% of
  the cell) — so it is capped, and the living creature fills the cell; plus
  `PAD_FRAC` top headroom so the tallest rear-up/recoil frame never kisses the
  cell edge. These run on the resampled six frames, so a re-pack from existing
  scratch rows fixes a shipped sheet with no `image_gen`.
- `chroma_key.py` — chroma-type-aware spill despill (magenta full-body;
  green/blue edge-only so foliage is preserved) + interior hole-fill.
- `slice_row.py` — edge-bleed sweep on the valley-cut fallback.
- `generate_creature_row.sh` — hit-recoil directive.

Two residual defects need a Codex `image_gen` regen, not post-processing
(hit-looks-like-attack, a few baked-in cuts) — see
[`scripts/asset-pipeline/REGEN_HIT_AND_BLEED.md`](../../scripts/asset-pipeline/REGEN_HIT_AND_BLEED.md).

## Flow (per creature)

```
# 1. generate — template transfer (≈6 image_gen calls)
#    needs scripts/asset-pipeline/creatures/<slug>/description.md
scripts/asset-pipeline/scripts/run_creature_pipeline.sh <slug>

# 2. transcode export -> pack format (the integration adapter).
#    Run directly like the other asset-pipeline python tools — NOT as an
#    npm script (a python3 binary in package.json trips validate:dead-code).
python3 scripts/asset-pipeline/scripts/to_pack.py <slug> --unit <unit_id> --pack <pack_id>

# 3. verify against the contracts (per-asset + CI gates)
npm run assets:validate -- unit:<unit_id>:sprite      # + reference/hiq/animset
npm run validate                                      # full CI aggregate

# 4. ledger them done
npm run assets:done -- unit:<unit_id>:reference
npm run assets:done -- unit:<unit_id>:sprite
npm run assets:done -- unit:<unit_id>:sprite:hiq
npm run assets:done -- unit:<unit_id>:animset
```

## What the adapter (`scripts/asset-pipeline/scripts/to_pack.py`) produces

Per creature, under `resources/packs/<pack>/`, all contract-conforming:

| Output | Detail |
|---|---|
| `assets/sprites/<slug>.png` | runtime sprite sheet, **6 cols × 5 rows** (the creature-sprite role grid), one animation per row, 6 frames/row (8 source frames resampled to 6), uniform cell, one global creature scale, shared bottom baseline |
| `assets/sprites/<slug>-hiq.png` | hi-Q master, cell exactly **2×** the runtime cell (uniform-downscale invariant) |
| `assets/references/<slug>.png` | 1024×1024 transparent unit-reference |
| `animations/<slug>.anim.json` | schema-valid: `frameSize`, `anchor`, flat row-major frame-index sequences (idle/move/attack/hit/death), per-sequence fps/loop, a `damage` event on the attack contact frame |
| 4 manifest rows | `unit:<unit>:reference / :sprite / :sprite:hiq / :animset` appended to `mvp-asset-deliverables.json` with `_role`/`_dim`/`_cell_dim`/`_frames`, `sha256` = 64-zero placeholder |

Contracts kept: stable IDs (cross-refs by id, never path); single
uniform-grid sheet; hi-Q `_cell_dim` exactly 2× runtime; row-major flat
indices; `frameSize` = cell dim; bottom-center anchor. Gated green by
`assets:validate` (dims/alpha/format/hi-Q-downscale), `validate:contracts`
(animation schema), `validate:animation-budgets`, and the full
`npm run validate` aggregate.

## Proof unit

`unit:shroom_mutant` (the mutant-mushroom shaman) was generated and
imported end to end: runtime sheet 1104×720 (cell 184×144), hi-Q
2208×1440 (cell 368×288), reference 1024×1024, a 30-frame 5-sequence
animset. `npm run validate` passes (exit 0), and slicing the pack sheet
by the `.anim.json` indices the way the loader does reproduces all five
animations correctly.

## Gaps (still on the existing flow / TODO)

**Portrait** (256×256) and **icon** (64×64) are now DERIVED from the
generated reference by the adapter (a head/upper-body crop and a
downscaled silhouette — no extra generation), so each unit gets the
full set: reference, sprite, sprite:hiq, portrait, icon, animset.

The only remaining gap is **audio** (sound bank + 4 SFX) — that can't
come from a static image and needs separate sound generation. (The
generator + corrections now ship committed under `scripts/asset-pipeline/`.)
