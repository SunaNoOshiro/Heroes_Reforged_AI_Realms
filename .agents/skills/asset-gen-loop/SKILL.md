---
name: asset-gen-loop
description: >-
  Use this skill when the user wants to run, debug, plan, or supervise
  the autonomous asset-generation loop defined in
  `docs/planning/codex-asset-generation-loop.md`. Trigger phrases include
  "generate assets", "run the asset loop", "next pending asset",
  "assets:next / assets:show / assets:prompt / assets:validate /
  assets:assemble / assets:done / assets:seed-template /
  assets:pick-poses", "generate sprite sheet", "creature sprite", "unit
  portrait / icon", "Emberwild assets", "K=2 strip attempts",
  "pick-poses", "seeded template", "chroma-key strip", "contact sheet
  review", "STUCK: <id>", "FAIL: <id>". The skill enforces the
  manifest-driven loop, the seeded-reference workflow, the K=2 strip
  rule, the deterministic cell mode, the contact-sheet review pass, the
  two-call sequential `assets:done` rule for sprite + animset, and the
  ledger / restricted-file invariants. It does not generate images
  itself in Claude Code (no built-in `image_gen` tool here) — it drives
  the workflow, supervises a Codex session, debugs a stuck asset, or
  hands off cleanly.
---

# Codex Asset-Generation Loop

This skill is the single source of truth for **how to run and supervise**
the autonomous asset-generation loop. The canonical procedure (per-role
dimension table, strip prompts, retry prompts) lives in
[`docs/planning/codex-asset-generation-loop.md`](../../../docs/planning/codex-asset-generation-loop.md).
This file encodes the entry conditions, ordering, guardrails, and
anti-cheat rules — not a duplicate of the prompt itself.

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
| `npm run --silent assets:assemble -- <id> --candidates-a=... --candidates-b=... --cell-mode=deterministic ...` | Cell-pick + sprite-sheet build + animset emission | [`scripts/assets.mjs`](../../../scripts/assets.mjs) |
| `npm run --silent assets:seed-template -- --reference=<png> --type=<...> --chroma=<color> --out-dir=<dir>` | Build deterministic 2172×724 seeded sprite-strip template | [`scripts/seed-sprite-template.mjs`](../../../scripts/seed-sprite-template.mjs) |
| `npm run --silent assets:pick-poses -- ...` | Contour-aware picker (invoked by `assets:assemble`; rarely needed standalone) | [`scripts/pick-poses.mjs`](../../../scripts/pick-poses.mjs) |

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
  WORK=".tmp/$(date +%Y%m%d-%H%M%S)" ; mkdir -p "$WORK"

per asset:
  1. ID = assets:next --kind=<bucket> --id-only             (stop if empty)
  2. ASSET_WORK="$WORK/${ID//:/_}" ; mkdir -p
     assets:show   > entry.json
     assets:prompt > prompt.txt
     extract PACK, ROLE, REL, TARGET
  2b. (UNIT VISUALS ONLY) ensure $UNIT_REFERENCE exists in
      $WORK/unit-references/<unit_slug>/reference-alpha.png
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

## 3. Per-asset scratch folder layout

Every iteration writes into its OWN subfolder under `$WORK`:

```
$WORK/<ID_SAFE>/
├── entry.json                  # assets:show output
├── prompt.txt                  # assets:prompt output
├── seeded-template.png         # creature-sprite only (seed-sprite-template.mjs)
├── reference-alpha.png         # creature-sprite only
├── strip-A-raw-{1,2}.png       # K=2 raw image_gen outputs
├── strip-A-flat-{1,2}.png      # after BOUNDARY + SAFEZONE flatten
├── strip-A-{1,2}.png           # after chroma-key removal
├── strip-B-raw-{1,2}.png       # ditto for strip B
├── strip-B-flat-{1,2}.png
├── strip-B-{1,2}.png
├── contact.png                 # assets:assemble contact sheet
├── pick-report.json            # assets:assemble picker report
└── rejections.json             # AI-written cell rejections (optional)
```

Unit-shared references live one level up so portrait, icon, and sprite
all consume the same identity anchor:

```
$WORK/unit-references/<unit_slug>/
├── reference-raw.png           # raw image_gen output
└── reference-alpha.png         # chroma-keyed cutout (canonical reference)
```

The unit reference is built ONCE per unit (in step 2b) the first time
any of `creature-sprite`, `unit-portrait`, `unit-icon` is processed. The
remaining two roles reuse it. Do **not** regenerate the identity per
asset — that's the whole reason sprite/portrait/icon look like one
character instead of three close variants.

## 4. K=2 attempts per strip (sprite-sheet rule)

Each creature-sprite strip is generated **twice**. The contour-aware
picker scores both attempts per cell and recombines the best per
pose-slot. Net: 4 `image_gen` calls per sprite vs. 2 calls + retries.

**Do not short-circuit K=2.** Generate both attempts before inspecting
either one. The picker needs both as fallbacks during the contact-sheet
review pass — running only one because it "looked fine" leaves zero
recoverability for any cell that turns out bad.

**Do not mid-strip retry on a transient API error.** Generate the
second attempt as planned. The only legitimate regen trigger is
`bands N: no pose blob detected` from `assets:assemble` — that means a
pose was missing OR two adjacent poses merged. The retry prompt in the
planning doc tightens containment and reloads the seeded template +
identity reference.

After 3 strict-mode failures on the same unit, **stop retrying** and
log `STUCK: <id> — 3 strict-mode failures, leaving the last assembled
sheet in place for manual review`. Move on.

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
5. `assets:seed-template` — copies the matching creature-strip
   template, removes the skeleton marks, redraws boundary lines,
   pastes the scaled creature cutout into all 6 safe zones, writes
   `$ASSET_WORK/seeded-template.png` and friends. `view_image` it to
   spot-check fit.
6. Load BOTH `seeded-template.png` AND `reference-alpha.png` into the
   conversation before EACH strip `image_gen` call. Order matters:
   seeded template wins on scale / placement; alpha reference is
   identity-only.
7. Strip A (cells 0–5): K=2 calls with the seeded-preserve directive +
   per-cell pose directives extracted from `prompt.txt`.
8. Two-stage post-process per attempt:
   - Stage 1 (`magick`): SURGICAL BOUNDARY flatten — paint chroma over
     5 known boundary x-coords (`-draw "rectangle 355,0 369,723"`
     through 1803,1817) instead of color-matching, so the per-profile
     boundary color cannot conflict with the subject palette. Then
     fuzz the wide zones: `-fuzz 30% -opaque $MIDDLE`, `-fuzz 30%
     -opaque $OUTER`, `-fuzz 15% -opaque $WHITE`. Exact chain in the
     planning doc's strip-A / strip-B post-process blocks.
   - Stage 2 (`remove_chroma_key.py`): standard tolerance.
9. Quick visual verify: dims 2172×724 (±20), boundary lines at x =
   362/724/1086/1448/1810 (±15), all 6 cells contain a character.
10. Reload seeded-template + reference-alpha (NOT strip A) before
    strip B's K=2 calls. Repeat post-process + verify.
11. `assets:assemble` with `--cell-mode=deterministic`,
    `--candidates-a=...`, `--candidates-b=...`,
    `--cell-size=<chosen>`, `--contact-sheet`, `--pick-report`.
    Do NOT pass `--strict` on the first call — the synthetic strip is
    already gutter-padded; `--strict` re-enables `CLIP_CELL` on a
    strip where it can never legitimately fire and forces unnecessary
    regens.
12. **Phase 2 — contact-sheet review.** Always view `contact.png` and
    score each row's green winner against alternates on three axes:
    (a) pose match, (b) identity hold, (c) clean limbs / weapons / FX.
    Write `rejections.json` (`["N-K", "N", ...]`) and re-assemble.
    Repeat until satisfied or alternates aren't beating winners.
13. `assets:assemble` writes both the sprite sheet and the animset
    JSON; it runs `assets:validate` internally unless `--no-validate`
    is passed. Skip a standalone validate call.
14. Mark **both** the sprite and the animset done **sequentially**:

    ```
    npm run --silent assets:done -- "$ID"
    ANIMSET_ID="${ID%:sprite}:animset"
    npm run --silent assets:done -- "$ANIMSET_ID"
    ```

    **Never run these in parallel** (`&`, `& wait`, concurrent
    invocations). The progress ledger is a single shared JSON file;
    concurrent writes race and one entry silently overwrites the
    other. There is a recorded incident where the animset write
    landed second and dropped the sprite-done entry.

## 6. Hard prohibitions

**A. Never use the Python CLI fallback.** When running this loop
inside Codex (or any agent with the built-in `image_gen` tool), all
image generation must go through `image_gen`. `scripts/image_gen.py`,
`gpt-image-2`, `gpt-image-1.5`, `generate-batch`, etc. are forbidden
in this loop — even for transparent-background, multi-variant, or
specific-pixel-dimension requests. The chroma-key workflow + the
deterministic post-processing helpers (`remove_chroma_key.py`,
`sips`, `magick`) are the supported way to get transparency.

If the built-in tool fails for a specific asset, log
`FAIL: <id> — built-in image_gen failed` and move on to the next
asset. Do not downgrade to the CLI. Do not ask the user for
`OPENAI_API_KEY` — the built-in tool needs none.

**B. Never edit the manifest or the progress ledger.**
[`mvp-asset-deliverables.json`](../../../docs/planning/mvp-asset-deliverables.json)
is read-only. The ledger
[`mvp-asset-progress.json`](../../../docs/planning/mvp-asset-progress.json)
is updated exclusively via `npm run assets:done <id>`. Hand-editing
either file desyncs the loop's view of pending work from reality.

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

**E. K=2 is not negotiable.** See § 4. The picker has no fallback
otherwise; one bad pose in a single attempt forces a whole-strip
regen.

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
| Character interior gutted after chroma-key (staff/orb/robe-body stripped, only silhouette outline survives) | Two known causes — diagnose by comparing `strip-X-raw-N.png` (AI output) against `strip-X-flat-N.png` (post-flatten). If the raw is clean but the flat is gutted: the BOUNDARY fuzz pass chewed character pixels (warm-palette characters with yellow boundary = gold/orange chewed; pure-red characters with magenta boundary = red chewed). If the raw and flat are both clean but the post-chroma-key is gutted: `--edge-contract 1` + `--despill` ate AI-bled chroma undertones. | (1) Flat-stage damage is now blocked by the surgical BOUNDARY paint in the planning doc — verify your post-process uses the `-draw "rectangle 355,0 369,723"` chain, not `-fuzz 50% -opaque $BOUNDARY`. (2) For chroma-key-stage damage: do NOT add `--edge-contract 1` as a first-pass default; that was tried (emberbinder, 2026-05-19) and gutted the wizard. Reserve it for the chroma-fringe retry. If subtle undertones still cause damage on the standard `--despill` pass, drop `--despill` next. |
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
