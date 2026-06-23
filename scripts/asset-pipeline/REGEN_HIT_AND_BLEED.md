# Codex regen pass — hit-recoil + frame-bleed (the two defects post-process can't fix)

The deterministic corrections are built INTO the pipeline stages —
`normalize_scale.py` (torso-mass sizing + natural-collapse death + height
equalize), `chroma_key.py` (chroma-cast despill), `slice_row.py` (edge-bleed
sweep) — and run on every generation. They already fixed death-size,
frame-size consistency, interior holes, and residual chroma cast on every pack
sprite. **Two defects can only be fixed by regenerating image content**, so
they need a Codex `image_gen` pass (run these yourself — Claude Code has no
`image_gen` tool):

1. **hit-looks-like-attack** — the hit row copied the base pose template, which
   reads attack-like. Fixed going forward by the new per-creature **hit recoil
   directive** in `generate_creature_row.sh` (forbids swing/lunge/aim, demands a
   backward recoil clearly distinct from attack). To apply it to an existing
   creature you must regenerate its hit row.
2. **frame-bleed** (a neighbour's weapon sliced into the next cell) — fixed
   going forward by the new **edge-bleed sweep** on the valley-cut fallback in
   `slice_row.py`. Existing sprites with bleed need a re-slice (= regenerate).

Both fixes are already in the pipeline, so **any regeneration picks them up
automatically**, and the corrections phase re-runs at the end.

---

## A. (Optional) Regenerate the shared base hit template

Only needed if you want the *base* pose template itself to read more clearly as
recoil (it propagates to all FUTURE creatures, but only after they're
regenerated). The per-creature directive (§B) already forces recoil without
this, so this is a nice-to-have.

The hit frame prompts in `scripts/asset-pipeline/prompts/hit/*.md` are already
recoil-focused (head jerks back, body rocks backward, peak recoil). Regenerate
the 8-frame template row:

```bash
# ~8 image_gen calls (one per hit frame) + assemble_row
bash scripts/asset-pipeline/scripts/run_anim_pipeline.sh hit --force
# writes scripts/asset-pipeline/images/final/hit_8_frame_row.png
```

Spot-check `hit_8_frame_row.png` vs `attack_8_frame_row.png` — the hit row should
rock BACKWARD/contract; attack drives FORWARD/extends.

---

## B. Regenerate the worst existing creatures (targeted)

`assets:generate-pack` only re-processes a unit that is NOT already ledgered, so
**reset its ledger entries first**, then force-regenerate. Regeneration runs
`generate_creature_row.sh` (now with the hit recoil directive) + `slice_row.py`
(now with the edge-bleed sweep) + auto-corrections.

Recipe for one unit (ids use UNDERSCORES; pack is one of
`emberwild_faction | floralis_grove | mycora_dominion`):

```bash
U=myconid_titancap ; PACK=mycora_dominion
for k in reference sprite sprite:hiq portrait icon animset; do
  node scripts/assets.mjs reset "unit:${U}:${k}"
done
npm run assets:generate-pack -- --pack "$PACK" --unit "$U" --force-generate
```

### Worst hit-looks-like-attack (attack↔hit silhouette IoU, highest first)

| IoU | pack | unit |
|----:|------|------|
| 0.90 | floralis_grove | `bloomguard_thornwarden_ascended` |
| 0.90 | mycora_dominion | `myconid_titancap` |
| 0.88 | floralis_grove | `thornmaw_bulwark` |
| 0.88 | mycora_dominion | `myconid_cordyceps_colossus` |
| 0.88 | mycora_dominion | `sporecannon_boletaire` |
| 0.87 | mycora_dominion | `myconid_sporestalker_upgrade` |
| 0.86 | floralis_grove | `bloomcaster_sporeweaver`, `nightshade_corpsebloom`, `burrbomb_bombardier`, `myconid_bulwark` |
| 0.86 | floralis_grove | `thornmaw_titanbloom` |
| 0.85 | emberwild_faction | `warden_captain` |

(All 47 measured 0.69–0.90; the table is the worst dozen. Full data:
`.tmp/defects.json#hit_attack_iou`.)

### Frame-bleed candidates (wide-weapon humanoids — re-slice with the new sweep)

Post-hoc bleed isn't reliably measurable on the final sheet, so regenerate the
weapon-bearers if you see a stray blade/limb in a frame: `cinder_paladin`,
`cinder_knight`, `pyre_knight`, `ember_archer`, `ember_marksman`,
`warden_captain`, `prism_binder`, `fireshaper`, `emberbinder`.

### Or regenerate everything

```bash
# reset all done units, then regenerate per pack (expensive: ~6 image_gen/unit)
npm run assets:generate-pack -- --pack emberwild_faction --force-generate
npm run assets:generate-pack -- --pack floralis_grove   --force-generate
npm run assets:generate-pack -- --pack mycora_dominion  --force-generate
```

After any regen, the corrections phase has already run (inside `to_pack.py`); no
extra step needed. Re-correcting an existing creature without image_gen = re-run the
deterministic stages (slice -> normalize -> export -> to_pack) from its
local scratch rows; the corrections apply automatically.
