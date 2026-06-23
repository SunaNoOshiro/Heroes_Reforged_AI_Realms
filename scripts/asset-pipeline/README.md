# asset-pipeline — frame-chained creature animation pipeline

> **Committed under `scripts/asset-pipeline/`.** This is the new-approach
> generator + corrections (formerly the git-ignored `.new_approach/`),
> promoted here so the scripts, pose templates, and prompts are version-
> controlled and survive clearing scratch. Per-creature scratch
> (`creatures/`, `export/`, `reports/`) is generated alongside but git-ignored.
> It feeds the game's pack format via `scripts/to_pack.py`. See
> [`docs/planning/new-approach-integration.md`](../../docs/planning/new-approach-integration.md)
> for the generate → transcode → validate → `assets:done` flow.
> Proven end to end on `unit:shroom_mutant`.

Experimental, deliberately simple alternative to the main asset loop.
One creature, five animations (idle, move, attack, hit, death), one
rule: **every frame is generated from the immediately previous
frame**, so anatomy, scale, silhouette, and baseline can only drift
one small step at a time. Idle chains its frame 1 on the base
reference; every other animation chains its frame 1 on the approved
idle frame 1, so all animations share identity, scale, and baseline.

## What it produces

| Artifact | Path |
|---|---|
| Base character reference (identity anchor) | `images/base/character_base.png` |
| 8 frames per animation, chained 1 → 8 | `images/frames/<anim>/frame_01..08.png` |
| Redone frames (override originals) | `images/corrected/<anim>/frame_NN.png` |
| Sprite row, flat chroma bg + frame dividers | `images/final/<anim>_8_frame_row.png` |
| Sprite row, transparent bg, no dividers | `images/final/<anim>_8_frame_row_chroma.png` |
| Animated preview (transparent, ~8 fps, one scale per creature) | `images/final/<anim>_preview.gif` |
| Engine export: full-alpha frames + strips + manifest | `export/` (template) / `creatures/<slug>/export/` |
| Per-frame structural checks + review notes | `reports/verification_notes.md` |
| Per-frame contact sheets (base \| prev \| new) | `reports/contact_<anim>_frame_NN.png` |
| Matte hole-check (row over magenta) | `reports/<anim>_row_qc_magenta.png` |
| Per-step codex session logs | `reports/codex_<anim>_frame_NN.log` |

`<anim>` ∈ `idle | move | attack | hit | death` — the same state names
the pack animations use. Idle and move loop; attack and hit splice
into idle at both ends; death ends on a held corpse frame.

## How it works

1. `generate_base.sh` — one `codex exec` session calls the built-in
   `image_gen` tool once with `prompts/00_base_character.md` and copies
   the PNG to `images/base/`. High-res, neutral idle pose, side view
   facing right, flat `#00B140` chroma background.
2. `generate_frame.sh N PREV PROMPT [OUT] [ANIM]` — one `codex exec`
   session with **two attached images**: the base reference (identity)
   and the previous frame (pose). It calls `image_gen` once with the
   frame spec from `prompts/<anim>/0N_frame_0N.md` and copies the
   result out. Motion budget lives in each frame spec (idle moves a
   few percent per frame; attack frame 4 is a deliberate large snap).
3. `verify_frame.py FRAME --prev P --base B --contact-sheet S` — finds
   the creature's bounding box (corner-sampled chroma detection) and
   appends PASS/WARN/FAIL lines to `reports/verification_notes.md`.
   WARNs fire on >8 % bbox-height jumps, >3 % baseline drift, >6 %
   horizontal drift — flags for eyeball review, not auto-rejects
   (big-motion frames WARN by design).
4. `assemble_row.py [anim]` — keys out each frame's background
   (euclidean RGB distance, connected-component interior protection,
   edge despill), crops to the creature bbox, bottom-centre aligns all
   eight on a shared baseline in equal cells with generous padding.
   The flat row carries thin dark divider lines between cells so a
   downstream AI generation never mixes two frames; the transparent
   row keeps the same grid but no lines. A magenta hole-check
   composite lands in `reports/`.
5. `make_preview_gif.py [anim]` — shifts every frame down onto a
   shared ground line (generation re-centers shrinking poses — e.g.
   the death collapse — which would otherwise float upward during
   playback), then writes the looping preview GIF.

`run_anim_pipeline.sh <anim> [--force]` runs steps 2–5 for one
animation; `run_idle_pipeline.sh` is a back-compat alias for
`run_anim_pipeline.sh idle` (and also generates the base if missing).
Codex writes are sandboxed to this folder
(`--cd scripts/asset-pipeline -s workspace-write`).

## Rerunning

```bash
cd scripts/asset-pipeline

# one animation end to end, reusing anything already generated
scripts/run_anim_pipeline.sh move

# regenerate one animation from scratch
scripts/run_anim_pipeline.sh attack --force

# redo just one bad frame (example: hit frame 5, chained on frame 4),
# then rebuild row + gif — corrected/ overrides frames/ automatically
scripts/generate_frame.sh 5 images/frames/hit/frame_04.png \
  prompts/hit/05_frame_05.md images/corrected/hit/frame_05.png hit
python3 scripts/assemble_row.py hit
python3 scripts/make_preview_gif.py hit
```

Requirements: `codex` CLI logged in (uses the built-in `image_gen`
tool, no API key), `python3` with Pillow, numpy, and scipy.

Note: if a later frame had already been generated from the original
(bad) frame, redo those later frames too — each frame inherits from its
predecessor, so a correction does not propagate backward on its own.

## Prompts

`prompts/00_base_character.md` is the full character sheet.
`prompts/<anim>/01…08_frame_NN.md` each describe one pose change with
an explicit "unchanged" list and a motion budget. The shell wrappers
add the reference-image instructions and the non-negotiable
constraints (side view facing right, same scale and ground line, flat
`#00B140` background, no text/watermarks, single creature) around
every frame spec. Loop-closing frames (idle 8, move 8) and splice
frames (attack 8, hit 8) explicitly target "close to the resting pose
but NOT an exact copy" — a living in-between, never a duplicated
frame.

## Results so far

**Idle (first run, 2026-06-10):** all 9 generations succeeded first
try; frames 1–7 passed adversarial pixel review unchanged. Two fixes:
frame 8 missed loop closure (regenerated into `corrected/idle/` with a
loop-anchored prompt; final seam IoU 0.938 — close, not duplicate),
and the original luminance-based keying over-keyed the matte (27–32 %
semi-transparent; now euclidean + interior protection → 2–3 %
edge-only). Residuals: crest recovery happens in one step (7→8) vs a
4-frame descent; frame 7 torso ~12–15 % narrower than siblings.

**Move / attack / hit / death (2026-06-10/11):** all 32 first-pass
generations succeeded, driven in 4 parallel chains with visual review
each round. The multi-agent adversarial review then failed move
(head-sink ratchet popping at the loop seam, frame-3 near-duplicate,
asymmetric half-steps) and attack (interior green blobs from the
keyer's pocket-protection threshold, foot skate from bbox-centered
cells), and passed hit and death. All four diagnoses were fixed at the
flow level: keying pocket threshold 1500→50 px, foot-contact cell
anchoring (rows + GIFs), an IMAGE-1 height anchor in the wrapper to
stop chain ratchets, a full move-chain regeneration with explicit
mirrored bob heights (re-reviewed: PASS), and midpoint regenerations
of attack frames 2/6 to spread the coil and recovery. Accepted
residuals (stride-length asymmetry in move, wing-dominated attack
extension, death claw ghosting and "last gasp" rebound, per-frame
feather redraw) are measured and listed in
`reports/verification_notes.md`.

## Stage 2 — new creatures from the template rows

Once the template creature's five rows are approved, a NEW creature
costs **6 generations** instead of 41: one reference plus one
image_gen call per animation, attaching the new creature's reference
(identity) and the template's assembled row (all 8 poses + layout).
The generated row is then sliced into frames and pushed through the
same assemble/preview tooling.

```
creatures/<slug>/
  description.md            creature design (colors, anatomy, style)
  images/reference.png      identity anchor, template-posed
  images/rows/<anim>_row_raw.png    the single-call generated row
  images/frames/<anim>/frame_NN.png sliced frames
  images/final/...                  rows + chroma + preview GIFs
  reports/                          codex logs + QC composites
```

```bash
# everything end to end (reference + 5 animations)
scripts/run_creature_pipeline.sh sky-quetzal

# just one animation; delete its rows/<anim>_row_raw.png to redo
scripts/run_creature_pipeline.sh sky-quetzal attack
```

Every run finishes with the full automatic QC + delivery chain — no
manual steps and nothing hardcoded per creature: scale normalization
(rows + per-frame + the global 320px idle standard baked into the
frames), onion-skin overlay per animation, the cross-animation
proportion sheet, the engine export (`export/` with full-alpha
frames, strips, `manifest.json`), and a regenerated
[`overview.html`](overview.html) that discovers every creature on
disk. Adding creature N+1 is exactly: write
`creatures/<slug>/description.md`, run the pipeline, reload the
overview page.

Colorful creatures generate on **magenta** chroma (`#FF00FF`) — green
chroma collides with green plumage; keep magenta/pink out of the
design. The keyer detects the background from the image itself, so
both chroma colors flow through the same tooling.

`slice_row.py` carries the hard-won robustness: letterbox-bar
cropping, divider-grid detection by shape (full-height, then
partial-height color-uniform), valley cuts when no grid exists,
per-cell background normalization (generated rows have up to ~120
color-distance of bg tint), thin-line scrubbing, and despeckling of
cut debris (including the neighbour's feathers crossing a boundary).
Demo: `creatures/sky-quetzal/` — all five animations generated and
verified on 2026-06-11.

Limits: cells come out at ~270 px (one image_gen call spreads its
pixel budget over 8 poses), so stage-2 output is preview/reference
quality; per-cell creature scale wobbles a little within a row. For
production-resolution sprites, use the stage-1 frame-chained flow
with the new creature's reference, or upscale the winning cells.

## Next iteration ideas

- Distribute the idle crest recovery across frames 6–8 (descent takes
  4 frames, return happens in one step).
- Re-baseline the death frames in place (shift onto the ground line at
  generation time, not just at assembly/preview time).
- Onion-skin check: difference-blend each frame over its predecessor
  to measure (not just eyeball) pose-change magnitude.
- Auto-retry: regenerate a frame once when `verify_frame.py` WARNs on
  scale or baseline outside the big-motion beats.
- Stage-2 resolution: generate each row twice (cells 1-4, cells 5-8)
  to double the per-cell pixel budget, or upscale approved cells.
- Stage-2 scale wobble: normalize per-cell creature height at slicing
  time against the row median.
