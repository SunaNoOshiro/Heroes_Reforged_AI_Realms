# Asset-gen pipeline overview

There are **two generation front-ends**, and they share one assembly /
manifest / ledger / contract back-end:

| Front-end | Command | Status | Use for |
|---|---|---|---|
| **New approach** (template-transfer) | `npm run assets:generate-pack` | **Canonical** for full creature animation sets | generating / regenerating a whole pack of creatures |
| Codex 4-group loop | `npm run assets:codex-loop` | Predecessor; still valid | one-off debugging, and as the reference for the assembly + QC machinery both paths share |

The **new approach** (`scripts/assets-generate-pack.mjs`) generates a
creature from one reference + per-animation rows on a common,
scale-normalized body — cleaner identity and smoother 8-frame
animations for ~6 image generations per creature — then feeds the
result through the **same** `assets:assemble` / manifest / ledger /
schema / CI contracts the codex loop uses. See
[`new-approach-integration.md`](new-approach-integration.md) for the
full how-to. Its generator is committed under
`scripts/asset-pipeline/`; only its per-creature scratch is git-ignored.

This doc is the **single source of truth** for the system map. The
new-approach flow diagram is below; the two codex diagrams that follow
it document the **shared assembly + QC back-end** (assemble, sheet-QC,
chroma, override, ledger) that the new approach also drives, plus the
static module dependencies so you know where to look when something
breaks. Both the architecture wiki (Assets tab → Asset-gen pipeline)
and the [`asset-gen-loop` skill](../../.agents/skills/asset-gen-loop/SKILL.md)
link here — AI agents can load it on-demand when they need the
visual reference; humans read it through the wiki's rendered HTML
(mermaid diagrams render to SVG).

## New-approach flow (one pack)

```mermaid
flowchart TB
  OP["operator"] -->|"npm run assets:generate-pack --pack P"| GP

  subgraph GPDRV["scripts/assets-generate-pack.mjs (driver)"]
    GP["for each pending unit:&lt;id&gt;:sprite (not yet in ledger)"] --> DESC["synthesize scripts/asset-pipeline/creatures/&lt;slug&gt;/description.md from manifest _subject / _desc"]
    DESC --> GEN["run_creature_pipeline.sh &lt;slug&gt; (template transfer)"]
    GEN --> TOPACK["to_pack.py — transcode export → pack format"]
    TOPACK --> VAL["assets:validate the 4 ids"]
    VAL -->|"pass"| DONE["assets:done × 4 (reference, sprite, sprite:hiq, animset)"]
    DONE -->|next unit| GP
  end

  subgraph LOCAL["scripts/asset-pipeline/ — committed code + templates; scratch git-ignored"]
    GEN -->|"≈6 image_gen calls"| ROWS["per-animation 8-frame rows"]
    ROWS --> EXPORT["export/&lt;slug&gt;/ (frames + strips + manifest.json)"]
    EXPORT --> TOPACK
  end

  subgraph OUTPUT["resources/packs/&lt;pack&gt;/ (committed)"]
    TOPACK --> SHEET[("assets/sprites/&lt;slug&gt;.png + -hiq.png")]
    TOPACK --> ANIM[("animations/&lt;slug&gt;.anim.json")]
    TOPACK --> REF[("assets/references/&lt;slug&gt;.png + portraits/ + icons/units/")]
    TOPACK --> MANROW[("mvp-asset-deliverables.json — 4 deliverable rows")]
  end

  DONE --> LEDGER[("mvp-asset-progress.json (ledger)")]
```

Resumable: a unit whose `scripts/asset-pipeline/export/<slug>/` already exists
is **not** re-generated unless `--force-generate`. Flags: `--unit <id>`,
`--limit <n>`, `--dry-run` (plan + write descriptions only),
`--no-generate` (re-transcode an existing export), `--chroma
<green|magenta>`. The audio bucket (sound bank + SFX) is still on the
codex flow — a static image generator can't produce it.

## Shared back-end — end-to-end flow (codex-loop view, one unit)

The diagrams from here down document the assembly + QC machinery
(`assets:assemble`, sheet-QC, dynamic chroma, override-cell, ledger)
**both** front-ends drive. They are drawn around `assets:codex-loop`
because that is where this machinery originated; the new approach calls
the same `assets:*` subcommands through its `to_pack.py` adapter.

```mermaid
flowchart TB
  OP["operator"] -->|"npm run assets:codex-loop --unit X"| DRV

  subgraph DRIVER["scripts/assets-codex-driver.mjs"]
    DRV["driver: prepare prompt + workspace"] --> SPAWN["spawn fresh codex exec"]
    SPAWN --> CDX["codex session"]
    CDX --> CHROMA["auto-chroma swap loop"]
    CHROMA -->|"safe ✓"| POSTQC["per-group QC"]
    CHROMA -->|"unsafe → swap+reset"| SPAWN
    POSTQC --> SHEETQC["sheet-QC convergence loop"]
    SHEETQC -->|next unit| DRV
  end

  subgraph CODEX["codex session (fresh context per unit)"]
    CDX -->|"image_gen × 4"| GEN["4 group strips raw PNG"]
    GEN -->|"remove_chroma_key.py × 4"| ALPHA["4 alpha-cutout strips"]
    ALPHA -->|"assets:assemble --groups=..."| ASM["composite runtime + hi-Q sheet + animset"]
    ASM -->|"assets:done × 3"| LEDG["sprite + hi-Q + animset marked done"]
  end

  subgraph CHROMAGRP["dynamic chroma (scripts/lib/chroma-*.mjs)"]
    CHROMA -->|"empiricalRecheck on reference-alpha.png"| RCK["count body pixels in chroma fuzz radius"]
    RCK -->|"unsafe + safer suggested"| SWAP["assets:resolve-chroma → sidecar + reset ledger"]
    RCK -->|"safe"| OK["accept"]
  end

  subgraph EVAL["evaluator dispatcher (CLI-only; no HTTP API)"]
    EVS -.-> EVDISPATCH{"--evaluator-agent"}
    EVDISPATCH -->|"claude (default)"| ECLAUDE["claude -p (opus-4-7)"]
    EVDISPATCH -->|"codex"| ECODEX["codex exec"]
    EVDISPATCH -->|"gemini"| EGEMINI["gemini -p (2.5-pro)"]
    EVDISPATCH -->|"opencode (future)"| EOC["opencode -p (stub)"]
    EVDISPATCH -->|"heuristic"| EHEUR["heuristicSheetActions"]
  end

  subgraph QC["QC layers"]
    POSTQC -->|"assets:eval-animation"| AEV["heuristic per strip"]
    AEV -->|"flag → flip / override"| FIX["assets:flip-cell / override-cell"]

    SHEETQC -->|"assets:eval-sheet --check-animation-flow"| EVS["heuristic + vision-LLM + animation-flow"]
    EVS -->|"rescale / flip / override"| APPLY["assets:override-cell / flip-cell"]
    EVS -->|"regen"| REGEN["codex --only-group=&lt;phase&gt;"]
    APPLY -->|"re-run"| ASM2["assets:assemble --responsive-cell"]
    ASM2 --> SHEETQC
  end

  subgraph OUTPUT["resources/packs/&lt;pack&gt;/"]
    ASM --> SHEET[("assets/sprites/&lt;slug&gt;.png + -hiq.png")]
    ASM --> ANIM[("animations/&lt;slug&gt;.anim.json")]
  end

  LEDG --> LEDGER[("mvp-asset-progress.json")]
  APPLY --> MAN[("mvp-asset-deliverables.json _painted_cells_overrides")]
  ASM2 --> MAN
  SWAP --> SIDECAR[("$UNIT_WORK/chroma.json")]
```

**Auto-chroma swap loop**: After the reference image is produced, the
driver runs `empiricalRecheck` (`scripts/lib/chroma-picker.mjs`) on
`reference-alpha.png`. If the current chroma collides with body pixels
AND a strictly safer profile exists, the driver writes the new pick to
`$UNIT_WORK/chroma.json`, resets the unit's ledger entries, and
re-runs the codex session with the new chroma embedded into the
seed-template invocation. Cap `--auto-chroma-max-swaps` (default 2).
Disable with `--no-auto-chroma`.

**Evaluator routing (CLI-only)**: every vision-LLM call (sheet-QC,
animation-flow) routes through `scripts/lib/evaluator/index.mjs`.
All backends spawn a CLI subprocess — no HTTP API calls. Default
agent is `claude` (opus-4-7); falls back through the chain (e.g.
`claude → codex → gemini → heuristic`) when a CLI is missing.
Per-call overrides: `--sheet-qc-agent`, `--anim-flow-agent`,
`--chroma-eval-agent`. Env var `EVALUATOR_AGENT` is a process-wide
default. Reserved future slot: `opencode` (when the OpenCode CLI
integration lands).

**Convergence**: the sheet-QC loop iterates up to `--sheet-qc-max-rounds`
(default 5). It accepts when `eval-sheet` returns `actions: []`. On
`regen` actions, the driver auto-spawns codex scoped to one phase
(cap `--auto-regen-max-per-phase`, default 2). Without `--auto-regen`,
`regen` actions surface as `STUCK:` logs.

## Workflow at a glance

### Per run (one operator command)

```
WORK=".tmp/$(date +%Y%m%d)"
mkdir -p "$WORK"
# Nested per-date / per-unit layout. One date-root per day,
# one unit-folder shared by all of that unit's assets.

driver picks next unit from manifest → spawns fresh codex exec
  → codex completes the unit (see "per asset" below) → exits
  → driver picks next unit → spawn fresh codex … repeat
```

Why fresh codex per unit (not one long session for all units): long
sessions accumulate context bleed — codex starts emitting `image_gen`
output unrelated to the current prompt after several units. Fresh
per-unit context is a hard reliability requirement, not an
optimization.

### Per asset (inside the codex session)

```
1. ID = assets:next --kind=<bucket> --id-only        (stop if empty)
2. Derive workspace:
     unit:<slug>:<kind>  → UNIT_WORK="$WORK/$slug"
                           ASSET_WORK="$UNIT_WORK/$kind"
     other              → ASSET_WORK="$WORK/_misc/${ID//:/_}"
   mkdir -p "$ASSET_WORK"
   assets:show   > "$ASSET_WORK/entry.json"
   assets:prompt > "$ASSET_WORK/prompt.txt"
2b. (UNIT VISUALS — sprite/portrait/icon/reference) reference is the
    canonical creature ID-source. If `unit:<slug>:reference` not yet
    done, generate it FIRST and reuse for all later assets of that
    unit. Lives in pack at
    resources/packs/<pack>/assets/references/<slug>.png and mirrored
    at $UNIT_WORK/reference-alpha.png for local reads.
3. Read role → dims + alpha policy from the per-role table
4. Build the image_gen prompt (subject block + chroma-key suffix if
   alpha required; identity directive for unit-portrait/unit-icon)
5. image_gen → raw PNG
6. remove_chroma_key.py (if alpha) → cutout PNG
7. sips -z H W → final-dim PNG → write to TARGET (pack path)
8. (CREATURE SPRITES ONLY) sprite-sheet special case — see below
9. assets:validate ; on success assets:done ; else log FAIL

stop conditions:
  - assets:next returns empty for the bucket → next bucket
    (image → sprite → tile → atlas)
  - 5 consecutive FAILs → halt + report
```

### Sprite-sheet special case (creature-sprite ID)

This is what makes a unit's `:sprite` ID — 4 codex calls + 1 assemble
+ 2 QC layers + 1 sheet write. See SKILL.md § 5 for the full 14-step
detail; the rough beat-list:

```
1.  Skip-check on _frame_budget (only "minimum" tier in scope)
2.  Pick cell size from body-plan table (humanoid/quadruped/colossal)
3.  Pick chroma profile from palette-conflict table (green default,
    blue for glow-emitting / magenta-heavy, magenta for green-heavy)
4.  Build $UNIT_REFERENCE if missing (step 2b)
5.  assets:seed-template --cells=3 → seeded-template.png (1086×362,
    chroma-tinted frame v4, see asset-template-system.md)
6.  Load seeded-template + reference-alpha into codex context
7.  image_gen call 1: group 1 idle (cells 0,1,2)        ── one codex
8.  remove_chroma_key.py → group-1-idle.png             ── post-process
9.  Repeat 7-8 for groups 2 locomotion (cells 3,4,5),
    3 combat (6,7,8), 4 death (9,10,11)                 ── ×3 more
10.5 Group-bbox validation FATAL-only: regen any EMPTY or
    BOUNDARY-touched group (cap 2 attempts per group)
11. assets:assemble --groups=1=...,2=...,3=...,4=...    ── composites
    runtime sprite (e.g. 768×480) + hi-Q master (1536×960) + animset
    JSON, all in one call
12. Per-group QC loop (auto, scripts/lib/qc-loop.mjs):
    eval-animation → autoDecide → flip / override → re-eval
13. Sheet-QC convergence loop (auto, scripts/lib/sheet-vision.mjs):
    eval-sheet --check-animation-flow → rescale / flip / override /
    regen → apply via override-cell → re-assemble → re-eval
    (max 5 rounds; auto-spawn codex on regen up to 2 per phase)
14. assets:done × 3 SEQUENTIALLY (never parallel — shared JSON ledger):
    <slug>:sprite → <slug>:sprite:hiq → <slug>:animset
```

### What each QC layer is for

| Layer | Where | Catches |
|---|---|---|
| **Group-bbox validator** | between codex calls | character outright missing or pose clipped at cell boundary |
| **Per-group QC** (`qc-loop.mjs` + `animation-eval.mjs`) | after each codex group + after assemble | facing mismatches, frozen walk cycle, weak attack progression, pose-anatomy variance |
| **Sheet-QC heuristic** (`sheet-vision.mjs#computeSheetBaselines`) | post-assembly | body-h outliers (phase-aware bounds), area outliers, cell overflow |
| **Sheet-QC vision LLM** (`eval-sheet` → codex) | post-assembly | character-scale judgment using image + per-cell measurements |
| **Animation-flow LLM** (`eval-sheet --check-animation-flow`) | post-assembly | per-phase 3-cell strip review (idle continuity, locomotion stride, combat-CONTACT prominence, death progressive collapse) |

The driver runs all of these automatically. Operator intervention is
only needed when convergence stops on `regen` actions that exceed the
per-phase cap (surfaced as `STUCK:` logs).

### What writes where

| Write | Triggered by | Path |
|---|---|---|
| Sprite sheet (runtime) | `assets:assemble` | `resources/packs/<pack>/assets/sprites/<slug>.png` |
| Sprite sheet (hi-Q 2× master) | `assets:assemble` | `resources/packs/<pack>/assets/sprites/<slug>-hiq.png` |
| Animset JSON | `assets:assemble` | `resources/packs/<pack>/animations/<slug>.anim.json` |
| Portrait / Icon / Reference | direct `sips -z` write | `resources/packs/<pack>/assets/{portraits,icons/units,references}/<slug>.png` |
| Per-cell overrides | `assets:override-cell` | `docs/planning/mvp-asset-deliverables.json#_painted_cells_overrides` |
| Cell/sheet dim sync | `assets:assemble --responsive-cell` | `mvp-asset-deliverables.json#_dim`/`_cell_dim` (runtime + hi-Q in lockstep) |
| Done marker | `assets:done` | `docs/planning/mvp-asset-progress.json` (the ledger) |

## Module dependencies (static)

```mermaid
flowchart LR
  subgraph CLI["npm scripts (package.json)"]
    NCDX["assets:codex-loop"]
    NASM["assets:assemble"]
    NEVS["(assets eval-sheet)"]
    NOV["(assets override-cell)"]
    NDON["assets:done"]
    NSEED["assets:seed-template"]
    NVGB["assets:validate-group-bbox"]
  end

  subgraph ENTRY["main scripts"]
    DRV["assets-codex-driver.mjs"]
    AST["assets.mjs (multi-subcommand)"]
    SEED["seed-sprite-template.mjs"]
    VGB["validate-group-bbox.mjs"]
  end

  subgraph LIB["scripts/lib/"]
    QCL["qc-loop.mjs"]
    AEV["animation-eval.mjs"]
    SHV["sheet-vision.mjs"]
    MAG["magick-bbox.mjs"]
    UTL["repo-utils.mjs (used by 51 scripts)"]
  end

  subgraph EXT["external"]
    CDXBIN(["codex CLI"])
    MAGBIN(["magick CLI"])
    SIPS(["sips CLI"])
    PY(["remove_chroma_key.py"])
  end

  NCDX --> DRV
  NASM --> AST
  NEVS --> AST
  NOV --> AST
  NDON --> AST
  NSEED --> SEED
  NVGB --> VGB

  DRV --> CDXBIN
  DRV --> QCL
  DRV --> AST
  DRV --> SHV

  AST --> SHV
  AST --> QCL
  AST --> AEV
  AST --> MAG
  AST --> MAGBIN
  AST --> SIPS

  QCL --> AEV
  SHV --> CDXBIN
  SHV --> MAG
  AEV --> MAG
  VGB --> MAG

  SEED --> MAGBIN
  AST --> PY

  AST --> UTL
  DRV --> UTL
  SEED --> UTL
  VGB --> UTL
```

## Key takeaways

- [`scripts/assets.mjs`](../../scripts/assets.mjs) is the **central hub** — every QC,
  assemble, and override action goes through one of its subcommands.
- [`scripts/assets-codex-driver.mjs`](../../scripts/assets-codex-driver.mjs) is a **process
  supervisor** — it doesn't generate images itself; it spawns codex
  per unit and invokes `assets:*` CLIs for QC / override / regen.
- [`scripts/lib/sheet-vision.mjs`](../../scripts/lib/sheet-vision.mjs) is the **only**
  module that talks to codex for vision evaluation;
  `assets-codex-driver.mjs` talks to codex only for image_gen sessions.
- [`scripts/lib/magick-bbox.mjs`](../../scripts/lib/magick-bbox.mjs) is the **single
  source** for image measurement (`trimBbox`, `silhouetteArea`,
  `bodyExtent`).

## Operational docs (next steps after grokking the diagrams)

- [`docs/planning/new-approach-integration.md`](new-approach-integration.md) —
  the **canonical** creature-generation path (`assets:generate-pack`):
  per-creature flow, the `to_pack.py` adapter contract, and the
  committed `scripts/asset-pipeline/` generator.
- [`.agents/skills/asset-gen-loop/SKILL.md`](../../.agents/skills/asset-gen-loop/SKILL.md) —
  CLI surface (§1), workflow (§2), 4-group/3-poses rule (§4), sprite
  special case (§5), per-group QC (§5.5), sheet QC (§5.6), driver
  mode (§10).
- [`docs/planning/codex-asset-generation-loop.md`](codex-asset-generation-loop.md) —
  canonical procedure with per-role dimension table + prompts.
- [`docs/planning/asset-template-system.md`](asset-template-system.md) —
  template anatomy + chroma profiles + paste behavior.
