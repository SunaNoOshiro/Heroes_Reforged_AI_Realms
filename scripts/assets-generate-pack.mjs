#!/usr/bin/env node
// Pack-generation driver — the canonical "generate the pack" command.
//
// Uses the new-approach template-transfer generator under scripts/asset-pipeline (one reference +
// per-animation rows on a common creature scale) as the image source,
// then the to_pack.py adapter to emit contract-conforming pack files,
// then validates and ledgers each unit. This SUPERSEDES the codex
// 4-group / 3-poses-per-call flow (scripts/assets-codex-driver.mjs) for
// creature animation sets.
//
//   node scripts/assets-generate-pack.mjs --pack emberwild_faction
//   node scripts/assets-generate-pack.mjs --unit ash_scout
//   node scripts/assets-generate-pack.mjs --limit 1 --dry-run
//   node scripts/assets-generate-pack.mjs --unit ash_scout --no-generate
//
// Per pending unit (a unit:<id>:sprite deliverable not yet in the
// ledger):
//   1. synthesize scripts/asset-pipeline/creatures/<slug>/description.md from the
//      manifest's _subject / _desc (idempotent — kept if present).
//   2. run scripts/asset-pipeline/scripts/run_creature_pipeline.sh <slug>
//      (generation; skipped with --no-generate or if export exists).
//   3. run python3 scripts/asset-pipeline/scripts/to_pack.py (transcode -> pack).
//   4. assets:validate the 4 ids; on pass, assets:done them.
//
// Flags: --pack <id> (default emberwild_faction) --unit <id> --limit <n>
// --dry-run --no-generate --force-generate --chroma <green|magenta>.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { empiricalRecheck } from "./lib/chroma-picker.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The new-approach pipeline (scripts + pose templates + prompts + corrections)
// now lives committed under scripts/asset-pipeline/ so it survives clearing
// scratch. Per-creature scratch (creatures/, export/, reports/) is generated
// under the same dir but git-ignored.
const NA = path.join(repoRoot, "scripts", "asset-pipeline");
const MANIFEST = path.join(repoRoot, "docs/planning/mvp-asset-deliverables.json");
const LEDGER = path.join(repoRoot, "docs/planning/mvp-asset-progress.json");

// Chroma NAME -> exact PAINT hex (what image_gen draws and what the
// keyer matches). Distinct from chroma-picker's family anchors
// (#00ff00/#ff00ff/#0000ff), which are only for distance math.
const PAINT_HEX = { green: "#00B140", magenta: "#FF00FF", blue: "#2858C8" };
// Measure collision against the actual PAINT colours, not the anchors.
const PAINT_PROFILES = {
  green: { chroma: PAINT_HEX.green },
  magenta: { chroma: PAINT_HEX.magenta },
  blue: { chroma: PAINT_HEX.blue },
};
const FORBID = {
  green: "pure saturated green",
  magenta: "magenta or pink",
  blue: "saturated blue",
};

function parseArgs(argv) {
  const o = { pack: "emberwild_faction", limit: Infinity, dryRun: false, generate: true, force: false, unit: null, chroma: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--no-generate") o.generate = false;
    else if (a === "--force-generate") o.force = true;
    else if (a === "--pack") o.pack = argv[++i];
    else if (a === "--unit") o.unit = argv[++i];
    else if (a === "--limit") o.limit = Number(argv[++i]);
    else if (a === "--chroma") o.chroma = argv[++i];
    else if (a.startsWith("--pack=")) o.pack = a.slice(7);
    else if (a.startsWith("--unit=")) o.unit = a.slice(7);
    else if (a.startsWith("--limit=")) o.limit = Number(a.slice(8));
    else if (a.startsWith("--chroma=")) o.chroma = a.slice(9);
  }
  return o;
}

const slugOf = (unitId) => unitId.replace(/_/g, "-");

// Build an asset-pipeline creature description from the manifest subject.
function buildDescription(subject, desc, chroma) {
  const s = subject ?? {};
  const hex = PAINT_HEX[chroma] ?? PAINT_HEX.green;
  const bg = `one single flat solid ${chroma} (${hex})`;
  const forbid = FORBID[chroma] ?? FORBID.green;
  const lines = [];
  lines.push(`# ${s.name ?? "Creature"} — creature design`, "");
  if (desc) lines.push(desc, "");
  lines.push("Anatomy and identity (must stay consistent in every image):", "");
  for (const [label, key] of [
    ["archetype", "archetype"], ["physique", "physique"], ["skin", "skin"],
    ["hair / eyes", "hair_eyes"], ["wardrobe", "wardrobe"], ["weapons", "weapons"],
    ["accessories", "accessories"], ["signature detail", "signature_detail"],
  ]) if (s[key]) lines.push(`- ${label}: ${s[key]}`);
  lines.push("");
  lines.push("Pose intent per animation (the pose template is a winged bird;",
    "translate its motion to THIS creature's anatomy — wings/crest map to",
    "this creature's arms/weapon/head, the bird's two-leg gait to this",
    "creature's own gait):", "");
  if (s.pose_idle) lines.push(`- idle: ${s.pose_idle}`);
  if (s.pose_attack_contact) lines.push(`- attack (contact frame): ${s.pose_attack_contact}`);
  if (s.pose_hit) lines.push(`- hit: ${s.pose_hit}`);
  if (s.pose_death) lines.push(`- death: ${s.pose_death}`);
  lines.push("");
  lines.push("Visual style:", "",
    "- clean 2.5D game sprite rendering: cel-shaded, thin dark outlines,",
    "  readable silhouette, low-to-medium detail, no painterly noise",
    "- full body, side view, facing right",
    `- background: ${bg}, no gradient, no floor, no shadow, no environment`,
    `- keep ${forbid} entirely OFF the character (chroma-key color)`, "");
  lines.push("Hard rules: no text, labels, watermark, border, or UI elements.",
    "Exactly one creature.", "");
  return lines.join("\n");
}

// Rewrite ONLY the chroma-dependent lines of an existing description, so
// a pre-existing / hand-edited description keeps everything else when the
// auto-selector swaps the chroma.
function setDescriptionChroma(text, chroma) {
  const hex = PAINT_HEX[chroma] ?? PAINT_HEX.green;
  const forbid = FORBID[chroma] ?? FORBID.green;
  return text
    .replace(/- background:.*$/m,
      `- background: one single flat solid ${chroma} (${hex}), no gradient, no floor, no shadow, no environment`)
    .replace(/- keep .* entirely OFF the character \(chroma-key color\)/m,
      `- keep ${forbid} entirely OFF the character (chroma-key color)`);
}

// Reference-derived, per-creature chroma. Render the identity reference
// on the pack-default chroma, then measure on the ACTUAL pixels how much
// of the body each chroma would erase; if the default collides (a green
// creature on green, a pink flower on magenta), swap to the safest
// colour, rewrite the description's background line, and drop the
// reference so it regenerates on the safe chroma. The choice is frozen
// in chroma.json, which every Python stage reads via chroma_known.py so
// the whole pipeline agrees. Returns the chosen chroma name.
function autoSelectChroma(cdir, slug, startChroma, descPath) {
  const sidecarPath = path.join(cdir, "chroma.json");
  // Idempotent: a previously-frozen choice wins (stable across re-runs).
  if (fs.existsSync(sidecarPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
      if (prev?.chosen && PAINT_HEX[prev.chosen]) {
        console.log(`  chroma: ${prev.chosen} (frozen in chroma.json)`);
        return prev.chosen;
      }
    } catch { /* fall through and re-pick */ }
  }

  const refPng = path.join(cdir, "images", "reference.png");
  // REUSE an existing reference. Auto-chroma only picks BEFORE the first
  // render — once a reference exists we keep it on its current chroma
  // (re-rolling a good ref just to shave a few collision px is wasteful
  // and discards art the user may want). Freeze the current chroma so the
  // sidecar is consistent; `--force-generate` re-renders to move chroma.
  if (fs.existsSync(refPng)) {
    const recheck = empiricalRecheck({
      alphaPng: refPng, currentChroma: startChroma, backgroundHex: PAINT_HEX[startChroma],
      profiles: PAINT_PROFILES, relImprovementFactor: 0.5,
    });
    const hint = (!recheck.safe && recheck.suggested && recheck.suggested !== startChroma)
      ? ` (collides; cleaner on ${recheck.suggested} — re-render with --force-generate to move it)` : "";
    console.log(`  chroma: reusing existing reference on ${startChroma}${hint}`);
    fs.writeFileSync(sidecarPath, `${JSON.stringify({
      chosen: startChroma, reason: "reused existing reference", swap_count: 0,
      candidate_scores: recheck.scoreboard ?? null, tried: [startChroma],
      updated_at: new Date().toISOString(),
    }, null, 2)}\n`);
    return startChroma;
  }

  console.log(`  chroma: rendering reference on ${startChroma} to measure collision…`);
  if (!run("bash", [path.join(NA, "scripts/generate_creature_ref.sh"), slug])) {
    console.log(`  chroma: reference render failed — keeping ${startChroma}`);
    return startChroma;
  }

  const recheck = empiricalRecheck({
    alphaPng: refPng,
    currentChroma: startChroma,
    backgroundHex: PAINT_HEX[startChroma],
    profiles: PAINT_PROFILES,
    // Relative gate ON for this INITIAL pick: we measure the ORIGINAL
    // reference against all three profile colours at once, so the
    // comparison is honest (the bleed problem only fools a post-swap
    // recheck of a freshly regenerated image, which this single-shot
    // pick never does). It catches a creature whose chroma collision is
    // under the 2% absolute floor but where another chroma is far
    // cleaner — e.g. a creature with green bioluminescence reads 1.4% on
    // green yet 0% on magenta, and must move to magenta.
    relImprovementFactor: 0.5,
  });

  let chosen = startChroma;
  let swapCount = 0;
  if (recheck.safe) {
    console.log(`  chroma: ${startChroma} safe — ${recheck.reason}`);
  } else if (recheck.suggested && PAINT_HEX[recheck.suggested]) {
    chosen = recheck.suggested;
    swapCount = 1;
    console.log(`  chroma: ${startChroma} collides — swap to ${chosen} (${recheck.reason})`);
    if (fs.existsSync(descPath)) {
      fs.writeFileSync(descPath, setDescriptionChroma(fs.readFileSync(descPath, "utf8"), chosen));
    }
    try { fs.rmSync(refPng); } catch { /* already gone */ }
  } else {
    console.log(`  chroma: ${startChroma} flagged but no safe alternative — keeping it (${recheck.reason})`);
  }

  fs.writeFileSync(sidecarPath, `${JSON.stringify({
    chosen,
    reason: recheck.reason ?? "",
    swap_count: swapCount,
    candidate_scores: recheck.scoreboard ?? null,
    tried: chosen === startChroma ? [startChroma] : [startChroma, chosen],
    updated_at: new Date().toISOString(),
  }, null, 2)}\n`);
  return chosen;
}

// Resolve a python interpreter that has numpy/scipy/PIL. The driver
// spawns with a minimal PATH, so bare `python3` is /usr/bin/python3
// (no numpy). Pin one that works so the asset-pipeline tools run.
function resolvePython() {
  const cands = [process.env.PYTHON, "python3",
    `${process.env.HOME}/miniconda3/bin/python3`,
    `${process.env.HOME}/anaconda3/bin/python3`,
    "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].filter(Boolean);
  for (const p of cands) {
    const r = spawnSync(p, ["-c", "import numpy, scipy, PIL"], { stdio: "ignore" });
    if (r.status === 0) return p;
  }
  return null;
}
const PYTHON = resolvePython();

function run(cmd, args, opts = {}) {
  const env = { ...process.env, ...(PYTHON ? { PYTHON } : {}), ...(opts.env ?? {}) };
  const r = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit", ...opts, env });
  return r.status === 0;
}
function runQuiet(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: repoRoot, encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const pack = manifest.packs.find((p) => p.packId === o.pack);
  if (!pack) { console.error(`pack ${o.pack} not in manifest`); process.exit(1); }
  const chroma = o.chroma ?? (pack._defaults?._chroma === "green" ? "green" : pack._defaults?._chroma) ?? "green";
  const done = JSON.parse(fs.readFileSync(LEDGER, "utf8")).done ?? {};

  // pending units = creature-sprite deliverables not yet ledgered
  let units = pack.assets
    .filter((a) => a._role === "creature-sprite" && /^unit:[^:]+:sprite$/.test(a.id))
    .map((a) => ({ unit: a.id.slice(5, -7), subject: a._subject, desc: a._desc }))
    .filter((u) => !done[`unit:${u.unit}:sprite`]);
  if (o.unit) units = units.filter((u) => u.unit === o.unit || slugOf(u.unit) === o.unit);
  units = units.slice(0, o.limit);

  console.log(`pack ${o.pack}: ${units.length} unit(s) to generate (chroma=${chroma})${o.dryRun ? " [DRY RUN]" : ""}`);
  if (!units.length) { console.log("nothing pending."); return; }

  const results = [];
  for (const u of units) {
    const slug = slugOf(u.unit);
    const cdir = path.join(NA, "creatures", slug);
    console.log(`\n=== ${u.unit} (${slug}) ===`);

    // 1. description.md
    const descPath = path.join(cdir, "description.md");
    if (!fs.existsSync(descPath)) {
      fs.mkdirSync(cdir, { recursive: true });
      fs.writeFileSync(descPath, buildDescription(u.subject, u.desc, chroma));
      console.log(`  wrote description.md`);
    } else console.log(`  description.md exists (kept)`);

    if (o.dryRun) { results.push({ unit: u.unit, status: "planned" }); continue; }

    // 1b. reference-derived per-creature chroma (freezes chroma.json).
    // Only when we are about to generate; an explicit --chroma override
    // pins the colour and skips auto-selection.
    const exportDir = path.join(cdir, "export");
    const willGenerate = o.generate && (o.force || !fs.existsSync(exportDir));
    if (willGenerate && !o.chroma) {
      autoSelectChroma(cdir, slug, chroma, descPath);
    }

    // 2. generation
    if (willGenerate) {
      console.log(`  generating (run_creature_pipeline.sh)…`);
      if (!run("bash", [path.join(NA, "scripts/run_creature_pipeline.sh"), slug])) {
        results.push({ unit: u.unit, status: "generate-failed" }); continue;
      }
    } else console.log(`  export exists or --no-generate (skip generation)`);

    // 3. adapter
    console.log(`  transcoding to pack (to_pack.py)…`);
    if (!run(PYTHON ?? "python3", [path.join(NA, "scripts/to_pack.py"), slug, "--unit", u.unit, "--pack", o.pack, "--repo", repoRoot])) {
      results.push({ unit: u.unit, status: "adapt-failed" }); continue;
    }

    // 4. validate + done
    const ids = [`unit:${u.unit}:reference`, `unit:${u.unit}:sprite`, `unit:${u.unit}:sprite:hiq`,
                 `unit:${u.unit}:portrait`, `unit:${u.unit}:icon`, `unit:${u.unit}:animset`];
    let allValid = true;
    for (const id of ids) {
      const r = runQuiet("node", ["scripts/assets.mjs", "validate", id]);
      // placeholder-sha warning is fine; only hard FAIL blocks
      if (/\bFAIL\b|✗/.test(r.out) && !/placeholder/.test(r.out)) { allValid = false; console.log(`  validate FAIL: ${id}`); }
    }
    if (!allValid) { results.push({ unit: u.unit, status: "validate-failed" }); continue; }
    for (const id of ids) run("node", ["scripts/assets.mjs", "done", id, "--note=generated via scripts/asset-pipeline"]);
    console.log(`  done: ${ids.length} assets ledgered`);
    results.push({ unit: u.unit, status: "ok" });
  }

  console.log(`\n=== summary ===`);
  for (const r of results) console.log(`  ${r.status.padEnd(16)} ${r.unit}`);
  const ok = results.filter((r) => r.status === "ok" || r.status === "planned").length;
  console.log(`${ok}/${results.length} ${o.dryRun ? "planned" : "completed"}`);
  process.exit(results.some((r) => /failed/.test(r.status)) ? 1 : 0);
}

main();
