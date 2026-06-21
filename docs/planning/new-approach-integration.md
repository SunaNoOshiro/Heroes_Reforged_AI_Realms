# `.new_approach` generation, integrated into the asset pipeline

The creature **image generation** for the asset pipeline is produced by
the `.new_approach` template-transfer generator. It replaces the codex
4-group / 3-poses-per-call generation method for full creature
animation sets, while the existing pipeline's **assembly, manifest,
ledger, schema, and CI contracts are kept unchanged** — the new
generator feeds them through one adapter.

## Generate a whole pack (the canonical command)

```
npm run assets:generate-pack -- --pack emberwild_faction
```

> **Local-only prerequisite.** The generator itself lives in the
> `.new_approach/` scratch directory, which is **git-ignored and not
> committed** (it is ~2 GB of generated creatures / exports / reports).
> Only the *outputs* — the pack PNGs, `*.anim.json`, manifest rows, and
> the driver `scripts/assets-generate-pack.mjs` — are in the repo. So
> `assets:generate-pack` runs only on a machine that already has a local
> `.new_approach/` (with `scripts/run_creature_pipeline.sh`,
> `to_pack.py`, etc.); on a fresh clone the command will fail until those
> scripts are present. Promoting `.new_approach/scripts/` into `scripts/`
> so the generator ships with the repo is the tracked follow-up (see
> [Gaps](#gaps-still-on-the-existing-flow--todo)). The committed assets do
> not depend on this — the game consumes the generated pack files, not the
> generator.

This is now THE pack-generation driver
([`scripts/assets-generate-pack.mjs`](../../scripts/assets-generate-pack.mjs)),
superseding the codex 4-group loop (`assets:codex-loop` /
`scripts/assets-codex-driver.mjs`). For every pending creature in the
pack (a `unit:<id>:sprite` deliverable not yet in the ledger) it:

1. synthesizes `.new_approach/creatures/<slug>/description.md` from the
   manifest's `_subject` / `_desc` (kept if already present),
2. runs the `.new_approach` generation (`run_creature_pipeline.sh`),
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
re-randomizes per frame. `.new_approach` generates a creature from one
reference + per-animation rows on a common, scale-normalized creature
size, giving cleaner identity and smoother 8-frame animations for ~6
image generations per creature. See `.new_approach/README.md`.

## Flow (per creature)

```
# 1. generate — template transfer (≈6 image_gen calls)
#    needs .new_approach/creatures/<slug>/description.md
.new_approach/scripts/run_creature_pipeline.sh <slug>

# 2. transcode export -> pack format (the integration adapter).
#    Run directly like the other .new_approach python tools — NOT as an
#    npm script (a python3 binary in package.json trips validate:dead-code).
python3 .new_approach/scripts/to_pack.py <slug> --unit <unit_id> --pack <pack_id>

# 3. verify against the contracts (per-asset + CI gates)
npm run assets:validate -- unit:<unit_id>:sprite      # + reference/hiq/animset
npm run validate                                      # full CI aggregate

# 4. ledger them done
npm run assets:done -- unit:<unit_id>:reference
npm run assets:done -- unit:<unit_id>:sprite
npm run assets:done -- unit:<unit_id>:sprite:hiq
npm run assets:done -- unit:<unit_id>:animset
```

## What the adapter (`.new_approach/scripts/to_pack.py`) produces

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
come from a static image and needs separate sound generation.
Promoting `.new_approach/scripts/` out of the dot-scratch directory
into `scripts/` is a follow-up.
