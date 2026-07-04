import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { repoRoot } from "../lib/repo-utils.mjs";

const REAL_MANIFEST_PATH = path.join(repoRoot, "docs/planning/mvp-asset-deliverables.json");

// Test isolation: the assets.mjs CLI reads the manifest from
// ASSETS_MANIFEST_PATH and reads/writes the ledger at
// ASSETS_PROGRESS_PATH when those env vars are set. The test suite
// points both at temp paths in `before()` so the real repo files
// (docs/planning/mvp-asset-deliverables.json and
// docs/planning/mvp-asset-progress.json) are NEVER mutated by tests.
// Without this, a crashed test run could leave the real ledger empty.
let LEDGER_PATH = null;     // assigned in `before()`
let MANIFEST_PATH = null;   // assigned in `before()`

function runAssets(args, extraEnv = {}) {
  return spawnSync(process.execPath, ["scripts/assets.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

function runSeedTemplate(args, extraEnv = {}) {
  return spawnSync(process.execPath, ["scripts/seed-sprite-template.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

function magickInstalled() {
  return spawnSync("magick", ["-version"], { encoding: "utf8" }).status === 0;
}

async function createTestCells(dir, count = 12) {
  for (let i = 0; i < count; i += 1) {
    const hue = (i * 30) % 360;
    const r = spawnSync(
      "magick",
      ["-size", "120x120", `xc:hsl(${hue},80%,50%)`, path.join(dir, `cell-${i}.png`)],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(`failed to create test cell ${i}: ${r.stderr}`);
  }
}

async function createTestStrip(file, { width = 3072, height = 1024, pattern = "padded" } = {}) {
  const args = ["-size", `${width}x${height}`];
  if (pattern === "tight") {
    args.push("xc:red");
  } else {
    const cellW = Math.floor(width / 6);
    args.push("xc:none");
    for (let i = 0; i < 6; i += 1) {
      const hue = (i * 60) % 360;
      const xStart = i * cellW + Math.floor(cellW * 0.2);
      const xEnd = (i + 1) * cellW - Math.floor(cellW * 0.2);
      const yStart = Math.floor(height * 0.2);
      const yEnd = Math.floor(height * 0.8);
      args.push("-fill", `hsl(${hue},80%,50%)`, "-draw", `rectangle ${xStart},${yStart} ${xEnd},${yEnd}`);
    }
  }
  args.push(file);
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`failed to create test strip: ${r.stderr}`);
}

async function readLedger() {
  return JSON.parse(await fs.readFile(LEDGER_PATH, "utf8"));
}

async function writeEmptyLedger() {
  await fs.writeFile(
    LEDGER_PATH,
    `${JSON.stringify({ schemaVersion: 1, done: {} }, null, 2)}\n`,
    "utf8",
  );
}

// Read an asset's current resolved _dim / _cell_dim from the test
// fixture manifest. The values can drift from defaults because the
// responsive-cell flow on the codex driver mutates _cell_dim when a
// pose needs more room than the role default. Tests that assert on
// sheet sizes / cell sizes should read live values via this helper
// instead of hardcoding.
async function readSpriteDims(assetId) {
  const m = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
  let asset = null;
  for (const pack of m.packs ?? []) {
    for (const a of pack.assets ?? []) {
      if (a.id === assetId) { asset = a; break; }
    }
    if (asset) break;
  }
  if (!asset) throw new Error(`readSpriteDims: asset ${assetId} not in manifest`);
  const parseDim = (s) => {
    const [w, h] = String(s).split("x").map(Number);
    return { w, h };
  };
  return {
    dim: parseDim(asset._dim),
    cellDim: parseDim(asset._cell_dim),
  };
}

describe("scripts/assets.mjs", () => {
  let tmpDir = null;
  let manifestExists = false;

  before(async () => {
    // The real manifest is the source of truth for test fixtures
    // (specific ids like `unit:ash_scout:sprite`, `tile:terrain:grass`,
    // `music:town:emberwild` are asserted by these tests). Copy it
    // into a temp directory so tests read from a fixture, not the
    // canonical repo file.
    try {
      await fs.access(REAL_MANIFEST_PATH);
      manifestExists = true;
    } catch {
      manifestExists = false;
    }
    if (!manifestExists) return;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-test-fixture-"));
    MANIFEST_PATH = path.join(tmpDir, "mvp-asset-deliverables.json");
    LEDGER_PATH = path.join(tmpDir, "mvp-asset-progress.json");

    await fs.copyFile(REAL_MANIFEST_PATH, MANIFEST_PATH);

    // Point assets.mjs at the temp manifest + ledger via env vars.
    // Inherited by every runAssets() / runSeedTemplate() subprocess
    // through `{ ...process.env, ...extraEnv }`.
    process.env.ASSETS_MANIFEST_PATH = MANIFEST_PATH;
    process.env.ASSETS_PROGRESS_PATH = LEDGER_PATH;
  });

  beforeEach(async () => {
    if (!manifestExists) return;
    await writeEmptyLedger();
  });

  after(async () => {
    delete process.env.ASSETS_MANIFEST_PATH;
    delete process.env.ASSETS_PROGRESS_PATH;
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("manifest fixture is present (skip-guard)", () => {
    assert.ok(manifestExists, `expected ${REAL_MANIFEST_PATH} to exist`);
  });

  test("status: exits 0 and reports overall + per-pack + per-kind totals", () => {
    const r = runAssets(["status"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Overall: 0 \/ \d+/);
    assert.match(r.stdout, /Per pack:/);
    assert.match(r.stdout, /emberwild_faction\s+0 \/ \d+/);
    assert.match(r.stdout, /core\s+0 \/ \d+/);
    assert.match(r.stdout, /Per kind:/);
    assert.match(r.stdout, /image\s+0 \/ \d+/);
  });

  test("status --json: exits 0 and emits parseable JSON with required keys", () => {
    const r = runAssets(["status", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const payload = JSON.parse(r.stdout);
    assert.equal(typeof payload.total, "number");
    assert.equal(typeof payload.done, "number");
    assert.equal(typeof payload.pending, "number");
    assert.equal(payload.done + payload.pending, payload.total);
    assert.ok(payload.perPack && typeof payload.perPack === "object");
    assert.ok(payload.perKind && typeof payload.perKind === "object");
  });

  test("next (default): JSON on stdout, summary on stderr", () => {
    const r = runAssets(["next"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout);
    assert.ok(entry.id, "stdout should be parseable JSON with an id");
    assert.equal(typeof entry.path, "string");
    assert.equal(typeof entry.kind, "string");
    assert.match(r.stderr, /\[assets:next\]/);
    assert.match(r.stderr, /when done: npm run assets:done --/);
  });

  test("next --id-only: stdout is just the bare id, one line", () => {
    const r = runAssets(["next", "--id-only"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^[a-zA-Z0-9_:.-]+\n$/);
  });

  test("next --pack=core --kind=tile: filters scope correctly", () => {
    const r = runAssets(["next", "--pack=core", "--kind=tile"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout);
    assert.equal(entry.kind, "tile");
    assert.equal(entry._pack, "core");
    assert.match(entry.id, /^tile:/);
  });

  test("done <id>: writes ledger entry with ISO timestamp and prints the new next", async () => {
    const r = runAssets(["done", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /done: unit:ash_scout:sprite/);
    assert.match(r.stderr, /next: \S+\s+\(\d+ more after\)/);
    const ledger = await readLedger();
    assert.ok(ledger.done["unit:ash_scout:sprite"], "ledger should record the done entry");
    assert.match(ledger.done["unit:ash_scout:sprite"].at, /^\d{4}-\d{2}-\d{2}T/);
  });

  test("done then next: skips the done asset", () => {
    runAssets(["done", "unit:ash_scout:sprite"]);
    const r = runAssets(["next", "--id-only"]);
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(r.stdout.trim(), "unit:ash_scout:sprite");
  });

  test("done unknown id: exits 1 with error", () => {
    const r = runAssets(["done", "definitely:not:an:asset"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown asset id/);
  });

  test("done with no id: exits 2 and prints usage", () => {
    const r = runAssets(["done"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets done/);
  });

  test("reset <id>: returns a done asset to pending", async () => {
    runAssets(["done", "unit:ash_scout:sprite"]);
    const r = runAssets(["reset", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /reset: unit:ash_scout:sprite/);
    const ledger = await readLedger();
    assert.equal(ledger.done["unit:ash_scout:sprite"], undefined);
  });

  test("reset on pending id: exits 1 with informative error", () => {
    const r = runAssets(["reset", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Not marked done/);
  });

  test("show <id>: prints the asset entry with status field", () => {
    const r = runAssets(["show", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout);
    assert.equal(entry.id, "unit:ash_scout:sprite");
    assert.equal(entry._status, "pending");
  });

  test("show after done: status field becomes 'done' with timestamp", () => {
    runAssets(["done", "unit:ash_scout:sprite"]);
    const r = runAssets(["show", "unit:ash_scout:sprite"]);
    const entry = JSON.parse(r.stdout);
    assert.equal(entry._status, "done");
    assert.match(entry._doneAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  test("prompt for unit sprite: includes style anchor, palette hex, subject block, frame budget", async () => {
    const r = runAssets(["prompt", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Hand-painted 2D fantasy/);
    assert.match(r.stdout, /baseline-corridor style/);
    // ash_scout has a per-asset _cell_dim override in the manifest
    // (defaults to 96x96 but the sheet-QC / responsive-cell pipeline
    // can grow it to e.g. 112x112 if a pose needs more room — see
    // codex-asset-generation-loop.md § 5.6). Read the live dim from
    // the manifest to keep this test dim-agnostic.
    const { dim, cellDim } = await readSpriteDims("unit:ash_scout:sprite");
    assert.match(r.stdout, new RegExp(`Dimensions: ${cellDim.w}x${cellDim.h}`));
    assert.match(r.stdout, new RegExp(`Sheet: ${dim.w}x${dim.h}`));
    assert.match(r.stdout, /Anchor: pixel \(\d+,\d+\)/);
    assert.match(r.stdout, /Palette \(emberwild/);
    assert.match(r.stdout, /ember-orange #F25C29/);
    assert.match(r.stdout, /Forbidden colors:/);
    assert.match(r.stdout, /Frame budget:/);
    assert.match(r.stdout, /Animation sequences/);
    assert.match(r.stdout, /Subject \(what this specific asset depicts\):/);
    assert.match(r.stdout, /name: Ash Scout/);
    assert.match(r.stdout, /signature_detail:/);
  });

  test("prompt for unit-reference: inherited subject EXCLUDES action poses (only pose_idle survives)", () => {
    // The reference role uses _subject_ref to inherit the sprite's
    // subject, but the AI rendering the reference should see ONLY
    // the idle pose — every action-pose key (pose_attack_*, pose_hit,
    // pose_death) biases the calm-anchor render toward dynamic. See
    // the REFERENCE POSE CONTRACT note in scripts/assets.mjs.
    const r = runAssets(["prompt", "unit:ash_scout:reference"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Subject inherited from: unit:ash_scout:sprite/);
    assert.match(r.stdout, /Inherited details:/);
    // pose_idle survives — it's the relevant pose for an identity anchor.
    assert.match(r.stdout, /pose_idle:/);
    // pose_attack_*, pose_hit, pose_death are stripped.
    assert.doesNotMatch(r.stdout, /pose_attack/);
    assert.doesNotMatch(r.stdout, /pose_hit:/);
    assert.doesNotMatch(r.stdout, /pose_death:/);
    // Non-pose subject keys (name, archetype, physique, etc.) survive.
    assert.match(r.stdout, /name: Ash Scout/);
    assert.match(r.stdout, /archetype:/);
  });

  test("prompt for unit-sprite: action poses ARE included (no filter on the sprite role itself)", () => {
    // The filter only applies to inherited subject for unit-reference.
    // The sprite role's OWN subject still surfaces every pose key.
    const r = runAssets(["prompt", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pose_idle:/);
    assert.match(r.stdout, /pose_attack_contact:/);
    assert.match(r.stdout, /pose_hit:/);
    assert.match(r.stdout, /pose_death:/);
  });

  test("prompt for music: includes tempo, key, loop technique, per-track intent", () => {
    const r = runAssets(["prompt", "music:town:emberwild"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Orchestral medieval fantasy/);
    assert.match(r.stdout, /Tempo range:/);
    assert.match(r.stdout, /Loop: seamless/);
    assert.match(r.stdout, /tempo:\s+85 BPM/);
    assert.match(r.stdout, /key:\s+A minor/);
  });

  test("prompt for SFX: includes foley policy, channels, sample rate", () => {
    const r = runAssets(["prompt", "audio:ash_scout:attack"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Realistic foley/);
    assert.match(r.stdout, /Channels: 1/);
    assert.match(r.stdout, /Sample rate: 44100 Hz/);
  });

  test("prompt unknown id: exits 1", () => {
    const r = runAssets(["prompt", "definitely:not:an:asset"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown asset id/);
  });

  test("help: exits 0 and lists every subcommand", () => {
    const r = runAssets(["--help"]);
    assert.equal(r.status, 0, r.stderr);
    for (const sub of ["next", "done", "reset", "show", "status", "prompt"]) {
      assert.match(r.stdout, new RegExp(`\\b${sub}\\b`), `help should mention '${sub}'`);
    }
  });

  test("unknown subcommand: exits 2 and prints help", () => {
    const r = runAssets(["nosuchcommand"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Unknown subcommand/);
  });

  test("pack defaults flow into entries: emberwild asset inherits _palette", () => {
    const r = runAssets(["show", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout);
    assert.equal(entry._palette, "emberwild");
  });

  test("core pack: bare entries inherit _palette=neutral", () => {
    const r = runAssets(["show", "tile:terrain:grass"]);
    assert.equal(r.status, 0, r.stderr);
    const entry = JSON.parse(r.stdout);
    assert.equal(entry._palette, "neutral");
  });

  test("frame budget minimum: prompt lists 12 painted cells across 2 rows", () => {
    const r = runAssets(["prompt", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Frame budget: minimum/);
    assert.match(r.stdout, /12 painted cells produce 20 played frames/);
    assert.match(r.stdout, /Paint ONLY these cells/);
    assert.match(r.stdout, /cell index 0/);
    assert.match(r.stdout, /cell index 7.*CONTACT|cell index 7.*contact/);
    assert.match(r.stdout, /cell index 11/);
    // v2 4-group layout: idle uses 3 unique cells (cell 2 is the new
    // "neutral anchor" pose), so the idle sequence is now [0,1,2,1]
    // instead of the v1 [0,1,0,1] A/B oscillation.
    assert.match(r.stdout, /frames \[0,1,2,1\]/);
    assert.match(r.stdout, /Upgrade path:/);
  });

  // NOTE: tests for `target` and `polish` _frame_budget tiers were removed
  // when all unit sprites were flipped to `minimum` for the first-pass loop.
  // The buildPrompt code paths for target/polish remain in scripts/assets.mjs
  // for future use; re-add tests if the manifest assigns those tiers again.

  test("every unit sprite is currently _frame_budget=minimum (first-pass invariant)", () => {
    const r = runAssets(["status", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    // Spot-check known units from the manifest are minimum-tier.
    for (const id of ["unit:ember_archer:sprite", "unit:phoenix:sprite", "unit:warden:sprite"]) {
      const show = runAssets(["show", id]);
      assert.equal(show.status, 0, show.stderr);
      const entry = JSON.parse(show.stdout);
      assert.equal(entry._frame_budget, "minimum", `${id} should be minimum`);
    }
  });

  test("assemble: errors with no id (exit 2, usage)", () => {
    const r = runAssets(["assemble"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets assemble/);
  });

  test("assemble: errors when neither --strip-a/--strip-b nor --from is provided (exit 2)", () => {
    const r = runAssets(["assemble", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Need ONE of:.*--strip-a.*--strip-b.*--from/s);
  });

  test("assemble: errors when --strip-a is given without --strip-b (exit 2)", () => {
    const r = runAssets(["assemble", "unit:ash_scout:sprite", "--strip-a=/tmp/a.png"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Both --strip-a AND --strip-b are required/);
  });

  test("assemble: errors when both --strip-a/--strip-b and --from are provided (exit 2)", () => {
    const r = runAssets([
      "assemble", "unit:ash_scout:sprite",
      "--strip-a=/tmp/a.png", "--strip-b=/tmp/b.png", "--from=/tmp/x",
    ]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Use ONE of --strip-a.*--from.*not multiple/);
  });

  test("assemble: deprecated --strip flag exits 2 with a clear redirect message", () => {
    const r = runAssets(["assemble", "unit:ash_scout:sprite", "--strip=/tmp/x.png"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--strip is no longer supported/);
    assert.match(r.stderr, /Use --strip-a=.* --strip-b=/);
  });

  test("assemble: errors on unknown asset id (exit 1)", () => {
    const r = runAssets(["assemble", "definitely:not:real", "--from=/tmp"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown asset id/);
  });

  test("assemble: errors on role that doesn't use animation template", () => {
    const r = runAssets(["assemble", "unit:ash_scout:portrait", "--from=/tmp"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /doesn't use the animation template/);
  });

  // NOTE: removed `errors on target-tier sprite` test — no unit is currently
  // target-tier. The guard in cmdAssemble still rejects non-minimum tiers; if
  // a future change reintroduces target/polish, re-add a test that uses a
  // unit assigned that budget.

  test("assemble: composites 12 cells into a 576x480 RGBA sheet that validates clean", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const cellDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-cells-"));
    const packRoot = await fs.mkdtemp(path.join(os.tmpdir(), "assets-pack-"));
    try {
      await createTestCells(cellDir, 12);
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--from=${cellDir}`],
        { ASSETS_PACK_ROOT: packRoot },
      );
      // Sheet dim follows the live ash_scout _dim — responsive-cell
      // may have grown it past the role default.
      const { dim } = await readSpriteDims("unit:ash_scout:sprite");
      const dimRe = new RegExp(`${dim.w}x${dim.h}`);
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /assembled 12 cells/);
      assert.match(r.stdout, dimRe);
      assert.match(r.stdout, /sprite validation: (valid|warned)/);

      const outPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      const stat = await fs.stat(outPath);
      assert.ok(stat.size > 0, "output sheet should be non-empty");

      const ident = spawnSync(
        "magick",
        ["identify", "-format", "%wx%h colortype:%[channels]", outPath],
        { encoding: "utf8" },
      );
      assert.equal(ident.status, 0, ident.stderr);
      assert.match(ident.stdout, new RegExp(`^${dim.w}x${dim.h}`));
      assert.match(ident.stdout, /rgba|srgba/i);
    } finally {
      await fs.rm(cellDir, { recursive: true, force: true });
      await fs.rm(packRoot, { recursive: true, force: true });
    }
  });

  test("assemble: respects --out flag", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const cellDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-cells-"));
    const outFile = path.join(os.tmpdir(), `assets-test-sheet-${Date.now()}.png`);
    try {
      await createTestCells(cellDir);
      const r = runAssets([
        "assemble",
        "unit:ash_scout:sprite",
        `--from=${cellDir}`,
        `--out=${outFile}`,
        "--no-validate",
      ]);
      assert.equal(r.status, 0, r.stderr);
      const stat = await fs.stat(outFile);
      assert.ok(stat.size > 0);
    } finally {
      await fs.rm(cellDir, { recursive: true, force: true });
      await fs.rm(outFile, { force: true });
    }
  });

  test("assemble: errors when cell file is missing (12-cell mode)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const cellDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-partial-cells-"));
    try {
      await createTestCells(cellDir, 11);
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--from=${cellDir}`, "--no-validate"],
        { ASSETS_PACK_ROOT: await fs.mkdtemp(path.join(os.tmpdir(), "pack-")) },
      );
      assert.equal(r.status, 1);
      assert.match(r.stderr, /missing cell file.*cell-11\.png/);
    } finally {
      await fs.rm(cellDir, { recursive: true, force: true });
    }
  });

  test("assemble --strip-a/--strip-b: slices both strips, composites 12 cells, writes animset", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strips-"));
    const stripA = path.join(tmp, "strip-a.png");
    const stripB = path.join(tmp, "strip-b.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 3072, height: 1024, pattern: "padded" });
      await createTestStrip(stripB, { width: 3072, height: 1024, pattern: "padded" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /assembled 12 cells/);
      assert.match(r.stdout, /wrote animset to/);
      assert.match(r.stdout, /idle, move, attack, hit, death/);

      const spritePath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      const animsetPath = path.join(packRoot, "emberwild_faction/animations/ash-scout.anim.json");
      assert.ok((await fs.stat(spritePath)).size > 0, "sprite sheet should exist");

      const animset = JSON.parse(await fs.readFile(animsetPath, "utf8"));
      assert.equal(animset.id, "unit:ash_scout:animset");
      assert.equal(animset.spriteSheetAssetId, "unit:ash_scout:sprite");
      // frameSize follows the live ash_scout _cell_dim — responsive-cell
      // may have grown it past the role default. The animset MUST match
      // the assembled sheet's cell size or the runtime will read off-grid.
      const { cellDim } = await readSpriteDims("unit:ash_scout:sprite");
      assert.equal(animset.frameSize.width, cellDim.w);
      assert.equal(animset.frameSize.height, cellDim.h);
      // v2 4-group layout (see mvp-asset-deliverables.json#minimum_viable_pattern.sequences):
      // idle now cycles 3 unique cells (cell 2 = neutral anchor), and
      // move is the locomotion group's strideA/passing/strideB triad.
      assert.deepEqual(animset.sequences.idle.frames, [0, 1, 2, 1]);
      assert.deepEqual(animset.sequences.move.frames, [3, 4, 5, 4]);
      assert.deepEqual(animset.sequences.attack.frames, [6, 7, 7, 8]);
      assert.deepEqual(animset.sequences.death.frames, [10, 11, 11, 11]);
      assert.deepEqual(animset.sequences.hit.frames, [9, 0]);
      const footstepEvents = animset.sequences.move.events.filter((e) => e.kind === "sound");
      assert.ok(footstepEvents.length > 0, "move should have footstep events");
      assert.equal(footstepEvents[0].ref, "audio:ash_scout:footstep");
      const attackSound = animset.sequences.attack.events.find((e) => e.kind === "sound");
      assert.equal(attackSound.ref, "audio:ash_scout:attack");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --strip-a/--strip-b --no-animset: writes sprite only, skips animset", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strips-noanim-"));
    const stripA = path.join(tmp, "strip-a.png");
    const stripB = path.join(tmp, "strip-b.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 3072, height: 1024, pattern: "padded" });
      await createTestStrip(stripB, { width: 3072, height: 1024, pattern: "padded" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`, "--no-animset", "--no-validate"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /wrote animset/);
      const animsetPath = path.join(packRoot, "emberwild_faction/animations/ash-scout.anim.json");
      let exists = true;
      try { await fs.stat(animsetPath); } catch { exists = false; }
      assert.equal(exists, false, "animset should NOT be written when --no-animset");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --strip-a: errors when strip-a file is missing", () => {
    const r = runAssets([
      "assemble", "unit:ash_scout:sprite",
      "--strip-a=/definitely/not/here.png", "--strip-b=/tmp/x.png",
      "--no-validate",
    ]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /strip-A file not found/);
  });

  test("seed-template: composites the scaled reference into the INNER square of each cell", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-seed-template-"));
    const reference = path.join(tmp, "reference-raw.png");
    try {
      const create = spawnSync(
        "magick",
        [
          "-size", "512x512", "xc:#00ff00",
          "-fill", "#2b2420", "-draw", "ellipse 256,300 65,160 0,360",
          "-fill", "#c9b27a", "-draw", "circle 256,130 304,130",
          reference,
        ],
        { encoding: "utf8" },
      );
      assert.equal(create.status, 0, create.stderr);

      const r = runSeedTemplate([
        `--reference=${reference}`,
        "--type=humanoid",
        "--chroma=green",
        `--out-dir=${tmp}`,
        "--json",
      ]);
      assert.equal(r.status, 0, r.stderr);
      const payload = JSON.parse(r.stdout);
      assert.equal(payload.seededTemplate, path.relative(repoRoot, path.join(tmp, "seeded-template.png")));
      for (const name of [
        "template-source.png",
        "template-redrawn.png",
        "reference-alpha.png",
        "reference-safezone.png",
        "seeded-template.png",
      ]) {
        await fs.access(path.join(tmp, name));
      }

      const identify = spawnSync(
        "magick",
        ["identify", "-format", "%wx%h", path.join(tmp, "seeded-template.png")],
        { encoding: "utf8" },
      );
      assert.equal(identify.status, 0, identify.stderr);
      // Default cells=3, v4 chroma-tinted frame layout (single chroma
      // fill + thin chroma-tinted frame around each 272×272 cell safe
      // zone) → 1086×362. See seed-sprite-template.mjs LAYOUT.
      assert.equal(identify.stdout, "1086x362");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("seed-template: rejects empty references so silent paste failures fail loud", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-seed-template-empty-"));
    const reference = path.join(tmp, "reference-empty.png");
    try {
      const create = spawnSync(
        "magick",
        ["-size", "512x512", "xc:none", reference],
        { encoding: "utf8" },
      );
      assert.equal(create.status, 0, create.stderr);

      const r = runSeedTemplate([
        `--reference=${reference}`,
        "--type=humanoid",
        "--chroma=green",
        `--out-dir=${tmp}`,
        "--reference-key=none",
      ]);
      assert.equal(r.status, 1, `expected non-zero exit; stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stderr, /anchor-box cutout looks empty/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --strict: fails (exit 1) on tight strips where characters touch cell boundaries", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strict-tight-"));
    const stripA = path.join(tmp, "strip-a.png");
    const stripB = path.join(tmp, "strip-b.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 3072, height: 1024, pattern: "tight" });
      await createTestStrip(stripB, { width: 3072, height: 1024, pattern: "tight" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`, "--no-validate", "--no-animset", "--strict"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 1, `expected exit 1 (strict clip), got ${r.status}\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /\[FAIL\] slice-clipping detected/);
      assert.match(r.stdout, /clip-affected cells \(machine-readable\)/);
      assert.match(r.stdout, /CLIP_CELL=\d/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble without --strict: exit 0 (warns but allows) on tight strips", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-warn-tight-"));
    const stripA = path.join(tmp, "strip-a.png");
    const stripB = path.join(tmp, "strip-b.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 3072, height: 1024, pattern: "tight" });
      await createTestStrip(stripB, { width: 3072, height: 1024, pattern: "tight" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`, "--no-validate", "--no-animset"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /\[WARN\] slice-clipping detected/);
      assert.doesNotMatch(r.stdout, /CLIP_CELL=/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --strict: exit 0 (no clip warnings) on properly padded strips", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strict-clean-"));
    const stripA = path.join(tmp, "strip-a.png");
    const stripB = path.join(tmp, "strip-b.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 3072, height: 1024, pattern: "padded" });
      await createTestStrip(stripB, { width: 3072, height: 1024, pattern: "padded" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`, "--no-validate", "--no-animset", "--strict"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `expected exit 0 (clean strips), got ${r.status}\n${r.stdout}\n${r.stderr}`);
      assert.doesNotMatch(r.stdout, /\[FAIL\]/);
      assert.doesNotMatch(r.stdout, /CLIP_CELL=/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --strict: warns/fails when strip aspect ratio is off-target", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-aspect-"));
    const stripA = path.join(tmp, "strip-a-square.png");
    const stripB = path.join(tmp, "strip-b-square.png");
    const packRoot = path.join(tmp, "packs");
    try {
      await createTestStrip(stripA, { width: 1024, height: 1024, pattern: "padded" });
      await createTestStrip(stripB, { width: 1024, height: 1024, pattern: "padded" });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--strip-a=${stripA}`, `--strip-b=${stripB}`, "--no-validate", "--no-animset", "--strict"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 1, `expected exit 1 (aspect off + strict), got ${r.status}\n${r.stdout}`);
      assert.match(r.stdout, /strip aspect ratio.*off-target/i);
      assert.match(r.stdout, /ASPECT_OFF_STRIP=A/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("flip-cell: mirrors a single cell horizontally (asymmetric source round-trips by flipping twice)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-flip-cell-"));
    try {
      // Build a 3-cell strip with a 50px-wide red square FAR LEFT in cell 1
      // (the middle cell). Flipping cell 1 should move the square FAR RIGHT.
      const stripW = 900;
      const stripH = 300;
      const cellW = 300;
      const src = path.join(tmp, "strip.png");
      const buildR = spawnSync("magick", [
        "-size", `${stripW}x${stripH}`, "xc:none",
        "-fill", "red", "-draw", `rectangle ${cellW + 10},100 ${cellW + 60},200`,
        src,
      ], { encoding: "utf8" });
      assert.equal(buildR.status, 0, buildR.stderr);

      const out = path.join(tmp, "flipped.png");
      const r = runAssets(["flip-cell", src, "--cell=1", `--out=${out}`, "--cells=3"]);
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);

      const probeLeft = spawnSync("magick", [out, "-format", "%[pixel:p{315,150}]", "info:"], { encoding: "utf8" });
      const probeRight = spawnSync("magick", [out, "-format", "%[pixel:p{585,150}]", "info:"], { encoding: "utf8" });
      assert.equal(probeLeft.status, 0);
      assert.equal(probeRight.status, 0);
      assert.match(probeRight.stdout, /srgba?\(255,0,0,1\)|srgb\(255,0,0\)/, `expected red at FAR RIGHT of cell 1 after flip; got ${probeRight.stdout}`);
      assert.match(probeLeft.stdout, /srgba?\(0,0,0,0\)/, `expected transparent at FAR LEFT of cell 1 after flip; got ${probeLeft.stdout}`);

      // Round-trip: flip the flipped cell again, should restore original.
      const out2 = path.join(tmp, "double-flipped.png");
      const r2 = runAssets(["flip-cell", out, "--cell=1", `--out=${out2}`, "--cells=3"]);
      assert.equal(r2.status, 0);
      const restoredLeft = spawnSync("magick", [out2, "-format", "%[pixel:p{315,150}]", "info:"], { encoding: "utf8" });
      assert.match(restoredLeft.stdout, /srgba?\(255,0,0,1\)|srgb\(255,0,0\)/, "double-flip should restore original FAR LEFT red");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("flip-cell: exits 2 on missing args; exits 1 on missing strip file", () => {
    let r = runAssets(["flip-cell"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets flip-cell/);

    r = runAssets(["flip-cell", "/some/strip.png", "--out=/tmp/out.png"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--cell=<index> is required/);

    r = runAssets(["flip-cell", "/some/strip.png", "--cell=0"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--out=<dst-path> is required/);

    r = runAssets(["flip-cell", "/definitely/not/here.png", "--cell=0", "--out=/tmp/out.png"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /strip file not found/);
  });

  test("assemble --groups: honors per-asset _painted_cells_overrides.target_fill (cell 0 shrunk to 0.5)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-override-fill-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // First, write a per-asset override on cell 0 (target_fill=0.5).
      runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=0.5"]);
      // Now build 4 synthetic group strips with a square pose in each cell.
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);

      // Read the hi-Q sheet and measure cell 0 vs cell 1. The hi-Q cell is
      // NOT assumed square/192px: ash_scout carries a per-asset _cell_dim
      // override, so derive the cell box from the sheet (creature-sprite
      // grid = 6 cols × 5 rows), exactly like the height-equalize test.
      const hiqPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout-hiq.png");
      const cellMaxAxis = (cellIdx) => {
        const dim = spawnSync("magick", ["identify", "-format", "%w %h", hiqPath], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);
        const cellW = Math.floor(dim[0] / 6);
        const cellH = Math.floor(dim[1] / 5);
        const col = cellIdx % 6;
        const row = Math.floor(cellIdx / 6);
        const r = spawnSync("magick", [hiqPath, "-crop", `${cellW}x${cellH}+${col * cellW}+${row * cellH}`, "+repage", "-background", "none", "-format", "%@", "info:"], { encoding: "utf8" });
        const m = r.stdout.trim().match(/^(\d+)x(\d+)/);
        assert.ok(m, `bbox parse failed for cell ${cellIdx}; got ${r.stdout}`);
        return Math.max(Number(m[1]), Number(m[2]));
      };
      const max0 = cellMaxAxis(0); // target_fill=0.5
      const max1 = cellMaxAxis(1); // default target_fill=0.92
      // Cell 0 is scaled by 0.5 fill vs cell 1's 0.92, so it must be markedly
      // smaller AND its max-axis should track the 0.5/0.92 fill ratio.
      assert.ok(max0 < max1 * 0.7, `cell 0 max-axis ${max0} should be < 70% of cell 1 max-axis ${max1}`);
      const expected0 = max1 * (0.5 / 0.92);
      assert.ok(Math.abs(max0 - expected0) < expected0 * 0.25, `cell 0 max-axis ${max0} should track the 0.5/0.92 fill ratio (~${expected0.toFixed(0)})`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: intra-phase height-equalize shrinks a tall outlier frame; --no-height-equalize disables it", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-heq-"));
    try {
      runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all"]);
      const stripW = 1086;
      const stripH = 362;
      // idle strip (g=1) cell 2 is drawn TALLER than cells 0,1 (a head-up
      // analog → a height outlier within its phase); all other cells uniform.
      const buildStrips = async (dir) => {
        await fs.mkdir(dir, { recursive: true });
        const paths = [];
        for (let g = 1; g <= 4; g += 1) {
          const file = path.join(dir, `g${g}.png`);
          const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
          for (let i = 0; i < 3; i += 1) {
            const xCenter = 181 + i * 362;
            const halfH = ((g === 1 && i === 2) || (g === 4 && i === 0)) ? 115 : 80; // idle cell 2 + death cell 9 are taller
            args.push("-draw", `rectangle ${xCenter - 70},${181 - halfH} ${xCenter + 70},${181 + halfH}`);
          }
          args.push(file);
          assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
          paths.push(file);
        }
        return paths.map((p, i) => `${i + 1}=${p}`).join(",");
      };
      const cellHeight = (hiqPath, cellIdx) => {
        // Derive the cell box from the sheet (creature-sprite grid = 6 cols × 5
        // rows); the role's hi-Q cell is NOT assumed square or 192px.
        const dim = spawnSync("magick", ["identify", "-format", "%w %h", hiqPath], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);
        const cellW = Math.floor(dim[0] / 6);
        const cellH = Math.floor(dim[1] / 5);
        const col = cellIdx % 6;
        const row = Math.floor(cellIdx / 6);
        const r = spawnSync("magick", [hiqPath, "-crop", `${cellW}x${cellH}+${col * cellW}+${row * cellH}`, "+repage", "-channel", "A", "-threshold", "50%", "+channel", "-trim", "-format", "%h", "info:"], { encoding: "utf8" });
        return Number.parseInt(r.stdout.trim(), 10) || 0;
      };

      // (1) --no-height-equalize: the tall idle frame keeps its height.
      const packOff = path.join(tmp, "pack-off");
      const gOff = await buildStrips(path.join(tmp, "off"));
      const rOff = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${gOff}`, "--no-height-equalize", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packOff },
      );
      assert.equal(rOff.status, 0, `stdout=${rOff.stdout}\nstderr=${rOff.stderr}`);
      assert.doesNotMatch(rOff.stdout, /\[height-equalize\]/, "--no-height-equalize must suppress the pass");
      const off2 = cellHeight(path.join(packOff, "emberwild_faction/assets/sprites/ash-scout-hiq.png"), 2);

      // (2) default: the tall outlier is shrunk toward the group median.
      const packOn = path.join(tmp, "pack-on");
      const gOn = await buildStrips(path.join(tmp, "on"));
      const rOn = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${gOn}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packOn },
      );
      assert.equal(rOn.status, 0, `stdout=${rOn.stdout}\nstderr=${rOn.stderr}`);
      assert.match(rOn.stdout, /\[height-equalize\].*cell 2/, "height-equalize should flag the tall cell 2");
      const on2 = cellHeight(path.join(packOn, "emberwild_faction/assets/sprites/ash-scout-hiq.png"), 2);
      assert.ok(on2 > 0 && off2 > 0 && on2 < off2, `height-equalize should shrink tall cell 2 (on=${on2} vs off=${off2})`);
      // A tall outlier in a ONE-SHOT phase (death strip = cells 9–11) is NOT
      // equalized — death/combat have intentional height progression
      // (recoil → fall → lie), so only loop phases (idle, locomotion) qualify.
      assert.doesNotMatch(rOn.stdout, /cell 9/, "height-equalize must skip the one-shot death phase");
      const on9 = cellHeight(path.join(packOn, "emberwild_faction/assets/sprites/ash-scout-hiq.png"), 9);
      const off9 = cellHeight(path.join(packOff, "emberwild_faction/assets/sprites/ash-scout-hiq.png"), 9);
      assert.equal(on9, off9, `death-strip cell 9 must NOT be height-equalized (on=${on9} off=${off9})`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: interior-hole repair fills chroma-key holes; --no-hole-fill disables it", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const { computeHoleMask } = await import("../lib/hole-fill.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-holefill-asm-"));
    try {
      // Start from a clean override map so cell-0 isn't pre-scaled by a
      // sibling test's leftover override (assertions are relative, but this
      // keeps the fixture deterministic).
      runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all"]);
      const stripW = 1086;
      const stripH = 362;
      // Each cell is a filled body rectangle with a TRANSPARENT interior hole
      // punched into its centre via the alpha channel (black on A = clear) —
      // simulating a chroma-key casualty (fur that matched the key dropped out).
      const buildStrips = async (dir) => {
        await fs.mkdir(dir, { recursive: true });
        const paths = [];
        for (let g = 1; g <= 4; g += 1) {
          const file = path.join(dir, `g${g}.png`);
          const bodyDraws = [];
          const holeDraws = [];
          for (let i = 0; i < 3; i += 1) {
            const xCenter = 181 + i * 362;
            bodyDraws.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
            holeDraws.push("-draw", `rectangle ${xCenter - 18},150 ${xCenter + 18},200`);
          }
          // DstOut composite: the white hole-layer rectangles erase (make
          // transparent) the body beneath them — a reliable interior punch.
          const args = [
            "(", "-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733", ...bodyDraws, ")",
            "(", "-size", `${stripW}x${stripH}`, "xc:none", "-fill", "white", ...holeDraws, ")",
            "-compose", "DstOut", "-composite", file,
          ];
          assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
          paths.push(file);
        }
        return paths.map((p, i) => `${i + 1}=${p}`).join(",");
      };
      const holesInCell0 = (hiqPath) => {
        // Derive the cell box from the sheet (6 cols × 5 rows); the hi-Q
        // cell carries a per-asset _cell_dim override and is not 192px, so a
        // fixed 192-crop would miss the centred interior hole entirely.
        const dim = spawnSync("magick", ["identify", "-format", "%w %h", hiqPath], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number);
        const cellW = Math.floor(dim[0] / 6);
        const cellH = Math.floor(dim[1] / 5);
        const dump = spawnSync("magick", [hiqPath, "-crop", `${cellW}x${cellH}+0+0`, "+repage", "-depth", "8", "RGBA:-"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
        assert.equal(dump.status, 0);
        const n = cellW * cellH;
        const alpha = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) alpha[i] = dump.stdout[i * 4 + 3];
        return computeHoleMask(alpha, cellW, cellH).holePx;
      };

      // (1) --no-hole-fill: punched holes survive into the sheet.
      const packOff = path.join(tmp, "pack-off");
      const groupsOff = await buildStrips(path.join(tmp, "off"));
      const rOff = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsOff}`, "--no-hole-fill", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packOff },
      );
      assert.equal(rOff.status, 0, `stdout=${rOff.stdout}\nstderr=${rOff.stderr}`);
      assert.doesNotMatch(rOff.stdout, /\[hole-fill\]/, "--no-hole-fill must suppress the repair");
      const holesOff = holesInCell0(path.join(packOff, "emberwild_faction/assets/sprites/ash-scout-hiq.png"));
      assert.ok(holesOff > 0, `without hole-fill cell 0 should keep interior holes; got ${holesOff}`);

      // (2) default: holes are repaired before assembly + measurement.
      const packOn = path.join(tmp, "pack-on");
      const groupsOn = await buildStrips(path.join(tmp, "on"));
      const rOn = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsOn}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packOn },
      );
      assert.equal(rOn.status, 0, `stdout=${rOn.stdout}\nstderr=${rOn.stderr}`);
      assert.match(rOn.stdout, /\[hole-fill\] repaired chroma-key casualties/, "hole-fill report expected");
      const holesOn = holesInCell0(path.join(packOn, "emberwild_faction/assets/sprites/ash-scout-hiq.png"));
      assert.ok(holesOn < holesOff, `hole-fill should reduce interior holes (on=${holesOn} vs off=${holesOff})`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: honors per-asset _painted_cells_overrides.cell_padding_px (cell 0 inset by 40px)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-override-padding-"));
    const packRoot = path.join(tmp, "packs");
    try {
      runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=2", "--padding-px=40"]);
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      // Cell 2 has padding=40 (both axes); cells 0/1 have none. The 40-px
      // inset shrinks cell 2's usable box vs an un-padded cell. We assert that
      // RELATIVE reduction (clear + bounded) rather than a brittle absolute
      // pixel target, since the absolute fill-scale is content-derived.
      const { cellDim: hiqCell } = await readSpriteDims("unit:ash_scout:sprite:hiq");
      const hiqPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout-hiq.png");
      const maxAxisOf = (cellIdx) => {
        const rr = spawnSync(
          "magick",
          [hiqPath, "-crop", `${hiqCell.w}x${hiqCell.h}+${cellIdx * hiqCell.w}+0`, "+repage", "-background", "none", "-format", "%@", "info:"],
          { encoding: "utf8" },
        );
        const mm = rr.stdout.trim().match(/^(\d+)x(\d+)/);
        return mm ? Math.max(Number(mm[1]), Number(mm[2])) : 0;
      };
      const maxPadded = maxAxisOf(2); // padding=40
      const maxPlain = maxAxisOf(0); // no padding (same target_fill)
      assert.ok(maxPadded > 0 && maxPlain > 0, `bbox parse failed; padded=${maxPadded} plain=${maxPlain}`);
      assert.ok(maxPadded < maxPlain * 0.9, `padded cell 2 (${maxPadded}) should be clearly smaller than un-padded cell 0 (${maxPlain})`);
      assert.ok(maxPadded > maxPlain * 0.3, `padded cell 2 (${maxPadded}) should not be collapsed vs cell 0 (${maxPlain})`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  // Build four synthetic group strips at the given dimensions. Each strip
  // holds three same-size poses (one per cell). Returns the --groups arg.
  async function makeGroupStrips(dir, { stripW, stripH }) {
    const stripPaths = [];
    const cw = stripW / 3;
    const poseHalfW = Math.round(cw * 0.22);
    const yTop = Math.round(stripH * 0.224);
    const yBot = Math.round(stripH * 0.776);
    for (let g = 1; g <= 4; g += 1) {
      const file = path.join(dir, `g${g}.png`);
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
      for (let i = 0; i < 3; i += 1) {
        const xCenter = Math.round(cw * (i + 0.5));
        args.push("-draw", `rectangle ${xCenter - poseHalfW},${yTop} ${xCenter + poseHalfW},${yBot}`);
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
      stripPaths.push(file);
    }
    return stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");
  }

  test("assemble --groups: normalizes oversized strips to the layout height before measuring", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strip-normalize-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Real-world failure mode: image_gen returns every strip at 2× the
      // seed template (2172×724); the codex agent then inconsistently
      // downscales only SOME of them. A mixed-resolution set poisons the
      // cross-cell torso-mass median (a 2× strip carries ~4× the pixel
      // mass for the same creature). The assembler must resize each strip
      // to the layout height (362) first so the medians are comparable.
      const groupsArg = await makeGroupStrips(tmp, { stripW: 2172, stripH: 724 });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /\[strip-normalize\] resized 4 strip\(s\) to uniform height 362px/);
      // 2:1 aspect preserved on resize (2172×724 → 1086×362).
      assert.match(r.stdout, /2172x724 → 1086x362/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: leaves already-correct-height strips untouched (no normalize)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strip-nonorm-"));
    const packRoot = path.join(tmp, "packs");
    try {
      const groupsArg = await makeGroupStrips(tmp, { stripW: 1086, stripH: 362 });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.doesNotMatch(r.stdout, /\[strip-normalize\]/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: --no-strip-normalize opts out even for oversized strips", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-strip-optout-"));
    const packRoot = path.join(tmp, "packs");
    try {
      const groupsArg = await makeGroupStrips(tmp, { stripW: 2172, stripH: 724 });
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-strip-normalize", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.doesNotMatch(r.stdout, /\[strip-normalize\]/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("override-cell: writes a per-asset cell override block to the manifest", async () => {
    const r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=5", "--target-fill=0.7", "--padding-px=12", "--direction=left"]);
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stdout, /override-cell unit:ash_scout:sprite cell 5:/);

    const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    let asset = null;
    for (const pack of manifest.packs) {
      for (const a of pack.assets) {
        if (a.id === "unit:ash_scout:sprite") asset = a;
      }
    }
    assert.ok(asset, "ash_scout sprite asset should be in the manifest");
    assert.ok(asset._painted_cells_overrides, "asset should have _painted_cells_overrides map");
    const cellOverride = asset._painted_cells_overrides["5"];
    assert.ok(cellOverride, "cell 5 override should be present");
    assert.equal(cellOverride.target_fill, 0.7);
    assert.equal(cellOverride.cell_padding_px, 12);
    assert.equal(cellOverride.direction, "left");
  });

  test("override-cell: --airborne=true/false writes a per-cell airborne override", async () => {
    let r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=4", "--airborne=true"]);
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    let manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    let asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    assert.equal(asset._painted_cells_overrides["4"].airborne, true);
    // false is a valid value (forces a flyer's frame back to grounded)
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=4", "--airborne=false"]);
    assert.equal(r.status, 0);
    manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    assert.equal(asset._painted_cells_overrides["4"].airborne, false);
    // invalid value rejected
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=4", "--airborne=maybe"]);
    assert.equal(r.status, 2, "non-boolean --airborne must be rejected");
  });

  test("override-cell: merges new fields with existing override (preserves untouched keys)", async () => {
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=3", "--target-fill=0.8"]);
    const r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=3", "--direction=right"]);
    assert.equal(r.status, 0, r.stderr);
    const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    let asset = null;
    for (const pack of manifest.packs) {
      for (const a of pack.assets) {
        if (a.id === "unit:ash_scout:sprite") asset = a;
      }
    }
    const cellOverride = asset._painted_cells_overrides["3"];
    assert.equal(cellOverride.target_fill, 0.8, "first call's target_fill must be preserved");
    assert.equal(cellOverride.direction, "right", "second call must add direction");
  });

  test("override-cell: validates --target-fill range, --padding-px non-negative, --direction enum", () => {
    // Upper bound is 1.5 (loosened from 1.0) to support enlarge actions
    // from the QC loop. 1.5 itself is accepted; > 1.5 is rejected.
    let r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=1.6"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--target-fill must be in \(0, 1\.5\]/);

    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--padding-px=-5"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--padding-px must be a non-negative integer/);

    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--direction=sideways"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--direction must be "left" or "right"/);

    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /at least one of/);

    r = runAssets(["override-cell", "definitely:not:real", "--cell=0", "--target-fill=0.5"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown asset id/);
  });

  test("override-cell: --target-fill=1.5 is accepted (loosened upper bound for QC enlarge actions)", async () => {
    const r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=3", "--target-fill=1.5"]);
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    const asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    assert.equal(asset._painted_cells_overrides["3"].target_fill, 1.5);
  });

  test("override-cell: --multiply-target-fill reads current effective target_fill and writes the product", async () => {
    // Step 1: no existing override → multiplier acts on DEFAULT_CELL_FILL (0.92).
    let r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=9", "--multiply-target-fill=0.5"]);
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    let manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    let asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    // 0.92 * 0.5 = 0.46
    assert.equal(asset._painted_cells_overrides["9"].target_fill, 0.46);

    // Step 2: subsequent multiply reads the existing override.
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=9", "--multiply-target-fill=2.0"]);
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    // 0.46 * 2.0 = 0.92
    assert.equal(asset._painted_cells_overrides["9"].target_fill, 0.92);

    // Step 3: clamp at 1.5 upper bound (0.92 * 3.0 = 2.76 → clamped to 1.5).
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=9", "--multiply-target-fill=3.0"]);
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
    asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    assert.equal(asset._painted_cells_overrides["9"].target_fill, 1.5);
  });

  test("override-cell: --clear removes one cell; --clear-all removes the whole map", async () => {
    const read = async () => {
      const m = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      return m.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
    };
    // The fixture manifest is shared across tests (beforeEach resets only
    // the ledger), so prior tests may have left overrides — start clean.
    runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all"]);
    // Seed two cell overrides.
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=0.5"]);
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=1", "--target-fill=0.8"]);
    let asset = await read();
    assert.deepEqual(Object.keys(asset._painted_cells_overrides).sort(), ["0", "1"]);

    // --clear drops only the named cell; the sibling survives.
    let r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--clear"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cell 0: cleared/);
    asset = await read();
    assert.deepEqual(Object.keys(asset._painted_cells_overrides), ["1"]);

    // Clearing the final cell deletes the now-empty map (not a bare {}).
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=1", "--clear"]);
    assert.equal(r.status, 0, r.stderr);
    asset = await read();
    assert.equal(Object.prototype.hasOwnProperty.call(asset, "_painted_cells_overrides"), false,
      "emptying the override map should delete the key entirely");

    // --clear on a cell with no override is a no-op (exit 0).
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=2", "--clear"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /no override to clear/);

    // Re-seed three, then --clear-all wipes them all in one shot.
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=0.5"]);
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=1", "--target-fill=0.6"]);
    runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=2", "--target-fill=0.7"]);
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cleared all 3 per-cell override\(s\)/);
    asset = await read();
    assert.equal(Object.prototype.hasOwnProperty.call(asset, "_painted_cells_overrides"), false);

    // --clear-all with nothing to clear is a no-op (exit 0).
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /no per-cell overrides to clear/);
  });

  test("override-cell: --clear/--clear-all reject update flags and a cell-less --clear", () => {
    // --clear (single cell) still needs a cell index.
    let r = runAssets(["override-cell", "unit:ash_scout:sprite", "--clear"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--cell=<index> is required/);

    // Mutual exclusivity: a clear cannot carry an update flag.
    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--clear", "--target-fill=0.5"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--clear \/ --clear-all cannot be combined with/);

    r = runAssets(["override-cell", "unit:ash_scout:sprite", "--clear-all", "--padding-px=10"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /cannot be combined with/);

    // Unknown asset still errors (exit 1) even on a clear.
    r = runAssets(["override-cell", "definitely:not:real", "--clear-all"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown asset id/);
  });

  test("regen-group: dry-run (default) prints the codex-driver invocation it would run", () => {
    const r = runAssets(["regen-group", "unit:ash_hound:sprite", "--group=idle"]);
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stdout, /\[regen-group\] dry-run for unit:ash_hound:sprite group=idle/);
    assert.match(r.stdout, /assets-codex-driver\.mjs/);
    assert.match(r.stdout, /--unit ash_hound/);
    assert.match(r.stdout, /--only-group idle/);
    assert.match(r.stdout, /pass --apply to actually invoke/);
  });

  test("regen-group: rejects invalid --group", () => {
    const r = runAssets(["regen-group", "unit:ash_hound:sprite", "--group=running"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--group must be one of idle, locomotion, combat, death/);
  });

  test("driver: buildPerUnitPrompt with scope.onlyGroup includes REGEN-ONLY MODE directive", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    const fullPrompt = driver.buildPerUnitPrompt(unit);
    assert.doesNotMatch(fullPrompt, /REGEN-ONLY MODE/, "default prompt should NOT include REGEN-ONLY directive");

    const scopedPrompt = driver.buildPerUnitPrompt(unit, { onlyGroup: "combat" });
    assert.match(scopedPrompt, /REGEN-ONLY MODE/);
    assert.match(scopedPrompt, /group 3 \("combat"\)/);
    assert.match(scopedPrompt, /group-3-combat\.png/);
    assert.match(scopedPrompt, /Skip every `reference`/);
    assert.match(scopedPrompt, /DO NOT run `assets:assemble`/);
    assert.match(scopedPrompt, /DO NOT call `assets:done`/);
  });

  test("driver: buildPerUnitPrompt includes FRAME-GUIDE CONTRACT for sprite generation", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    const prompt = driver.buildPerUnitPrompt(unit);
    // Core directive that prevents the AI from re-painting the
    // seed-template's chroma-tinted cell frames in neutral gray.
    assert.match(prompt, /FRAME-GUIDE CONTRACT/, "prompt must teach the AI about the frame contract");
    assert.match(prompt, /LAYOUT GUIDES ONLY/);
    assert.match(prompt, /DO NOT trace, paint over, or re-render them in any/);
    assert.match(prompt, /NEVER render gray, white, black, charcoal/);
    // The COLOR GUARD clause now explicitly calls out the cell-frame
    // positions so the AI doesn't slip gray pixels into them via a
    // "neutral border" rationalization.
    assert.match(prompt, /Pure neutral grays \/ whites at the cell-frame positions are/);
    // Operator-facing guidance: the validator may emit FRAME-LEAK as
    // a separate failure kind from BOUNDARY.
    assert.match(prompt, /FRAME-LEAK failures specifically/);
    assert.match(prompt, /declean-frame-leak\.mjs/);
  });

  test("driver: buildPerUnitPrompt includes the cross-group IDENTITY LOCK (accessory/style consistency)", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    const prompt = driver.buildPerUnitPrompt(unit);
    // The 4 separate image_gen calls must render the SAME individual — same
    // accessories (collar/pendant), colouring, proportions, and style — so
    // groups don't drift into "four interpretations" of the creature.
    assert.match(prompt, /IDENTITY LOCK \(CROSS-GROUP/);
    assert.match(prompt, /EXACT ACCESSORIES/);
    assert.match(prompt, /Do NOT add, drop, resize, restyle, or move/);
    assert.match(prompt, /EXACT RENDERING STYLE/);
    assert.match(prompt, /reference-alpha\.png/);
    // Chaining: groups 2-4 also feed the already-rendered idle + the prior
    // group as references so style/accessories can't drift across calls.
    assert.match(prompt, /GENERATE THE GROUPS STRICTLY IN ORDER 1 . 2 . 3 . 4/);
    assert.match(prompt, /group-1-idle-raw\.png/);
    assert.match(prompt, /immediately-preceding group/);
  });

  test("driver: buildPerUnitPrompt --single-call-gen renders all 12 frames in ONE call", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    const four = driver.buildPerUnitPrompt(unit);
    assert.match(four, /FOUR single-shot/, "default mode = four calls");
    assert.doesNotMatch(four, /SINGLE-CALL MODE/);
    const single = driver.buildPerUnitPrompt(unit, {}, { singleCallGen: true });
    assert.match(single, /SINGLE-CALL MODE/);
    assert.match(single, /render ALL 12 frames in ONE image_gen/);
    assert.match(single, /seeded-template-12\.png/);
    assert.match(single, /all12-raw\.png/);
    assert.match(single, /MUST FACE THE SAME\s*\n?\s*DIRECTION/);
    assert.doesNotMatch(single, /FOUR single-shot/);
  });

  test("driver: buildPerUnitPrompt --two-call-gen renders 12 frames in TWO 6-frame calls", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    const two = driver.buildPerUnitPrompt(unit, {}, { twoCallGen: true });
    assert.match(two, /TWO-CALL MODE/);
    assert.match(two, /movement-raw\.png/);
    assert.match(two, /action-raw\.png/);
    assert.match(two, /512×512/);
    assert.match(two, /seeded-template-6\.png/);
    assert.doesNotMatch(two, /SINGLE-CALL MODE/);
    assert.doesNotMatch(two, /FOUR single-shot/);
  });

  test("driver: buildPerUnitPrompt locks facing in every gen mode", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    for (const opts of [{}, { singleCallGen: true }, { twoCallGen: true }]) {
      const p = driver.buildPerUnitPrompt(unit, {}, opts);
      assert.match(p, /EXACT FACING/, `facing lock missing for ${JSON.stringify(opts)}`);
      assert.match(p, /NEVER mirror, flip, or reverse/);
    }
  });

  test("driver: buildPerUnitPrompt enforces pose discipline in every gen mode", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:sprite", role: "sprite" }] };
    for (const opts of [{}, { singleCallGen: true }, { twoCallGen: true }]) {
      const p = driver.buildPerUnitPrompt(unit, {}, opts);
      assert.match(p, /POSE DISCIPLINE/, `pose discipline missing for ${JSON.stringify(opts)}`);
      assert.match(p, /IDLE = a NEUTRAL STANDING pose/);
      assert.match(p, /NOT a leap and NOTHING is\s*\n?\s*airborne/);
      assert.match(p, /stays LOW/);
      assert.match(p, /common ground line/);
    }
  });

  test("driver: buildPerUnitPrompt includes REFERENCE POSE CONTRACT (grounded idle anchor, not action)", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const unit = { slug: "test_unit", pack: "test/pack", pending: [{ id: "unit:test_unit:reference", role: "reference" }] };
    const prompt = driver.buildPerUnitPrompt(unit);
    // The reference render must be pinned to a GROUNDED idle pose —
    // a dynamic action-pose reference biases every subsequent
    // sprite-group call because the AI inherits the reference's pose
    // energy. The grounded-stance rule applies to flyers too — even
    // if the subject's pose_idle says "hovering", the reference must
    // show the bird perched on the ground.
    assert.match(prompt, /REFERENCE POSE CONTRACT/, "prompt must teach the AI about reference pose neutrality");
    assert.match(prompt, /IDENTITY anchor/);
    assert.match(prompt, /STANDING-ON-\s*\n?\s*GROUND idle pose/, "must demand grounded stance");
    assert.match(prompt, /GROUNDED STANCE RULE/);
    assert.match(prompt, /NEVER mid-air\. NEVER hovering/);
    assert.match(prompt, /OVERRIDE it with the grounded stance/, "must override pose_idle text that says hovering");
    assert.match(prompt, /IGNORE every `pose_attack_\*`, `pose_hit`, `pose_death`/);
    assert.match(prompt, /NO mid-strike pose, NO mid-leap/);
    assert.match(prompt, /Calm, neutral, GROUNDED/);
  });

  test("driver: buildUnitQueue with --only-group bypasses ledger filter for the named unit", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const entries = [
      { id: "unit:ash_hound:sprite", _pack: "emberwild_faction" },
      { id: "unit:ash_scout:sprite", _pack: "emberwild_faction" },
      { id: "unit:phoenix:sprite", _pack: "emberwild_faction" },
    ];
    // Ledger has ash_hound's sprite DONE — without --only-group it
    // would be filtered out.
    const ledger = { "unit:ash_hound:sprite": true };
    const queue = driver.buildUnitQueue(entries, ledger, {
      unit: "ash_hound",
      onlyGroup: "idle",
    });
    assert.equal(queue.length, 1);
    assert.equal(queue[0].slug, "ash_hound");
    assert.equal(queue[0].pending.length, 1);
    assert.equal(queue[0].pending[0].id, "unit:ash_hound:sprite");
  });

  test("driver: buildUnitQueue with --only-group rejects when --unit is missing", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    assert.throws(
      () => driver.buildUnitQueue([], {}, { onlyGroup: "idle" }),
      /requires --unit/,
    );
  });

  test("driver: buildDecisionPrompt formats a Codex prompt with diagnostic fields + JSON output constraint", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const diag = {
      groupName: "locomotion",
      expectedFacing: "left",
      flags: ["locomotion cells 0-1: limb pixels changed 2.0% < 5% threshold (limbs frozen)"],
      recommendations: [{ action: "regen", target: "locomotion", reason: "walk cycle frozen between cells 0 and 1" }],
      cells: [
        { index: 0, facing: { facing: "left" }, bbox: { w: 100, h: 200 }, area: 12000 },
        { index: 1, facing: { facing: "left" }, bbox: { w: 100, h: 200 }, area: 12000 },
        { index: 2, facing: { facing: "left" }, bbox: { w: 100, h: 200 }, area: 12000 },
      ],
      variance: { aspectSpread: 0.0, areaSpread: 0.0 },
    };
    const prompt = driver.buildDecisionPrompt(diag);
    assert.match(prompt, /group: locomotion/);
    assert.match(prompt, /expectedFacing: left/);
    assert.match(prompt, /limbs frozen/);
    assert.match(prompt, /walk cycle frozen between cells 0 and 1/);
    assert.match(prompt, /"actions"/);
    assert.match(prompt, /flip.*override.*regen/);
    assert.match(prompt, /first character of your response MUST be `\{`/);
  });

  test("driver: runQcForUnit happy path — 4 clean strips, all accepted, no reassembly needed", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-runqc-pass-"));
    const runDir = path.join(tmp, "runs");
    try {
      const unitDir = path.join(runDir, "ash_scout");
      const spriteDir = path.join(unitDir, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      // Make 4 clean group strips that pass all heuristics.
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(spriteDir, `group-${g + 1}-${groups[g]}.png`);
        const stripW = 900;
        const stripH = 300;
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
        for (let i = 0; i < 3; i += 1) {
          const cx = 150 + i * 300;
          // Body torso
          args.push("-draw", `rectangle ${cx - 80},120 ${cx + 80},220`);
          // Head on LEFT (consistent facing)
          args.push("-draw", `rectangle ${cx - 100},90 ${cx - 60},150`);
          // Limbs shift between frames so locomotion isn't frozen
          args.push("-fill", "#3a2410");
          args.push("-draw", `rectangle ${cx - 60 + i * 20},220 ${cx - 40 + i * 20},290`);
          args.push("-draw", `rectangle ${cx + 30 - i * 20},220 ${cx + 50 - i * 20},290`);
          args.push("-fill", "#5a3a20");
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
      }

      const opts = {
        skipQc: false,
        qcMaxRetries: 1,
        qcAutoRegen: false,
        qcJudge: "auto",
        quiet: true,
      };
      const result = await driver.runQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
      });
      assert.equal(result.rejected.length, 0, `rejected: ${JSON.stringify(result.rejected)}`);
      assert.equal(Object.keys(result.accepted).length, 4);
      assert.equal(result.reassembled, false, "no reassembly should happen if no strips changed");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runQcForUnit auto-flip path — one cell mis-facing, autoDecide flips it, all accepted, reassembled=true (but assembly fails because there's no real hi-Q sibling for ash_scout in test pack — assert only the QC result)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-runqc-flip-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    // CRITICAL: runQcForUnit re-assembles after an auto-flip by spawning
    // `assets:assemble` which (in production) writes to the asset's
    // path via resolveAssetFilePath → ASSETS_PACK_ROOT. Without an env
    // override, the subprocess would inherit the parent's missing
    // ASSETS_PACK_ROOT and fall back to `resources/packs/...`, leaking
    // a synthetic test sprite onto the COMMITTED ash-scout.png. Set
    // env var around the call + restore on teardown.
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    try {
      const unitDir = path.join(runDir, "ash_scout");
      const spriteDir = path.join(unitDir, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(spriteDir, `group-${g + 1}-${groups[g]}.png`);
        const stripW = 900;
        const stripH = 300;
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
        for (let i = 0; i < 3; i += 1) {
          const cx = 150 + i * 300;
          args.push("-draw", `rectangle ${cx - 80},120 ${cx + 80},220`);
          // For the IDLE strip's cell 1, flip the head to RIGHT.
          if (g === 0 && i === 1) {
            args.push("-draw", `rectangle ${cx + 60},90 ${cx + 100},150`);
          } else {
            args.push("-draw", `rectangle ${cx - 100},90 ${cx - 60},150`);
          }
          // Limb shifts to keep locomotion non-frozen
          args.push("-fill", "#3a2410");
          args.push("-draw", `rectangle ${cx - 60 + i * 20},220 ${cx - 40 + i * 20},290`);
          args.push("-draw", `rectangle ${cx + 30 - i * 20},220 ${cx + 50 - i * 20},290`);
          args.push("-fill", "#5a3a20");
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
      }

      const opts = {
        skipQc: false,
        qcMaxRetries: 3,
        qcAutoRegen: false,
        qcJudge: "auto",
        quiet: true,
      };
      const result = await driver.runQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
      });
      // The idle group should have been auto-flipped (cell 1 flipped to face left).
      assert.equal(result.rejected.length, 0, `rejected: ${JSON.stringify(result.rejected)}`);
      assert.equal(Object.keys(result.accepted).length, 4);
      assert.match(result.accepted.idle, /\.flip-c1\.png$/, "idle group should resolve to a flipped strip");
      // Reassembly is ATTEMPTED because a strip changed. Whether it
      // succeeds depends on the test pack root — we only assert the
      // QC outcome above. The packRoot env override above guarantees
      // any sprite write lands in tmp, never on the committed pack.
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runQcForUnit rejects when one group needs regen and --qc-auto-regen is off", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-runqc-regen-"));
    const runDir = path.join(tmp, "runs");
    try {
      const unitDir = path.join(runDir, "ash_scout");
      const spriteDir = path.join(unitDir, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(spriteDir, `group-${g + 1}-${groups[g]}.png`);
        const stripW = 900;
        const stripH = 300;
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
        for (let i = 0; i < 3; i += 1) {
          const cx = 150 + i * 300;
          args.push("-draw", `rectangle ${cx - 80},120 ${cx + 80},220`);
          args.push("-draw", `rectangle ${cx - 100},90 ${cx - 60},150`);
          // For the LOCOMOTION strip make all 3 cells identical (frozen walk cycle).
          if (g !== 1) {
            args.push("-fill", "#3a2410");
            args.push("-draw", `rectangle ${cx - 60 + i * 20},220 ${cx - 40 + i * 20},290`);
            args.push("-draw", `rectangle ${cx + 30 - i * 20},220 ${cx + 50 - i * 20},290`);
            args.push("-fill", "#5a3a20");
          } else {
            args.push("-draw", `rectangle ${cx - 50},220 ${cx - 30},290`);
            args.push("-draw", `rectangle ${cx + 30},220 ${cx + 50},290`);
          }
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
      }

      const opts = {
        skipQc: false,
        qcMaxRetries: 2,
        qcAutoRegen: false, // auto-regen OFF → loop rejects on regen recommendation
        qcJudge: "auto",
        quiet: true,
      };
      const result = await driver.runQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
      });
      const locomotion = result.rejected.find((r) => r.group === "locomotion");
      assert.ok(locomotion, `expected locomotion in rejected; got rejected=${JSON.stringify(result.rejected)}`);
      assert.match(locomotion.reason, /regen requested.*--qc-auto-regen is OFF/);
      assert.equal(result.reassembled, false, "no reassembly when any group is rejected");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("regen-group: errors on missing args", () => {
    let r = runAssets(["regen-group"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets regen-group/);

    r = runAssets(["regen-group", "unit:ash_hound:sprite"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--group=<name> is required/);
  });

  test("eval-animation: clean strip (3 similar poses) passes with no flags, emits JSON + debug bundle", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-eval-anim-pass-"));
    try {
      // 3 cells, each with a wolf-like silhouette: torso bulk + a small "head" extending up-left.
      // All 3 facing left with limbs shifted between frames so the walk-cycle alternation passes.
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        args.push(
          "-draw", `rectangle ${cx - 80},120 ${cx + 80},220`, // torso
          "-draw", `rectangle ${cx - 100},90 ${cx - 60},150`, // head (LEFT side, facing left)
          // Limbs at different positions per cell to create walk-cycle alternation:
          "-fill", "#3a2410",
          "-draw", `rectangle ${cx - 60 + i * 20},220 ${cx - 40 + i * 20},290`,  // front leg shifts right per frame
          "-draw", `rectangle ${cx + 30 - i * 20},220 ${cx + 50 - i * 20},290`,  // back leg shifts left per frame
          "-fill", "#5a3a20",
        );
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const debugDir = path.join(tmp, "debug-out");
      const r = runAssets(["eval-animation", file, "--group=locomotion", "--cells=3", `--debug-dir=${debugDir}`, "--json"]);
      assert.equal(r.status, 0, `expected pass; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const report = JSON.parse(r.stdout);
      assert.equal(report.groupName, "locomotion");
      assert.equal(report.cells.length, 3);
      assert.equal(report.flags.length, 0, `unexpected flags: ${report.flags.join("; ")}`);
      assert.equal(report.recommendations.length, 0);
      assert.equal(report.expectedFacing, "left");

      await fs.access(path.join(debugDir, "report.json"));
      await fs.access(path.join(debugDir, "strip.png"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("eval-animation: locomotion strip with 3 identical poses → flagged 'limbs frozen'", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-eval-anim-frozen-"));
    try {
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        // SAME silhouette in every cell → limbs frozen
        args.push(
          "-draw", `rectangle ${cx - 80},120 ${cx + 80},220`,
          "-draw", `rectangle ${cx - 100},90 ${cx - 60},150`,
          "-draw", `rectangle ${cx - 50},220 ${cx - 30},290`,
          "-draw", `rectangle ${cx + 30},220 ${cx + 50},290`,
        );
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const r = runAssets(["eval-animation", file, "--group=locomotion", "--cells=3", "--no-debug-bundle", "--json"]);
      assert.equal(r.status, 1, `expected fail; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const report = JSON.parse(r.stdout);
      assert.ok(report.flags.some((f) => /limbs frozen/.test(f)), `expected 'limbs frozen' flag; got ${report.flags.join("; ")}`);
      assert.ok(report.recommendations.some((rec) => rec.action === "regen"), "expected regen recommendation");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("eval-animation: strip with 1 cell flipped vs neighbors → flagged 'direction mismatch' with flip recommendation", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-eval-anim-flip-"));
    try {
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      // Cells 0 and 2 face LEFT (head at LEFT edge). Cell 1 faces RIGHT (head at RIGHT edge).
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        args.push("-draw", `rectangle ${cx - 80},120 ${cx + 80},220`);
        if (i === 1) {
          args.push("-draw", `rectangle ${cx + 60},90 ${cx + 100},150`); // head on RIGHT (flipped)
        } else {
          args.push("-draw", `rectangle ${cx - 100},90 ${cx - 60},150`); // head on LEFT (normal)
        }
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const r = runAssets(["eval-animation", file, "--group=idle", "--cells=3", "--no-debug-bundle", "--json"]);
      assert.equal(r.status, 1, `expected fail; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const report = JSON.parse(r.stdout);
      assert.equal(report.expectedFacing, "left", `expected majority facing 'left'; got ${report.expectedFacing}`);
      assert.ok(report.flags.some((f) => /cell 1: facing=right/.test(f)), `expected 'cell 1: facing=right' flag; got ${report.flags.join("; ")}`);
      const flipRec = report.recommendations.find((rec) => rec.action === "flip" && rec.target === 1);
      assert.ok(flipRec, "expected flip recommendation for cell 1");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("qc-group: accepts a clean locomotion strip in 1 attempt", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-qc-pass-"));
    try {
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        args.push(
          "-draw", `rectangle ${cx - 80},120 ${cx + 80},220`,
          "-draw", `rectangle ${cx - 100},90 ${cx - 60},150`,
          "-fill", "#3a2410",
          "-draw", `rectangle ${cx - 60 + i * 20},220 ${cx - 40 + i * 20},290`,
          "-draw", `rectangle ${cx + 30 - i * 20},220 ${cx + 50 - i * 20},290`,
          "-fill", "#5a3a20",
        );
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const debugDir = path.join(tmp, "debug");
      const r = runAssets(["qc-group", "unit:ash_hound:sprite", "--group=locomotion", `--strip=${file}`, "--cells=3", `--debug-dir=${debugDir}`, "--json"]);
      assert.equal(r.status, 0, `expected accepted; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const result = JSON.parse(r.stdout);
      assert.equal(result.accepted, true);
      assert.equal(result.attempts, 1, "clean strip should pass in 1 attempt");
      assert.equal(result.finalFlags.length, 0);

      await fs.access(path.join(debugDir, "attempt-1-diag.json"));
      await fs.access(path.join(debugDir, "attempt-1-strip.png"));
      await fs.access(path.join(debugDir, "qc-loop-log.json"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("qc-group: auto-flips a wrong-facing cell and accepts on attempt 2", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-qc-flip-"));
    try {
      // 3 idle cells; cells 0+2 face LEFT, cell 1 faces RIGHT.
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        args.push("-draw", `rectangle ${cx - 80},120 ${cx + 80},220`);
        if (i === 1) {
          args.push("-draw", `rectangle ${cx + 60},90 ${cx + 100},150`);
        } else {
          args.push("-draw", `rectangle ${cx - 100},90 ${cx - 60},150`);
        }
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const debugDir = path.join(tmp, "debug");
      const r = runAssets(["qc-group", "unit:ash_hound:sprite", "--group=idle", `--strip=${file}`, "--cells=3", `--debug-dir=${debugDir}`, "--json"]);
      assert.equal(r.status, 0, `expected accepted after auto-flip; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const result = JSON.parse(r.stdout);
      assert.equal(result.accepted, true);
      assert.ok(result.attempts >= 2, "expected at least 2 attempts (initial fail + post-flip pass)");
      assert.match(result.acceptedStripPath, /\.flip-c1\.png$/, "final strip path should be the flipped version");

      const log = JSON.parse(await fs.readFile(path.join(debugDir, "qc-loop-log.json"), "utf8"));
      const flipActions = log.log.filter((entry) => entry.kind === "action" && entry.action.type === "flip");
      assert.ok(flipActions.length > 0, "expected at least one flip action in the log");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("qc-group: rejects when auto-decide returns regen (Phase 4 doesn't auto-regen)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-qc-regen-"));
    try {
      // 3 identical locomotion cells → walk-cycle frozen → recommendation is regen.
      const stripW = 900;
      const stripH = 300;
      const file = path.join(tmp, "strip.png");
      const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#5a3a20"];
      for (let i = 0; i < 3; i += 1) {
        const cx = 150 + i * 300;
        args.push(
          "-draw", `rectangle ${cx - 80},120 ${cx + 80},220`,
          "-draw", `rectangle ${cx - 100},90 ${cx - 60},150`,
          "-draw", `rectangle ${cx - 50},220 ${cx - 30},290`,
          "-draw", `rectangle ${cx + 30},220 ${cx + 50},290`,
        );
      }
      args.push(file);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const debugDir = path.join(tmp, "debug");
      const r = runAssets(["qc-group", "unit:ash_hound:sprite", "--group=locomotion", `--strip=${file}`, "--cells=3", `--debug-dir=${debugDir}`, "--json"]);
      assert.equal(r.status, 1, `expected rejected; stdout=${r.stdout}\nstderr=${r.stderr}`);
      const result = JSON.parse(r.stdout);
      assert.equal(result.accepted, false);
      assert.match(result.reason, /regen requested|max retries/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("qc-group: errors on missing args", () => {
    let r = runAssets(["qc-group"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets qc-group/);

    r = runAssets(["qc-group", "unit:ash_hound:sprite"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--group=<name> is required/);

    r = runAssets(["qc-group", "unit:ash_hound:sprite", "--group=idle"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--strip=<path> is required/);

    r = runAssets(["qc-group", "unit:ash_hound:sprite", "--group=idle", "--strip=/definitely/not/here.png"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /strip file not found/);
  });

  test("eval-animation: errors on missing args + unknown strip", () => {
    let r = runAssets(["eval-animation"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: assets eval-animation/);

    r = runAssets(["eval-animation", "/tmp/strip.png"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--group=<name> is required/);

    r = runAssets(["eval-animation", "/definitely/not/here.png", "--group=idle"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /strip file not found/);
  });

  test("validate-group-bbox: passes on 4 groups with consistent intra- and cross-group pose heights", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-pass-"));
    try {
      const groups = [];
      // 4 groups × 3 cells × ~250 px pose height inside a 362-wide cell —
      // intra-variation within ±5 %, cross-group spread within ±10 %.
      const stripW = 362 * 3;
      const stripH = 362;
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          const poseH = 245 + (g + i) % 3 * 5;     // 245..255
          const halfW = 80;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - halfW},${181 - halfH} ${xCenter + halfW},${181 + halfH}`);
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, `expected exit 0; stderr=${r.stderr}\nstdout=${r.stdout}`);
      assert.match(r.stdout, /\[OK\] group-bbox validation passed/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox: fails (exit 1) when one cell in a group is dramatically taller than its siblings", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-intra-"));
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          // Group 1, cell 0: pose is ~50 % taller than siblings → triggers intra-tolerance fail.
          const poseH = (g === 0 && i === 0) ? 320 : 200;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - 80},${181 - halfH} ${xCenter + 80},${181 + halfH}`);
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, "--no-debug-bundle"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 1, `expected exit 1; stderr=${r.stderr}\nstdout=${r.stdout}`);
      // Intra-outlier is now an ADVISORY (was REGEN-tagged). Legacy
      // exit-1 behavior is preserved without --fatal-only, but the
      // stderr prefix changes.
      assert.match(r.stderr, /\[ADVISORY\] ADVISORY group 1/);
      assert.match(r.stderr, /deviate/);
      // With --fatal-only, the same input exits 0 because intra-outlier
      // is advisory; sheet-QC will fix it via target_fill overrides.
      const rFatalOnly = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, "--no-debug-bundle", "--fatal-only"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(rFatalOnly.status, 0, `--fatal-only should accept advisory-only; stderr=${rFatalOnly.stderr}`);
      assert.match(rFatalOnly.stderr, /\[ADVISORY\] ADVISORY group 1/, "advisory line still printed under --fatal-only");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox: fails (exit 1) when one group's median pose height exceeds the cross-group spread tolerance", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-cross-"));
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          // Group 4 renders ~80 % taller than groups 1–3: well past the
          // default 40 % cross-spread tolerance. Within group 4 the 3
          // poses are still consistent, so it's purely a cross-group fail.
          const poseH = g === 3 ? 320 : 180;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - 80},${181 - halfH} ${xCenter + 80},${181 + halfH}`);
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, "--no-debug-bundle"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 1, `expected exit 1; stderr=${r.stderr}\nstdout=${r.stdout}`);
      // Cross-group spread is now an ADVISORY too.
      assert.match(r.stderr, /\[ADVISORY\] ADVISORY group 4/);
      assert.match(r.stderr, /cross-group bbox-height spread/);
      // --fatal-only downgrades to exit 0; sheet-QC handles cross-group rescale.
      const rFatalOnly = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, "--no-debug-bundle", "--fatal-only"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(rFatalOnly.status, 0, `--fatal-only should accept advisory-only; stderr=${rFatalOnly.stderr}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox --fatal-only: exits 1 on EMPTY-cell fatal failure (advisory-only would exit 0)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-empty-"));
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          // Group 1, cell 2: rendered as nothing (skip the draw command).
          if (g === 0 && i === 2) continue;
          args.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      // EMPTY is FATAL — must exit 1 under both modes.
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, "--no-debug-bundle", "--fatal-only"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 1, `EMPTY cell must remain fatal under --fatal-only; stderr=${r.stderr}`);
      assert.match(r.stderr, /\[FAIL\] REGEN group 1/);
      assert.match(r.stderr, /are empty/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox: emits FRAME-LEAK (not BOUNDARY) when a hollow rectangle outline touches all 4 cell edges", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-leak-"));
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      // Groups 1+2+4 normal; group 3 has a hollow gray frame outline
      // touching every cell edge (simulating a frame-guide leak).
      // We draw the frame as 4 separate bars (top/bottom/left/right)
      // with the cell CORNERS left transparent — magick's -trim uses
      // the corner pixel to detect the background, so a fully-painted
      // corner would defeat the bbox measurement.
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-colorspace", "sRGB"];
        for (let i = 0; i < 3; i += 1) {
          if (g === 2) {
            // 4 bars per cell, 4 px thick, edge-to-edge but leaving
            // 1 px transparent in each corner.
            const x0 = i * 362;
            args.push("-fill", "#cccccc", "-stroke", "none");
            args.push("-draw", `rectangle ${x0 + 1},0 ${x0 + 360},3`);            // top
            args.push("-draw", `rectangle ${x0 + 1},358 ${x0 + 360},361`);        // bottom
            args.push("-draw", `rectangle ${x0},1 ${x0 + 3},360`);                // left
            args.push("-draw", `rectangle ${x0 + 358},1 ${x0 + 361},360`);        // right
          } else {
            args.push("-fill", "#cc7733", "-stroke", "none",
              "-draw", `rectangle ${181 + i * 362 - 80},81 ${181 + i * 362 + 80},281`);
          }
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs",
        `--groups=${groupsArg}`, "--no-debug-bundle", "--fatal-only"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 1, `expected exit 1; stderr=${r.stderr}`);
      // The frame-leak message must surface (and pre-empt the misleading
      // "character touched the boundary" message on the same cells).
      assert.match(r.stderr, /\[FAIL\] REGEN group 3.*frame guides leaked through chroma-key/s);
      assert.match(r.stderr, /declean-frame-leak\.mjs/);
      // The boundary kind must NOT also fire for group 3 (we suppress
      // it when frame-leak is detected on the same cells, otherwise
      // operators see two contradictory regen recommendations).
      assert.doesNotMatch(r.stderr, /REGEN group 3:.*character touched the cell boundary/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox: a saturated character touching all 4 cell edges is BOUNDARY, not FRAME-LEAK", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-splat-"));
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      // Group 1 has a SOLID-filled rectangle touching every cell edge
      // (simulating a "splat" pose that genuinely fills the cell).
      // Fill ratio is ~1.0 — way above the 35% frame-leak threshold.
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          if (g === 0) {
            args.push("-draw", `rectangle ${i * 362 + 1},1 ${i * 362 + 360},360`);
          } else {
            args.push("-draw", `rectangle ${181 + i * 362 - 80},81 ${181 + i * 362 + 80},281`);
          }
        }
        args.push(file);
        const r = spawnSync("magick", args, { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(process.execPath, ["scripts/validate-group-bbox.mjs",
        `--groups=${groupsArg}`, "--no-debug-bundle", "--fatal-only"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(r.status, 1, `expected exit 1; stderr=${r.stderr}`);
      // A solid character touching all 4 edges is REAL boundary touch,
      // not frame-leak. The fill ratio is ~100% so the frame-leak
      // heuristic must NOT fire.
      assert.match(r.stderr, /\[FAIL\] REGEN group 1:.*character touched the cell boundary/);
      assert.doesNotMatch(r.stderr, /REGEN group 1:.*frame guides leaked/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox --debug-dir: on failure, writes report.json + report.md + per-group strip copies + overlay PNGs", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-debug-"));
    const debugDir = path.join(tmp, "debug-out");
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          // Force an intra-group outlier in group 1 to trigger a failure.
          const poseH = (g === 0 && i === 0) ? 320 : 200;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - 80},${181 - halfH} ${xCenter + 80},${181 + halfH}`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(
        process.execPath,
        ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, `--debug-dir=${debugDir}`, "--label=test-asset"],
        { cwd: repoRoot, encoding: "utf8" },
      );
      assert.equal(r.status, 1, `expected exit 1; stderr=${r.stderr}\nstdout=${r.stdout}`);
      assert.match(r.stderr, /\[debug bundle\]/);

      // report.json structure
      const report = JSON.parse(await fs.readFile(path.join(debugDir, "report.json"), "utf8"));
      assert.equal(report.failed, true);
      assert.equal(report.label, "test-asset");
      assert.equal(report.thresholds.cellsPerGroup, 3);
      assert.equal(report.groups.length, 4);
      assert.ok(report.failures.length > 0, "report.failures should be populated");
      const g1 = report.groups.find((g) => g.key === "1");
      assert.ok(g1, "group 1 should be in report");
      assert.equal(g1.cells.length, 3);
      assert.ok(g1.cells.some((c) => c.intraOutlier === true), "group 1 cell 0 should be flagged intraOutlier");
      // bboxes should be populated for non-empty cells
      for (const c of g1.cells) {
        assert.ok(c.bbox && c.bbox.w > 0 && c.bbox.h > 0, `cell ${c.i} should have a bbox`);
      }

      // report.md human-readable
      const md = await fs.readFile(path.join(debugDir, "report.md"), "utf8");
      assert.match(md, /validate-group-bbox debug bundle/);
      assert.match(md, /status: FAILED/);
      assert.match(md, /Group 1/);
      assert.match(md, /INTRA-OUTLIER/);
      assert.match(md, /What to do next/);

      // Per-group strip copies + overlays
      for (let i = 1; i <= 4; i += 1) {
        const stripCopy = path.join(debugDir, `group-${i}.png`);
        const overlay = path.join(debugDir, `group-${i}-overlay.png`);
        assert.ok((await fs.stat(stripCopy)).size > 0, `group-${i}.png should be a non-empty copy`);
        assert.ok((await fs.stat(overlay)).size > 0, `group-${i}-overlay.png should exist`);
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox --debug-on-pass: writes the bundle even when validation passes", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-debug-pass-"));
    const debugDir = path.join(tmp, "debug-out");
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          const poseH = 245 + ((g + i) % 3) * 5;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - 80},${181 - halfH} ${xCenter + 80},${181 + halfH}`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(
        process.execPath,
        ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, `--debug-dir=${debugDir}`, "--debug-on-pass"],
        { cwd: repoRoot, encoding: "utf8" },
      );
      assert.equal(r.status, 0, `expected exit 0; stderr=${r.stderr}\nstdout=${r.stdout}`);

      const report = JSON.parse(await fs.readFile(path.join(debugDir, "report.json"), "utf8"));
      assert.equal(report.failed, false);
      assert.equal(report.failures.length, 0);
      const md = await fs.readFile(path.join(debugDir, "report.md"), "utf8");
      assert.match(md, /status: OK/);
      assert.match(md, /All checks passed/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validate-group-bbox --no-debug-bundle: suppresses the bundle even on failure", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-vgb-debug-suppress-"));
    const debugDir = path.join(tmp, "debug-out");
    try {
      const stripW = 362 * 3;
      const stripH = 362;
      const groups = [];
      for (let g = 0; g < 4; g += 1) {
        const file = path.join(tmp, `g${g + 1}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          const poseH = (g === 0 && i === 0) ? 320 : 200;
          const halfH = Math.floor(poseH / 2);
          args.push("-draw", `rectangle ${xCenter - 80},${181 - halfH} ${xCenter + 80},${181 + halfH}`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        groups.push(file);
      }
      const groupsArg = groups.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = spawnSync(
        process.execPath,
        ["scripts/validate-group-bbox.mjs", `--groups=${groupsArg}`, `--debug-dir=${debugDir}`, "--no-debug-bundle"],
        { cwd: repoRoot, encoding: "utf8" },
      );
      assert.equal(r.status, 1);
      // --no-debug-bundle wins over --debug-dir: bundle should NOT exist.
      let bundleExists = true;
      try { await fs.access(path.join(debugDir, "report.json")); } catch { bundleExists = false; }
      assert.equal(bundleExists, false, "debug bundle should not be written when --no-debug-bundle is set");
      assert.doesNotMatch(r.stderr, /\[debug bundle\]/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups: auto-emits a validate-group-bbox debug bundle to .tmp/debug/assets-assemble-groups/", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-assemble-groups-debug-"));
    const packRoot = path.join(tmp, "packs");
    const debugRoot = path.join(repoRoot, ".tmp/debug/assets-assemble-groups");
    try {
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");

      // Snapshot debug dir BEFORE running assemble.
      const before = new Set();
      try {
        for (const e of await fs.readdir(debugRoot)) before.add(e);
      } catch { /* dir may not exist yet */ }

      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      // We're asserting the DEBUG BUNDLE side-effect, not the assembly status.
      // Synthetic strips may produce a clean assembly OR a flagged one — either
      // way the bundle must be written.

      let entriesAfter = [];
      try {
        entriesAfter = await fs.readdir(debugRoot);
      } catch {
        assert.fail(`debug root ${debugRoot} not created; assemble stdout=${r.stdout}\nstderr=${r.stderr}`);
      }
      const newDirs = entriesAfter.filter((e) => !before.has(e) && e.startsWith("unit_ash_scout_sprite-"));
      assert.ok(
        newDirs.length > 0,
        `expected a new debug bundle dir under ${debugRoot}; new entries: ${newDirs.join(", ") || "(none)"}\nassemble stdout=${r.stdout}\nassemble stderr=${r.stderr}`,
      );

      const bundleDir = path.join(debugRoot, newDirs[newDirs.length - 1]);
      try {
        await fs.access(path.join(bundleDir, "report.json"));
        await fs.access(path.join(bundleDir, "report.md"));
        const report = JSON.parse(await fs.readFile(path.join(bundleDir, "report.json"), "utf8"));
        assert.equal(report.label, "unit_ash_scout_sprite");
        assert.equal(report.groups.length, 4);
      } finally {
        await fs.rm(bundleDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --groups --no-debug-bundle: suppresses the debug bundle", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-assemble-nodbg-"));
    const packRoot = path.join(tmp, "packs");
    const debugRoot = path.join(repoRoot, ".tmp/debug/assets-assemble-groups");
    try {
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 80},81 ${xCenter + 80},281`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");

      const before = new Set();
      try {
        for (const e of await fs.readdir(debugRoot)) before.add(e);
      } catch { /* dir may not exist yet */ }

      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );

      let entriesAfter = [];
      try {
        entriesAfter = await fs.readdir(debugRoot);
      } catch { /* dir may not exist yet */ }
      const newDirs = entriesAfter.filter((e) => !before.has(e) && e.startsWith("unit_ash_scout_sprite-"));
      assert.equal(
        newDirs.length, 0,
        `expected NO new debug bundle dir with --no-debug-bundle; found ${newDirs.length}: ${newDirs.join(", ")}\nassemble stdout=${r.stdout}`,
      );
      assert.doesNotMatch(r.stdout, /\[group-bbox\]/, "no [group-bbox] log line should appear with --no-debug-bundle");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validateAsset: rejects hi-Q whose _cell_dim is not a uniform integer multiple of the runtime sibling's _cell_dim", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-uds-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Build a minimal manifest with a sibling pair whose cell dims
      // mismatch in aspect ratio (192×192 hi-Q ↔ 128×96 runtime — the
      // ash_hound 2026-05-22 regression case).
      const pack = "vdr/test";
      const sprPath = path.join(packRoot, pack, "assets/sprites/test.png");
      const hiqPath = path.join(packRoot, pack, "assets/sprites/test-hiq.png");
      await fs.mkdir(path.dirname(sprPath), { recursive: true });
      const sprMagick = spawnSync("magick", ["-size", "768x480", "xc:none", "PNG32:" + sprPath], { encoding: "utf8" });
      assert.equal(sprMagick.status, 0, sprMagick.stderr);
      const hiqMagick = spawnSync("magick", ["-size", "1152x960", "xc:none", "PNG32:" + hiqPath], { encoding: "utf8" });
      assert.equal(hiqMagick.status, 0, hiqMagick.stderr);

      const manifest = {
        style_guide: {
          roles: {
            "creature-sprite": { dim_px: "128x96", sheet_dim_px: "768x480", uses_animation_template: true, transparent_bg: true },
            "creature-sprite-hiq": { dim_px: "192x192", sheet_dim_px: "1152x960", uses_animation_template: true, transparent_bg: true },
          },
        },
        packs: [
          {
            packId: pack,
            assets: [
              { id: "unit:t:sprite", kind: "image", path: "assets/sprites/test.png", sha256: "0".repeat(64), _role: "creature-sprite", _cell_dim: "128x96" },
              { id: "unit:t:sprite:hiq", kind: "image", path: "assets/sprites/test-hiq.png", sha256: "0".repeat(64), _role: "creature-sprite-hiq", _cell_dim: "192x192" },
            ],
          },
        ],
      };
      const manifestPath = path.join(tmp, "manifest.json");
      await fs.writeFile(manifestPath, JSON.stringify(manifest), "utf8");

      const r = runAssets(
        ["validate", "unit:t:sprite:hiq", "--verbose"],
        { ASSETS_MANIFEST_PATH: manifestPath, ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 1, `expected exit 1; stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /non-uniform downscale/);
      assert.match(r.stdout, /192x192/);
      assert.match(r.stdout, /128x96/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("validateAsset: accepts hi-Q whose _cell_dim is a uniform 2x multiple of the runtime sibling's _cell_dim", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-uds-ok-"));
    const packRoot = path.join(tmp, "packs");
    try {
      const pack = "vdr/test";
      const sprPath = path.join(packRoot, pack, "assets/sprites/test.png");
      const hiqPath = path.join(packRoot, pack, "assets/sprites/test-hiq.png");
      await fs.mkdir(path.dirname(sprPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "PNG32:" + sprPath], { encoding: "utf8" }).status, 0);
      assert.equal(spawnSync("magick", ["-size", "1152x960", "xc:none", "PNG32:" + hiqPath], { encoding: "utf8" }).status, 0);

      const manifest = {
        style_guide: {
          roles: {
            "creature-sprite": { dim_px: "96x96", sheet_dim_px: "576x480", uses_animation_template: true, transparent_bg: true },
            "creature-sprite-hiq": { dim_px: "192x192", sheet_dim_px: "1152x960", uses_animation_template: true, transparent_bg: true },
          },
        },
        packs: [
          {
            packId: pack,
            assets: [
              { id: "unit:t:sprite", kind: "image", path: "assets/sprites/test.png", sha256: "0".repeat(64), _role: "creature-sprite", _cell_dim: "96x96" },
              { id: "unit:t:sprite:hiq", kind: "image", path: "assets/sprites/test-hiq.png", sha256: "0".repeat(64), _role: "creature-sprite-hiq", _cell_dim: "192x192" },
            ],
          },
        ],
      };
      const manifestPath = path.join(tmp, "manifest.json");
      await fs.writeFile(manifestPath, JSON.stringify(manifest), "utf8");

      const r = runAssets(
        ["validate", "unit:t:sprite:hiq"],
        { ASSETS_MANIFEST_PATH: manifestPath, ASSETS_PACK_ROOT: packRoot },
      );
      // Status can be "warned" (zero-sha placeholder) but must not be "invalid".
      assert.notEqual(r.status, 1, `expected non-fatal exit; stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.doesNotMatch(r.stdout, /non-uniform downscale/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  // ─── sheet-vision (Phase 1 — vision-LLM sheet QC) ────────────────

  test("sheet-vision: buildSheetEvalPrompt includes every cell with intent + measured bbox", async () => {
    const { buildSheetEvalPrompt } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle",  intent: "idle anchor",            ai_pose_directive: "Idle anchor — character at rest." },
      { index: 9, group: "death", intent: "hit recoil — staggered", ai_pose_directive: "Hit recoil — body twisted away from impact." },
    ];
    const measurements = [
      { index: 0, row: 0, col: 0, x: 0,   y: 0,  bbox: { w: 92, h: 50 }, area: 2300 },
      { index: 9, row: 1, col: 3, x: 288, y: 96, bbox: { w: 80, h: 87 }, area: 2900 },
    ];
    const prompt = buildSheetEvalPrompt({
      assetId: "unit:ash_hound:sprite",
      cells,
      measurements,
      sheetPath: "/abs/path/to/sheet.png",
      sheetDims: { w: 576, h: 480, cellW: 96, cellH: 96 },
      role: "creature-sprite",
    });
    assert.match(prompt, /unit:ash_hound:sprite/);
    assert.match(prompt, /576×480/);
    assert.match(prompt, /96×96/);
    assert.match(prompt, /cell 0 \(idle, row=0 col=0\)/);
    assert.match(prompt, /cell 9 \(death, row=1 col=3\)/);
    assert.match(prompt, /full bbox: 92×50/);
    assert.match(prompt, /full bbox: 80×87/);
    assert.match(prompt, /Idle anchor/);
    assert.match(prompt, /Hit recoil/);
    assert.match(prompt, /"actions"/);
    assert.match(prompt, /first character of your response MUST be `\{`/);
    // Size is owned by the assembler (2026-06-01): the prompt must NOT
    // solicit a size/rescale action — that is what oscillated.
    assert.match(prompt, /SIZE is NOT your job/);
    assert.doesNotMatch(prompt, /relative_size/);
    // New shape (2026-05-26): the prompt embeds per-group baselines
    // and pre-flagged outlier markers. Each single-cell group has
    // median = the cell's own bbox, so cell 0 is flagged "ok" not
    // outlier (it's its own baseline).
    assert.match(prompt, /<group_baselines>/);
    assert.match(prompt, /idle.*median bbox = 92×50/);
    assert.match(prompt, /death.*median bbox = 80×87/);
    assert.match(prompt, /area:/);
    assert.match(prompt, /aspect:/);
    assert.match(prompt, /median area/);
    // The response schema offers flip / override(airborne) / regen only.
    assert.match(prompt, /"type": "regen"/);
    // 2026-05-26 v2: body-bbox (post-erode character extent) is now the
    // primary character-scale signal in the prompt. body bbox falls
    // back to "?" when bodyBbox is missing from the measurements
    // fixture (these tests pre-date that field).
    assert.match(prompt, /body bbox/);
  });

  test("sheet-vision: buildSheetEvalPrompt rejects missing required args", async () => {
    const { buildSheetEvalPrompt } = await import("../lib/sheet-vision.mjs");
    assert.throws(() => buildSheetEvalPrompt({}), /assetId is required/);
    assert.throws(
      () => buildSheetEvalPrompt({ assetId: "x", cells: [], measurements: [], sheetPath: "y", sheetDims: { w: 1, h: 1, cellW: 1, cellH: 1 } }),
      /cells must be a non-empty array/,
    );
    assert.throws(
      () => buildSheetEvalPrompt({ assetId: "x", cells: [{ index: 0 }], measurements: [], sheetPath: "y" }),
      /sheetDims must include w, h, cellW, cellH/,
    );
  });

  test("sheet-vision: parseSheetEvalResponse tolerates markdown fences and filters known action types", async () => {
    const { parseSheetEvalResponse } = await import("../lib/sheet-vision.mjs");
    const wrapped = '```json\n' + JSON.stringify({
      actions: [
        { type: "rescale", cell: 9, relative_size: 0.55, reason: "too tall" },
        { type: "flip",    cell: 6, reason: "wrong facing" },
        { type: "override", cell: 11, target_fill: 1.2, reason: "lying" },
        { type: "bogus",   cell: 0, reason: "should be filtered" },
        { type: "regen",   target: "idle", reason: "out of scope here" },
      ],
      ok_cells: [0, 1, 2, "not-an-int"],
      notes: "free text",
    }) + '\n```\nexplanation after the JSON block';
    const parsed = parseSheetEvalResponse(wrapped);
    assert.equal(parsed.actions.length, 3, `bogus + regen should be filtered: ${JSON.stringify(parsed.actions)}`);
    assert.equal(parsed.actions[0].type, "rescale");
    assert.equal(parsed.actions[0].cell, 9);
    assert.equal(parsed.actions[0].relative_size, 0.55);
    assert.equal(parsed.actions[1].type, "flip");
    assert.equal(parsed.actions[2].target_fill, 1.2);
    assert.deepEqual(parsed.ok_cells, [0, 1, 2]);
    assert.equal(parsed.notes, "free text");
  });

  test("sheet-vision: parseSheetEvalResponse drops malformed rescale (no relative_size) and negative cell index", async () => {
    const { parseSheetEvalResponse } = await import("../lib/sheet-vision.mjs");
    const parsed = parseSheetEvalResponse(JSON.stringify({
      actions: [
        { type: "rescale", cell: 9 }, // missing relative_size
        { type: "rescale", cell: 10, relative_size: -0.5 }, // negative
        { type: "flip",    cell: -1, reason: "bad index" },
        { type: "rescale", cell: 5, relative_size: 0.8, reason: "ok" },
      ],
    }));
    assert.equal(parsed.actions.length, 1);
    assert.equal(parsed.actions[0].cell, 5);
  });

  test("sheet-vision: parseSheetEvalResponse throws on missing JSON or missing actions array", async () => {
    const { parseSheetEvalResponse } = await import("../lib/sheet-vision.mjs");
    assert.throws(() => parseSheetEvalResponse("just text, no JSON here"), /no JSON \{actions/);
    assert.throws(() => parseSheetEvalResponse(""), /empty response/);
    assert.throws(
      () => parseSheetEvalResponse(JSON.stringify({ "actions": "not an array — but matches the regex" })),
      /missing "actions" array/,
    );
  });

  test("sheet-vision: computeSheetBaselines flags per-group outliers + cell-overflow (the ash-hound case)", async () => {
    const { computeSheetBaselines } = await import("../lib/sheet-vision.mjs");
    // 2026-05-26 v3 fixture for the ash-hound regression: AREA is the
    // primary character-scale signal; bbox W/H is only used for cell-
    // overflow detection. The fixture reproduces a sheet where some
    // cells have wildly different bbox dims (legitimate pose variance:
    // standing recoil vs lying flat) but only TWO cells need correction:
    //   - cell 2:  the wolf was rendered tiny  (area outlier)
    //   - cell 11: lying-down bbox overflows the runtime cell width
    const cells = [
      { index: 0,  group: "idle"       }, { index: 1,  group: "idle"       }, { index: 2,  group: "idle"       },
      { index: 3,  group: "locomotion" }, { index: 4,  group: "locomotion" }, { index: 5,  group: "locomotion" },
      { index: 6,  group: "combat"     }, { index: 7,  group: "combat"     }, { index: 8,  group: "combat"     },
      { index: 9,  group: "death"      }, { index: 10, group: "death"      }, { index: 11, group: "death"      },
    ];
    // 2026-05-26 v3 fixture: AREA is now the primary character-scale
    // signal. Areas are picked to demonstrate:
    //   - cell 2 (idle): area dramatically below idle peers → small-area
    //   - cell 11 (death): bbox.w overflows the cell → overflow-w
    //   - other cells: areas within tolerance even when bbox dims vary
    //     (legitimate pose variation in death/locomotion).
    const measurements = [
      { index: 0,  row: 0, col: 0, bbox: { w: 88, h: 46, x: 20, y: 49 }, area: 2100 },
      { index: 1,  row: 0, col: 1, bbox: { w: 88, h: 49, x: 20, y: 46 }, area: 2100 },
      // cell 2: massively under-rendered (small wolf) → small-area
      { index: 2,  row: 0, col: 2, bbox: { w: 61, h: 33, x: 33, y: 63 }, area: 1000 },
      { index: 3,  row: 0, col: 3, bbox: { w: 88, h: 49, x: 20, y: 47 }, area: 2050 },
      // cell 4: bbox is short but area matches peers (legitimate low pose)
      { index: 4,  row: 0, col: 4, bbox: { w: 88, h: 37, x: 20, y: 59 }, area: 2000 },
      { index: 5,  row: 0, col: 5, bbox: { w: 88, h: 47, x: 20, y: 49 }, area: 2050 },
      { index: 6,  row: 1, col: 0, bbox: { w: 88, h: 45, x: 20, y: 50 }, area: 1950 },
      // cell 7: area within peers — bbox is wider/shorter (strike pose)
      { index: 7,  row: 1, col: 1, bbox: { w: 86, h: 34, x: 21, y: 62 }, area: 1900 },
      { index: 8,  row: 1, col: 2, bbox: { w: 88, h: 49, x: 20, y: 46 }, area: 1950 },
      // cell 9 (death): standing recoil pose, area higher than peers — borderline
      { index: 9,  row: 1, col: 3, bbox: { w: 65, h: 42, x: 30, y: 54 }, area: 2400 },
      // cell 10 (death): falling, area matches death median
      { index: 10, row: 1, col: 4, bbox: { w: 88, h: 34, x: 20, y: 61 }, area: 1900 },
      // cell 11 (death): lying pose, naturally compact + OVERFLOW
      { index: 11, row: 1, col: 5, bbox: { w: 123, h: 39, x: 2, y: 56 }, area: 1400 },
    ];
    const baseline = computeSheetBaselines({
      cells, measurements,
      sheetDims: { cellW: 128, cellH: 96 },
      // flagSize opts into peer-relative size outliers (off by default
      // since 2026-06-01 — the assembler owns size). This test exercises
      // that gated path.
      options: { flagSize: true },
    });
    assert.equal(baseline.groups.idle.medianW, 88);
    assert.equal(baseline.groups.idle.medianH, 46);
    assert.ok(baseline.groups.idle.medianArea > 0, "medianArea must be computed");
    assert.ok(baseline.groups.death.medianArea > 0);
    const outliers = baseline.cells.filter((c) => c.outlier).map((c) => c.index).sort((a, b) => a - b);
    // Expected outliers under area-based heuristic:
    //   - cell 2:  area 1000 vs idle median 2100 = 48% → small-area
    //   - cell 11: bbox.w 123 in 128 cell = 96% > 92% → overflow-w
    // NOT flagged (legitimate pose variance with consistent area):
    //   - cells 4, 7: bbox dims off but area within ±10% of peers
    //   - cell 9: area 2400 vs death median 1900 → 1.26 ratio, inside
    //     largeAreaRatio threshold 1.50
    //   - cell 10: area at the death median
    assert.deepEqual(outliers, [2, 11], `unexpected outlier set: ${outliers.join(",")}`);
    const cell2 = baseline.cells.find((b) => b.index === 2);
    assert.ok(cell2.outlierReasons.includes("small-area"),
      `cell 2 must be flagged small-area; got: ${cell2.outlierReasons.join(",")}`);
    const cell11 = baseline.cells.find((b) => b.index === 11);
    assert.ok(cell11.outlierReasons.includes("overflow-w"),
      `cell 11 must be flagged overflow-w; got: ${cell11.outlierReasons.join(",")}`);
    // Cells previously flagged by bbox-only heuristic must now be CLEAN.
    for (const idx of [4, 7, 9, 10]) {
      const c = baseline.cells.find((b) => b.index === idx);
      assert.ok(!c.outlier, `cell ${idx} must NOT be flagged under area-based heuristic; got: ${c.outlierReasons.join(",")}`);
    }
    assert.ok(cell11.overflowW, "cell 11 bbox.w=123 in 128px cell must flag overflow-w");
  });

  test("sheet-vision: heuristicSheetActions (per-group mode) emits a rescale per outlier with correct factor + clamp", async () => {
    const { heuristicSheetActions } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle" }, { index: 1, group: "idle" }, { index: 2, group: "idle" },
    ];
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 88, h: 50 }, area: 2200 },
      { index: 1, row: 0, col: 1, bbox: { w: 88, h: 50 }, area: 2200 },
      // Cell 2 area is ~40% of peers → small-area outlier.
      // Rescale factor = sqrt(2200/880) ≈ 1.58 → damped 0.6× → ~1.35.
      { index: 2, row: 0, col: 2, bbox: { w: 53, h: 30 }, area: 880 },
    ];
    const result = heuristicSheetActions({
      measurements, cells,
      sheetDims: { cellW: 128, cellH: 96 },
      options: { flagSize: true }, // opt into gated peer-size flags
    });
    assert.equal(result.mode, "per-group");
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].type, "rescale");
    assert.equal(result.actions[0].cell, 2);
    // Raw factor = max(88/53, 50/30) ≈ 1.667. Damped by 0.6:
    //   1 + 0.6 × (1.667 − 1) = 1.4. Clamped to maxRescale=1.8.
    assert.ok(result.actions[0].relative_size > 1.2 && result.actions[0].relative_size <= 1.8,
      `expected damped enlarge factor in (1.2, 1.8]; got ${result.actions[0].relative_size}`);
    assert.match(result.actions[0].reason, /idle group/);
    assert.match(result.actions[0].reason, /damped/);
  });

  test("sheet-vision: heuristic does NOT flag aspect-only deviations (anatomy judgement is the LLM's job)", async () => {
    // 2026-05-26: aspect-break removed from the heuristic. The death
    // group's aspects legitimately span (standing → falling → lying);
    // the heuristic conflated this with anatomy mismatch and falsely
    // promoted to `regen`. Anatomy is now an LLM-only call. Heuristic
    // sticks to OBJECTIVE signals (area outliers, cell overflow).
    const { heuristicSheetActions, computeSheetBaselines } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 9,  group: "death" },
      { index: 10, group: "death" },
      { index: 11, group: "death" },
    ];
    const measurements = [
      { index: 9,  bbox: { w: 60,  h: 40 }, row: 1, col: 3, area: 1800 }, // aspect 1.5
      { index: 10, bbox: { w: 88,  h: 34 }, row: 1, col: 4, area: 1850 }, // aspect 2.59
      { index: 11, bbox: { w: 100, h: 32 }, row: 1, col: 5, area: 1700 }, // aspect 3.13
    ];
    const result = heuristicSheetActions({
      measurements, cells,
      sheetDims: { cellW: 128, cellH: 96 },
    });
    // No `regen` from heuristic — aspect-break is gone.
    assert.equal(result.actions.filter((a) => a.type === "regen").length, 0,
      `heuristic must not emit regen on aspect alone; got: ${JSON.stringify(result.actions)}`);
    // The aspect data IS still computed and exposed for the LLM prompt.
    const baseline = computeSheetBaselines({
      cells, measurements, sheetDims: { cellW: 128, cellH: 96 },
    });
    assert.ok(baseline.groups.death.medianAspect > 0, "medianAspect must still be computed for LLM input");
    assert.ok(baseline.groups.death.aspectVariance > 0, "aspectVariance must still be computed");
  });

  test("sheet-vision: buildAnimationFlowPrompt: per-phase 3-cell prompt with phase-specific rules + global cell indices", async () => {
    const { buildAnimationFlowPrompt } = await import("../lib/sheet-vision.mjs");
    const prompt = buildAnimationFlowPrompt({
      assetId: "unit:ash_hound:sprite",
      phaseName: "death",
      cellIndices: [9, 10, 11],
      cellDirectives: [
        { intent: "hit recoil", ai_pose_directive: "Twisted body, still on feet." },
        { intent: "falling",    ai_pose_directive: "Mid-collapse." },
        { intent: "lying",      ai_pose_directive: "Final resting pose." },
      ],
      stripPath: "/tmp/death-strip.png",
    });
    assert.match(prompt, /3-frame ANIMATION SEQUENCE/);
    assert.match(prompt, /Death animation/);
    assert.match(prompt, /PROGRESSIVE collapse/);
    assert.match(prompt, /hit recoil/);
    assert.match(prompt, /Twisted body/);
    assert.match(prompt, /frame_scores/);
    assert.match(prompt, /global cell 9/);
    assert.match(prompt, /global cell 11/);
    assert.match(prompt, /cell indices in `actions` are GLOBAL/);
  });

  test("sheet-vision: parseAnimationFlowResponse extracts frame_scores + actions", async () => {
    const { parseAnimationFlowResponse } = await import("../lib/sheet-vision.mjs");
    const parsed = parseAnimationFlowResponse(JSON.stringify({
      frame_scores: { "1": 8, "2": 3, "3": 7 },
      actions: [
        { type: "regen", cell: 4, reason: "passing pose anatomically wrong" },
        { type: "rescale", cell: 5, relative_size: 1.2, reason: "slightly short" },
        { type: "bogus", cell: 0, reason: "filtered" },
      ],
      notes: "the sequence breaks at frame 2",
    }));
    assert.equal(parsed.actions.length, 2);
    assert.deepEqual(parsed.frame_scores, { "1": 8, "2": 3, "3": 7 });
    assert.equal(parsed.actions[0].type, "regen");
    assert.equal(parsed.actions[1].relative_size, 1.2);
  });

  test("sheet-vision: parseSheetEvalResponse accepts the new `regen` action type", async () => {
    const { parseSheetEvalResponse } = await import("../lib/sheet-vision.mjs");
    const parsed = parseSheetEvalResponse(JSON.stringify({
      actions: [
        { type: "regen", cell: 4, reason: "locomotion passing pose anatomically wrong" },
        { type: "rescale", cell: 9, relative_size: 1.35, reason: "small" },
      ],
    }));
    assert.equal(parsed.actions.length, 2);
    const regenAction = parsed.actions.find((a) => a.type === "regen");
    assert.ok(regenAction, "regen action must survive parsing");
    assert.equal(regenAction.cell, 4);
    assert.match(regenAction.reason, /locomotion/);
  });

  test("sheet-vision: heuristicSheetActions damping factor: a 1.6 raw factor lands as 1.36 with default 0.6 damping", async () => {
    const { heuristicSheetActions } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle" }, { index: 1, group: "idle" }, { index: 2, group: "idle" },
    ];
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 88, h: 50 }, area: 2200 },
      { index: 1, row: 0, col: 1, bbox: { w: 88, h: 50 }, area: 2200 },
      // Cell 2 area ~860 vs peers 2200 → sqrt(2200/860) ≈ 1.60 raw.
      { index: 2, row: 0, col: 2, bbox: { w: 55, h: 31 }, area: 860 },
    ];
    const result = heuristicSheetActions({
      measurements, cells,
      sheetDims: { cellW: 128, cellH: 96 },
      options: { flagSize: true }, // opt into gated peer-size flags
    });
    assert.equal(result.actions.length, 1);
    // Raw factor ≈ 50/31 = 1.613. Damped 0.6: 1 + 0.6 × 0.613 = 1.368.
    assert.ok(Math.abs(result.actions[0].relative_size - 1.368) < 0.02,
      `expected ≈ 1.368 with damping 0.6; got ${result.actions[0].relative_size}`);
  });

  test("sheet-vision: heuristicSheetActions (per-group) detects cell-overflow and shrinks below the cell boundary", async () => {
    const { heuristicSheetActions } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 9,  group: "death" }, { index: 10, group: "death" }, { index: 11, group: "death" },
    ];
    const measurements = [
      { index: 9,  bbox: { w: 88, h: 38 }, row: 1, col: 3 },
      { index: 10, bbox: { w: 88, h: 38 }, row: 1, col: 4 },
      // Cell 11 width 123 in 128 cell = 96%, exceeds overflow threshold 92%.
      { index: 11, bbox: { w: 123, h: 38 }, row: 1, col: 5 },
    ];
    const result = heuristicSheetActions({
      measurements, cells,
      sheetDims: { cellW: 128, cellH: 96 },
    });
    assert.equal(result.actions.length, 1);
    const a = result.actions[0];
    assert.equal(a.cell, 11);
    // Factor should be 0.85 * 128 / 123 ≈ 0.884.
    assert.ok(a.relative_size > 0.8 && a.relative_size < 0.95, `unexpected shrink factor ${a.relative_size}`);
    assert.match(a.reason, /overflow|exceeds/i);
  });

  test("sheet-vision: heuristicSheetActions (legacy sheet-wide mode) preserved when cells arg is omitted", async () => {
    const { heuristicSheetActions } = await import("../lib/sheet-vision.mjs");
    const measurements = [
      { index: 0, bbox: { w: 88, h: 90, x: 20, y: 0 } }, // saturated (y<=1) → shrink
      { index: 1, bbox: { w: 88, h: 50, x: 20, y: 40 } },
      { index: 2, bbox: { w: 88, h: 52, x: 20, y: 38 } },
    ];
    const result = heuristicSheetActions({ measurements, options: { cellH: 96 } });
    assert.equal(result.mode, "legacy-sheet");
    // Cell 0 is saturated → should be flagged for shrink.
    const cell0Action = result.actions.find((a) => a.cell === 0);
    assert.ok(cell0Action, "cell 0 saturated should emit an action");
    assert.ok(cell0Action.relative_size < 1, `saturated cell should shrink; got ${cell0Action.relative_size}`);
  });

  test("sheet-vision: buildSheetEvalPrompt embeds outlier flags and per-group baselines so the LLM can't miss them", async () => {
    const { buildSheetEvalPrompt } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle", intent: "idle anchor", ai_pose_directive: "Stand still." },
      { index: 1, group: "idle", intent: "idle B",      ai_pose_directive: "Subtle variation." },
      { index: 2, group: "idle", intent: "idle 3",      ai_pose_directive: "Third variant." },
    ];
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 88, h: 50 }, area: 2200 },
      { index: 1, row: 0, col: 1, bbox: { w: 88, h: 50 }, area: 2200 },
      // small-area outlier (area < 65% of group median)
      { index: 2, row: 0, col: 2, bbox: { w: 60, h: 30 }, area: 900 },
    ];
    const prompt = buildSheetEvalPrompt({
      assetId: "unit:test:sprite",
      cells, measurements,
      sheetPath: "/tmp/sheet.png",
      sheetDims: { w: 384, h: 96, cellW: 128, cellH: 96 },
      role: "creature-sprite",
      baselineOptions: { flagSize: true }, // opt into gated peer-size outlier markers
    });
    assert.match(prompt, /OUTLIER/);
    assert.match(prompt, /cells=\[0,1,2\]/);
    assert.match(prompt, /cell 2[\s\S]*?OUTLIER/);
    assert.match(prompt, /you MUST address each\)?:?\s*2/);
    assert.match(prompt, /idle\s+cells=\[0,1,2\].*median bbox = 88×50/);
    // Per-cell area + aspect should be in the prompt for LLM judgement.
    assert.match(prompt, /area:\s*900/);
    assert.match(prompt, /aspect:/);
  });

  test("sheet-vision: body-h outlier — small-body-h flagged + height-targeting rescale factor (the ash-scout case)", async () => {
    // 2026-05-26 v4 fixture: bodyBbox is now the primary character-
    // scale signal (post-erosion silhouette, drops thin sword/bow
    // tips). The ash-scout symptom: cells in row 1 of an assembled
    // sheet end up at visibly different sizes because the AREA-based
    // heuristic fired on extended-weapon poses (sword extension
    // inflates area without inflating perceived character size) and
    // shrank the wrong cells. body-h is robust to that.
    const { computeSheetBaselines, heuristicSheetActions } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle" }, { index: 1, group: "idle" }, { index: 2, group: "idle" },
    ];
    // Idle group: three close-but-distinct standing poses. Cell 1 has
    // been visibly shrunk (smaller body-h). Bbox/area can look noisy
    // because of legitimate sword-arm extension, but body-h is the
    // truth.
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 80, h: 88 }, area: 2300, bodyBbox: { w: 40, h: 70 } },
      { index: 1, row: 0, col: 1, bbox: { w: 85, h: 76 }, area: 2150, bodyBbox: { w: 38, h: 60 } },
      { index: 2, row: 0, col: 2, bbox: { w: 80, h: 88 }, area: 2300, bodyBbox: { w: 40, h: 70 } },
    ];
    const sheetDims = { w: 384, h: 96, cellW: 128, cellH: 96 };
    const baseline = computeSheetBaselines({ cells, measurements, sheetDims, options: { flagSize: true } });
    // medianBodyH = 70 (cells 0+2). Cell 1 ratio 60/70 ≈ 0.857 < idle
    // bound 0.90 → small-body-h flag.
    assert.equal(baseline.groups.idle.medianBodyH, 70, "idle group must compute medianBodyH from bodyBbox.h values");
    const cell1 = baseline.cells.find((c) => c.index === 1);
    assert.ok(cell1.outlierReasons.includes("small-body-h"),
      `cell 1 must be flagged small-body-h; got: ${cell1.outlierReasons.join(",")}`);
    // Heuristic rescale factor: median_body_h / cell_body_h = 70/60 = 1.167.
    // Damped by 0.6: 1 + 0.6 × 0.167 = 1.1.
    const actions = heuristicSheetActions({
      measurements, cells, sheetDims, options: { flagSize: true },
    });
    assert.equal(actions.actions.length, 1, "exactly one rescale on the body-h outlier");
    assert.equal(actions.actions[0].cell, 1);
    assert.equal(actions.actions[0].type, "rescale");
    assert.ok(Math.abs(actions.actions[0].relative_size - 1.1) < 0.02,
      `expected damped body factor ≈ 1.1; got ${actions.actions[0].relative_size}`);
    // The size signal is the body DIAGONAL √(w²+h²). For this fixture the
    // diagonal factor (median 81 / cell 71 ≈ 1.135, damped 0.6 → ~1.08)
    // is close to the old height factor, so the assertions above still
    // hold. The reason text reports "body-size".
    assert.match(actions.actions[0].reason, /body-size/);
  });

  test("sheet-vision: PERCEIVED size is mass-aware — a same-bbox but lower-MASS cell is flagged small (regression: 2026-05-28 row-2-looks-smaller)", async () => {
    const { computeSheetBaselines } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 0, group: "idle" }, { index: 1, group: "idle" }, { index: 2, group: "idle" },
    ];
    // All three have the SAME body bbox (60×60). Cells 0/1 are solid;
    // cell 2 is sparse (a dynamic/foreshortened pose — same box, far less
    // creature in it). A bbox-only metric would call all three equal; the
    // mass-aware perceived size must flag cell 2 as small.
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 64, h: 64 }, area: 3000, bodyBbox: { w: 60, h: 60 }, bodyMassPx: 2800 },
      { index: 1, row: 0, col: 1, bbox: { w: 64, h: 64 }, area: 3000, bodyBbox: { w: 60, h: 60 }, bodyMassPx: 2800 },
      { index: 2, row: 0, col: 2, bbox: { w: 64, h: 64 }, area: 1800, bodyBbox: { w: 60, h: 60 }, bodyMassPx: 1500 },
    ];
    const sheetDims = { w: 384, h: 96, cellW: 128, cellH: 96 };
    const baseline = computeSheetBaselines({ cells, measurements, sheetDims, options: { flagSize: true } });
    const cell2 = baseline.cells.find((c) => c.index === 2);
    assert.ok(cell2.outlierReasons.includes("small-body-h"),
      `same-bbox lower-mass cell must flag small; got: ${cell2.outlierReasons.join(",")}`);
    assert.ok(!baseline.cells.find((c) => c.index === 0).outlier, "the full-mass cell must NOT be flagged");
  });

  test("sheet-vision: body-h bounds are phase-aware — combat strike pose with lower body-h is NOT flagged", async () => {
    // 2026-05-26: combat-CONTACT pose is naturally lower than peers
    // (body coiled, head forward). bound for combat is 0.70 to allow
    // this without false-firing. Tests preserve the no-aspect-flagging
    // principle: pose shape variance is expected, scale isn't.
    const { computeSheetBaselines } = await import("../lib/sheet-vision.mjs");
    const cells = [
      { index: 6, group: "combat" }, { index: 7, group: "combat" }, { index: 8, group: "combat" },
    ];
    const measurements = [
      // windup + recover: standing-ish
      { index: 6, row: 1, col: 0, bbox: { w: 88, h: 45 }, area: 1950, bodyBbox: { w: 75, h: 42 } },
      // contact: body lower (head forward, strike pose) — body-h ~ 75% of peers
      { index: 7, row: 1, col: 1, bbox: { w: 86, h: 34 }, area: 1900, bodyBbox: { w: 75, h: 32 } },
      { index: 8, row: 1, col: 2, bbox: { w: 88, h: 49 }, area: 1950, bodyBbox: { w: 75, h: 44 } },
    ];
    const sheetDims = { w: 384, h: 96, cellW: 128, cellH: 96 };
    const baseline = computeSheetBaselines({ cells, measurements, sheetDims });
    // Cell 7 body-h 32 vs median 42 = 0.762 > combat bound 0.70 → NOT
    // flagged. Strike-pose variance is legitimate.
    const cell7 = baseline.cells.find((c) => c.index === 7);
    assert.ok(!cell7.outlier,
      `combat contact cell 7 must NOT be flagged (body-h 0.762 > combat bound 0.70); got reasons: ${cell7.outlierReasons.join(",")}`);
  });

  test("driver: computeUnitWorkDir produces .tmp/<YYYYMMDD_HHMMSS>/<slug> so each run gets its own scratch folder (multi-run isolation)", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    // Local-time YYYYMMDD_HHMMSS — pre-2026-05-27 was date-only (YYYYMMDD)
    // but same-day re-runs on the same unit clobbered prior strips.
    const when = new Date(2026, 4, 26, 14, 30, 15);
    assert.equal(driver.computeUnitWorkDir("ash_hound", when), ".tmp/20260526_143015/ash_hound");
    // Two calls a second apart resolve to distinct folders — that's
    // the whole point of the time suffix.
    const later = new Date(2026, 4, 26, 14, 30, 16);
    assert.notEqual(driver.computeUnitWorkDir("ash_hound", later), driver.computeUnitWorkDir("ash_hound", when));
    // Edge case: zero-padding on single-digit components.
    const earlyMorning = new Date(2026, 0, 5, 3, 7, 9);
    assert.equal(driver.computeUnitWorkDir("phoenix", earlyMorning), ".tmp/20260105_030709/phoenix");
  });

  test("driver: shouldRunSheetQc runs whenever the sprite was produced — per-group QC rejections no longer suppress the proportion pass (regression: 2026-05-28)", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    // The previously-broken default: a sprite shipped + marked done, but
    // per-group animation QC had rejected groups (regen requested while
    // --qc-auto-regen off). There is deliberately NO rejected-count input
    // here — sheet-QC must run regardless of the per-group verdict.
    assert.equal(
      driver.shouldRunSheetQc({ skipSheetQc: false, sessionStatus: "exited_ok", spriteNewlyDone: true }),
      true,
    );
  });

  test("driver: shouldRunSheetQc is gated off by --skip-sheet-qc, non-ok session, or no sprite produced", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    assert.equal(
      driver.shouldRunSheetQc({ skipSheetQc: true, sessionStatus: "exited_ok", spriteNewlyDone: true }),
      false,
      "--skip-sheet-qc must disable the pass",
    );
    assert.equal(
      driver.shouldRunSheetQc({ skipSheetQc: false, sessionStatus: "aborted", spriteNewlyDone: true }),
      false,
      "a non-ok codex session must not trigger sheet-QC",
    );
    assert.equal(
      driver.shouldRunSheetQc({ skipSheetQc: false, sessionStatus: "exited_ok", spriteNewlyDone: false }),
      false,
      "no newly-produced sprite means there is nothing to QC",
    );
  });

  test("driver: runSheetQcForUnit reverts oscillating-cell rescales to assembler-normalized size (clears override, no regen)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-sheet-qc-osc-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    const unitWorkDirAbs = path.join(tmp, "tmp-by-date", "ash_scout");
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    const visionCap = path.join(repoRoot, ".tmp", ".codex-vision-cap");
    try { await fs.unlink(visionCap); } catch {}
    try {
      const spriteDirAtWork = path.join(unitWorkDirAbs, "sprite");
      await fs.mkdir(spriteDirAtWork, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const f = path.join(spriteDirAtWork, `group-${g + 1}-${groups[g]}.png`);
        assert.equal(spawnSync("magick", ["-size", "900x300", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 50,50 350,250", f], { encoding: "utf8" }).status, 0);
      }
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 10,10 80,80", sheetPath], { encoding: "utf8" }).status, 0);

      // Stub codex: round 1 returns enlarge action on cell 9 (1.3x);
      // round 2 returns shrink action on cell 9 (0.7x). The driver must
      // detect this flip and REVERT cell 9 to the assembler-normalized
      // size (clear its override + lock it) instead of promoting to regen.
      const callCounterPath = path.join(tmp, "call-count");
      const codexStub = path.join(tmp, "codex-stub.sh");
      await fs.writeFile(
        codexStub,
        "#!/bin/sh\nout_path=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    shift\n    out_path=\"$1\"\n  fi\n  shift\ndone\nif [ -z \"$out_path\" ]; then\n  exit 0\nfi\ncount=0\nif [ -f " + JSON.stringify(callCounterPath) + " ]; then\n  count=$(cat " + JSON.stringify(callCounterPath) + ")\nfi\ncount=$((count + 1))\necho $count > " + JSON.stringify(callCounterPath) + "\nif [ \"$count\" = \"1\" ]; then\n  printf '%s' '{\"actions\": [{\"type\": \"rescale\", \"cell\": 9, \"relative_size\": 1.3, \"reason\": \"small\"}]}' > \"$out_path\"\nelse\n  printf '%s' '{\"actions\": [{\"type\": \"rescale\", \"cell\": 9, \"relative_size\": 0.7, \"reason\": \"now too tall\"}]}' > \"$out_path\"\nfi\nexit 0\n",
        "utf8",
      );
      await fs.chmod(codexStub, 0o755);

      const opts = {
        skipSheetQc: false,
        sheetQcMaxRounds: 2,
        quiet: true,
        codexBin: codexStub,
        sandbox: "read-only",
        bypassApprovals: false,
        timeoutSeconds: 30,
        responsiveCell: false,
        sheetQcFallback: "heuristic",
      };
      await driver.runSheetQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
        unitWorkDirAbs,
      });
      const sheetQcDir = path.join(unitWorkDirAbs, "sprite", "debug", "sheet-qc");
      // Round 1 should be a regular rescale; round 2 detects the sign flip
      // and REVERTS the cell to the assembler-normalized size (clears the
      // override) instead of burning an expensive regen on a non-defect.
      const round1 = JSON.parse(await fs.readFile(path.join(sheetQcDir, "round-1", "round-log.json"), "utf8"));
      const round2 = JSON.parse(await fs.readFile(path.join(sheetQcDir, "round-2", "round-log.json"), "utf8"));
      assert.equal(round1.actions[0].type, "rescale", "round 1 must be the original rescale");
      assert.equal(round2.actions[0].type, "revert-size", `round 2 should revert to assembler-normalized size; got ${round2.actions[0].type}`);
      assert.match(round2.actions[0].reason, /oscillation/);
      assert.match(round2.actions[0].reason, /1\.30 → 0\.70/);
      // The oscillating cell must NOT be promoted to a costly regen.
      const summary = JSON.parse(await fs.readFile(path.join(sheetQcDir, "summary.json"), "utf8"));
      assert.ok(!summary.regenStuckCells.some((c) => c.cell === 9),
        `oscillating cell 9 must NOT be promoted to regen; got: ${JSON.stringify(summary.regenStuckCells)}`);
      // Round 2's revert clears cell 9's override → it renders at the
      // assembler-normalized scale (no per-cell target_fill left behind).
      const round2Results = JSON.parse(await fs.readFile(path.join(sheetQcDir, "round-2", "action-results.json"), "utf8"));
      assert.ok(
        round2Results.some((r) => r.action.type === "revert-size" && r.action.cell === 9 && r.result.ok),
        `round 2 must clear cell 9's override; got: ${JSON.stringify(round2Results.map((r) => r.action.type))}`,
      );
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runSheetQcForUnit surfaces `regen` actions as STUCK lines + aggregates them in the sheet-qc summary (no auto-apply)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-sheet-qc-regen-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    const unitWorkDirAbs = path.join(tmp, "tmp-by-date", "ash_scout");
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    const visionCap = path.join(repoRoot, ".tmp", ".codex-vision-cap");
    try { await fs.unlink(visionCap); } catch {}
    try {
      const spriteDirAtWork = path.join(unitWorkDirAbs, "sprite");
      await fs.mkdir(spriteDirAtWork, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const f = path.join(spriteDirAtWork, `group-${g + 1}-${groups[g]}.png`);
        assert.equal(spawnSync("magick", ["-size", "900x300", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 50,50 350,250", f], { encoding: "utf8" }).status, 0);
      }
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 10,10 80,80", sheetPath], { encoding: "utf8" }).status, 0);

      // Codex stub: round 1 emits a `regen` action on cell 4 (locomotion
      // passing pose). The driver must NOT try to apply it via
      // override-cell / flip-cell — it must defer and log STUCK.
      const codexStub = path.join(tmp, "codex-stub.sh");
      await fs.writeFile(
        codexStub,
        "#!/bin/sh\nout_path=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    shift\n    out_path=\"$1\"\n  fi\n  shift\ndone\nif [ -z \"$out_path\" ]; then\n  exit 0\nfi\nprintf '%s' '{\"actions\": [{\"type\": \"regen\", \"cell\": 4, \"reason\": \"locomotion passing pose anatomically wrong\"}], \"ok_cells\": []}' > \"$out_path\"\nexit 0\n",
        "utf8",
      );
      await fs.chmod(codexStub, 0o755);

      const opts = {
        skipSheetQc: false,
        sheetQcMaxRounds: 1,
        quiet: true,
        codexBin: codexStub,
        sandbox: "read-only",
        bypassApprovals: false,
        timeoutSeconds: 30,
        responsiveCell: false,
        sheetQcFallback: "heuristic",
      };
      const result = await driver.runSheetQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
        unitWorkDirAbs,
      });
      const sheetQcDir = path.join(unitWorkDirAbs, "sprite", "debug", "sheet-qc");
      const round1Dir = path.join(sheetQcDir, "round-1");
      const actionResults = JSON.parse(await fs.readFile(path.join(round1Dir, "action-results.json"), "utf8"));
      assert.equal(actionResults.length, 1);
      assert.equal(actionResults[0].action.type, "regen");
      assert.ok(actionResults[0].result.deferred, "regen should be marked deferred");
      assert.ok(actionResults[0].result.ok, "regen action result must report ok (deferred = OK, not failure)");
      assert.match(actionResults[0].result.stdoutTail, /STUCK: regen recommended for cell 4/);

      const roundLog = JSON.parse(await fs.readFile(path.join(round1Dir, "round-log.json"), "utf8"));
      assert.equal(roundLog.regenStuckCells.length, 1);
      assert.equal(roundLog.regenStuckCells[0].cell, 4);
      assert.equal(roundLog.regenStuckCells[0].group, "locomotion");

      const summary = JSON.parse(await fs.readFile(path.join(sheetQcDir, "summary.json"), "utf8"));
      assert.equal(summary.regenStuckCells.length, 1);
      assert.equal(summary.regenStuckCells[0].cell, 4);
      assert.equal(summary.regenStuckCells[0].round, 1);
      assert.ok(result, "should return a result object");
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runSheetQcForUnit looks for group strips in unitWorkDirAbs, NOT the codex-driver run-dir (regression: 2026-05-26 path-mismatch bug)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-sheet-qc-paths-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    // unitWorkDir simulates `.tmp/<YYYYMMDD_HHMMSS>/<slug>` — where
    // codex actually writes group strips. The driver's run-dir holds
    // session logs and the prompt, NOT strips.
    const unitWorkDirAbs = path.join(tmp, "tmp-by-date", "ash_scout");
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    const visionCap = path.join(repoRoot, ".tmp", ".codex-vision-cap");
    try { await fs.unlink(visionCap); } catch {}
    try {
      // Strips written ONLY at the unit-work dir, NEVER at runDir.
      const spriteDirAtWork = path.join(unitWorkDirAbs, "sprite");
      await fs.mkdir(spriteDirAtWork, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const f = path.join(spriteDirAtWork, `group-${g + 1}-${groups[g]}.png`);
        assert.equal(
          spawnSync("magick", ["-size", "900x300", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 50,50 350,250", f], { encoding: "utf8" }).status,
          0,
        );
      }
      // Sheet at pack path; the driver passes the asset's manifest path.
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 10,10 80,80", sheetPath], { encoding: "utf8" }).status, 0);

      // Stub codex that returns a flip action on cell 4 (locomotion).
      // The flip action requires the strip to exist — without the
      // fix, the driver would look at runDir/ash_scout/sprite/ and
      // fail with "strip missing".
      const codexStub = path.join(tmp, "codex-stub.sh");
      await fs.writeFile(
        codexStub,
        "#!/bin/sh\nout_path=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    shift\n    out_path=\"$1\"\n  fi\n  shift\ndone\nif [ -z \"$out_path\" ]; then\n  exit 0\nfi\nprintf '%s' '{\"actions\": [{\"type\": \"flip\", \"cell\": 4, \"reason\": \"test\"}], \"ok_cells\": []}' > \"$out_path\"\nexit 0\n",
        "utf8",
      );
      await fs.chmod(codexStub, 0o755);

      const opts = {
        skipSheetQc: false,
        sheetQcMaxRounds: 1,
        quiet: true,
        codexBin: codexStub,
        sandbox: "read-only",
        bypassApprovals: false,
        timeoutSeconds: 30,
        responsiveCell: false,
        sheetQcFallback: "heuristic",
      };
      const result = await driver.runSheetQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
        unitWorkDirAbs,
      });
      // The flip action should locate the strip at unitWorkDirAbs/sprite.
      // Round-1 debug bundle co-locates under the unit-work dir too.
      const sheetQcDir = path.join(unitWorkDirAbs, "sprite", "debug", "sheet-qc");
      const round1Dir = path.join(sheetQcDir, "round-1");
      const actionResultsPath = path.join(round1Dir, "action-results.json");
      const actionResults = JSON.parse(await fs.readFile(actionResultsPath, "utf8"));
      assert.equal(actionResults.length, 1);
      assert.equal(actionResults[0].action.type, "flip");
      // Pre-fix this was `ok: false` with stderr "strip … missing".
      // Post-fix the strip is found and flip-cell runs (status 0).
      assert.ok(
        actionResults[0].result.ok || !/missing/.test(actionResults[0].result.stderrTail ?? ""),
        `flip should not fail with "missing"; got: ${actionResults[0].result.stderrTail}`,
      );
      assert.ok(result, "should return a result object");
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("eval-sheet --dry-prompt: builds the prompt + writes the debug bundle without spawning Codex", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-eval-sheet-dry-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Create a minimal 576x480 sheet so eval-sheet has something to measure.
      // The fixture asset (unit:ash_scout:sprite) points to a path under
      // ASSETS_PACK_ROOT; eval-sheet without --sheet uses that.
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      // Draw 12 rectangles at the painted_cells positions so each cell has a measurable bbox.
      const args = ["-size", "576x480", "xc:none", "-fill", "#aa5522"];
      const layout = [
        [0, 0], [128, 0], [256, 0], [384, 0], [512, 0], [640, 0],
        [0, 96], [128, 96], [256, 96], [384, 96], [512, 96], [640, 96],
      ];
      for (const [bx, by] of layout) {
        // Pixel offsets are in role-default 96 grid. Sheet is 576 wide → cap col offsets.
        const sx = Math.min(bx, 480);
        const sy = by;
        args.push("-draw", `rectangle ${sx + 10},${sy + 10} ${sx + 80},${sy + 80}`);
      }
      args.push(sheetPath);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const debugDir = path.join(tmp, "debug-out");
      const r = runAssets(
        ["eval-sheet", "unit:ash_scout:sprite", "--dry-prompt", `--debug-dir=${debugDir}`],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /Evaluate the assembled 2D sprite sheet/);
      assert.match(r.stdout, /cell 0 \(idle/);

      // Debug bundle written even in dry-prompt mode.
      const promptFile = path.join(debugDir, "sheet-eval-prompt.txt");
      const snapshot = path.join(debugDir, "sheet-snapshot.png");
      const measurements = path.join(debugDir, "sheet-eval-measurements.json");
      assert.ok((await fs.stat(promptFile)).isFile(), "prompt file should be written");
      assert.ok((await fs.stat(snapshot)).isFile(), "snapshot should be copied");
      const mJson = JSON.parse(await fs.readFile(measurements, "utf8"));
      assert.equal(mJson.measurements.length, 12, "12 painted_cells → 12 measurements");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --responsive-cell: grows hi-Q cell + manifest + animset when a pose's projected bbox exceeds 96×96 runtime", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-responsive-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Strip layout: 1086x362, 3 cells. We need ONE pose with an
      // aspect that produces a projected bbox bigger than the default
      // 192x192 hi-Q cell once max-axis-fit kicks in. The simplest
      // way: make the bbox VERY wide (low aspect → max-axis is width,
      // and the resulting projected width exceeds the cell). With
      // target_fill 0.92 and a bbox of 600x100 in a 362 source-cell
      // (after trim), max-axis = 600 → scale = 0.92*192/600 = 0.294 →
      // projected = 176x29 (fits). So just making it BIGGER source-side
      // doesn't help. The trigger has to be a target_fill > 1, which
      // overflows the 192 hi-Q cell. Set cell 0's target_fill to 1.3.
      runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=1.3"]);
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          // Big square pose so the bbox max-axis dominates the cell.
          args.push("-draw", `rectangle ${xCenter - 120},71 ${xCenter + 120},291`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");

      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /\[responsive-cell\] grew hi-Q cell/);

      // Manifest sync: ash_scout's _cell_dim should now be larger than 96x96.
      const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      const asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
      const cellDim = asset._cell_dim;
      const m = cellDim.match(/^(\d+)x(\d+)$/);
      assert.ok(m, `_cell_dim shape: ${cellDim}`);
      const cw = Number(m[1]);
      const ch = Number(m[2]);
      assert.ok(cw > 96 || ch > 96, `_cell_dim ${cellDim} should expand past 96x96 with target_fill=1.3 on cell 0`);
      // Multiple-of-16 check.
      assert.equal(cw % 16, 0, `_cell_dim width ${cw} should be a multiple of 16`);
      assert.equal(ch % 16, 0, `_cell_dim height ${ch} should be a multiple of 16`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --responsive-cell + validation: manifest sync reaches the nested entry, so the hi-Q uniform-downscale check does NOT falsely fail (regression: 2026-05-28 stale-read)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-responsive-validate-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Reset ash_scout to baseline dims so the grow (and thus the sync +
      // uniform-downscale validation path this test targets) fires
      // regardless of test order: beforeEach only resets the ledger, so a
      // prior responsive-cell test may have already grown + synced
      // ash_scout in the shared temp manifest.
      {
        const m = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
        for (const p of m.packs) {
          for (const a of p.assets) {
            if (a.id === "unit:ash_scout:sprite") { a._cell_dim = "96x96"; a._dim = "96x96"; delete a._painted_cells_overrides; }
            else if (a.id === "unit:ash_scout:sprite:hiq") { a._cell_dim = "192x192"; a._dim = "192x192"; }
          }
        }
        await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(m, null, 2)}\n`, "utf8");
      }
      // Same trigger as the grow test: target_fill > 1 overflows the
      // hi-Q cell, so --responsive-cell grows it and re-syncs BOTH the
      // runtime and hi-Q _cell_dim. With validation ON, validateAsset
      // re-flattens the manifest to read the sibling runtime _cell_dim.
      // flattenAssets returns COPIES, so before the fix the sync only
      // touched the copies and the validator read the STALE pre-grow
      // runtime dim → spurious "non-uniform downscale" error + exit 1.
      runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=1.3"]);
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 120},71 ${xCenter + 120},291`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");

      // NOTE: validation is ENABLED here (no --no-validate) — that is the
      // whole point of the regression.
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.match(r.stdout, /\[responsive-cell\] grew hi-Q cell/, "the test only exercises the bug if the cell actually grew");
      assert.doesNotMatch(r.stdout, /non-uniform downscale/, `validator must not falsely flag a non-uniform downscale; stdout=${r.stdout}`);
      assert.doesNotMatch(r.stdout, /validation: invalid/, `validation must not be invalid; stdout=${r.stdout}`);
      assert.equal(r.status, 0, `assemble must exit 0 after a responsive-cell grow; stdout=${r.stdout}\nstderr=${r.stderr}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble: body-anchored scale keeps the BODY the same size across frames even when one frame has a wide thin extension (regression: 2026-05-28 wing/tail shrinks body)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-bodyanchor-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Reset ash_scout to a clean baseline.
      {
        const m = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
        for (const p of m.packs) {
          for (const a of p.assets) {
            if (a.id === "unit:ash_scout:sprite") { a._cell_dim = "128x96"; a._dim = "768x480"; delete a._painted_cells_overrides; }
            else if (a.id === "unit:ash_scout:sprite:hiq") { a._cell_dim = "256x192"; a._dim = "1536x960"; }
          }
        }
        await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(m, null, 2)}\n`, "utf8");
      }
      // Each cell gets an IDENTICAL body block (160×200). In the idle row,
      // cell 1 ALSO gets a thin horizontal bar extending right — a "wing /
      // tail" that widens the FULL silhouette without changing the body.
      // The pipeline must scale on the BODY so cell 1's body stays the
      // same size as its neighbours (the old full-silhouette anchor shrank
      // it ~20%, which is exactly the "attack smaller than idle" bug).
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xc = 181 + i * 362;
          args.push("-draw", `rectangle ${xc - 80},81 ${xc + 80},281`); // body block 160×200
          if (g === 1 && i === 1) {
            // thin 10px bar extending right from the body (a wing/tail)
            args.push("-draw", `rectangle ${xc + 80},176 ${xc + 170},186`);
          }
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");
      assert.equal(
        runAssets(["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-debug-bundle"], { ASSETS_PACK_ROOT: packRoot }).status,
        0,
      );
      // Measure body sizes of the assembled idle row.
      const ev = runAssets(["eval-sheet", "unit:ash_scout:sprite", "--evaluator-agent=heuristic", "--fallback=always", "--json"], { ASSETS_PACK_ROOT: packRoot });
      const report = JSON.parse(ev.stdout);
      const bodyMax = (idx) => {
        const m = report.measurements.find((x) => x.index === idx);
        return Math.max(m.bodyBbox.w, m.bodyBbox.h);
      };
      const [b0, b1, b2] = [bodyMax(0), bodyMax(1), bodyMax(2)];
      const peer = (b0 + b2) / 2;
      // cell 1 (the winged frame) body must stay within 12% of its plain
      // neighbours. Under the old full-silhouette anchor it came out ~20%
      // smaller because the wing dominated the fit.
      assert.ok(Math.abs(b1 - peer) / peer < 0.12,
        `winged frame body (${b1}) must match plain frames (${b0}, ${b2}) within 12%; got ratio ${(b1 / peer).toFixed(3)}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble: _airborne creature hovers (body lifted off the cell baseline) vs grounded feet-on-baseline (regression: 2026-05-28 flying pose)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-airborne-"));
    const packRoot = path.join(tmp, "packs");
    const groupsArgFor = async () => {
      const stripW = 1086; const stripH = 362; const paths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xc = 181 + i * 362;
          // WIDE, short body (200×100) so the diagonal-normalized body
          // does NOT fill the cell height — leaving headroom that makes
          // the airborne lift produce a measurable bottom gap.
          args.push("-draw", `rectangle ${xc - 100},131 ${xc + 100},231`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        paths.push(file);
      }
      return paths.map((p, i) => `${i + 1}=${p}`).join(",");
    };
    // bottom gap = transparent px between the silhouette's lowest point and
    // the cell's bottom edge. Grounded ⇒ ~0 (feet on baseline); airborne ⇒
    // a clear gap (creature hovers above the baseline).
    const bottomGap = async (cellW, cellH) => {
      const sheet = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      // %@ = ink bounding box "WxH+X+Y" with the TRUE offset (do NOT -trim
      // first — that resets Y to 0). bottom gap = cellH - (Y + H).
      const r = spawnSync("magick", [sheet, "-crop", `${cellW}x${cellH}+0+0`, "+repage", "-format", "%@", "info:"], { encoding: "utf8" });
      const m = r.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
      if (!m) return null;
      return cellH - (Number(m[4]) + Number(m[2])); // cellH - (Y + H)
    };
    const setManifest = async (airborne) => {
      const man = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      for (const p of man.packs) {
        for (const a of p.assets) {
          if (a.id === "unit:ash_scout:sprite") { a._cell_dim = "128x96"; a._dim = "768x480"; delete a._painted_cells_overrides; if (airborne) a._airborne = true; else delete a._airborne; }
          else if (a.id === "unit:ash_scout:sprite:hiq") { a._cell_dim = "256x192"; a._dim = "1536x960"; }
        }
      }
      await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(man, null, 2)}\n`, "utf8");
    };
    try {
      const groupsArg = await groupsArgFor();
      await setManifest(false);
      assert.equal(runAssets(["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-validate", "--no-debug-bundle"], { ASSETS_PACK_ROOT: packRoot }).status, 0);
      const grounded = await bottomGap(128, 96); // idle cell 0
      await setManifest(true);
      assert.equal(runAssets(["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-validate", "--no-debug-bundle"], { ASSETS_PACK_ROOT: packRoot }).status, 0);
      const airborne = await bottomGap(128, 96);
      assert.ok(grounded != null && airborne != null, `measured gaps grounded=${grounded} airborne=${airborne}`);
      assert.ok(grounded <= 4, `grounded creature should sit ~on the baseline (gap ${grounded})`);
      assert.ok(airborne > grounded + 8, `airborne creature must hover well above the baseline (gap ${airborne} vs grounded ${grounded})`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --responsive-cell: a creature whose declared _cell_dim exceeds the role default is NOT shrunk to the role default (regression: 2026-05-28 phoenix downsize)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-responsive-floor-"));
    const packRoot = path.join(tmp, "packs");
    try {
      // Declare ash_scout a deliberately-LARGER creature (192x144 runtime,
      // 384x288 hi-Q) — well above the 128x96 creature-sprite role
      // default. With ordinary poses (default target_fill), the projected
      // bbox would fit the role default, so before the fix the responsive
      // floor (role-default-only) shrank the cell down to 128x96. The
      // floor must instead be max(role-default, declared cell) so a
      // big-flying-elite (the chromatic_phoenix) keeps its size.
      {
        const m = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
        for (const p of m.packs) {
          for (const a of p.assets) {
            if (a.id === "unit:ash_scout:sprite") { a._cell_dim = "192x144"; a._dim = "1152x720"; delete a._painted_cells_overrides; }
            else if (a.id === "unit:ash_scout:sprite:hiq") { a._cell_dim = "384x288"; a._dim = "2304x1440"; }
          }
        }
        await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(m, null, 2)}\n`, "utf8");
      }
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 110},71 ${xCenter + 110},291`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");

      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);

      const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      const asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
      const m2 = asset._cell_dim.match(/^(\d+)x(\d+)$/);
      assert.ok(m2, `_cell_dim shape: ${asset._cell_dim}`);
      const cw = Number(m2[1]);
      const ch = Number(m2[2]);
      assert.ok(cw >= 192, `declared cell width 192 must be the floor; got ${asset._cell_dim} (role default 128 must NOT win)`);
      assert.ok(ch >= 144, `declared cell height 144 must be the floor; got ${asset._cell_dim}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("assemble --responsive-cell --no-manifest-sync: does NOT update the manifest", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-responsive-no-sync-"));
    const packRoot = path.join(tmp, "packs");
    try {
      runAssets(["override-cell", "unit:ash_scout:sprite", "--cell=0", "--target-fill=1.3"]);
      const manifestBefore = await fs.readFile(MANIFEST_PATH, "utf8");
      const stripW = 1086;
      const stripH = 362;
      const stripPaths = [];
      for (let g = 1; g <= 4; g += 1) {
        const file = path.join(tmp, `g${g}.png`);
        const args = ["-size", `${stripW}x${stripH}`, "xc:none", "-fill", "#cc7733"];
        for (let i = 0; i < 3; i += 1) {
          const xCenter = 181 + i * 362;
          args.push("-draw", `rectangle ${xCenter - 120},71 ${xCenter + 120},291`);
        }
        args.push(file);
        assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);
        stripPaths.push(file);
      }
      const groupsArg = stripPaths.map((p, i) => `${i + 1}=${p}`).join(",");
      const r = runAssets(
        ["assemble", "unit:ash_scout:sprite", `--groups=${groupsArg}`, "--responsive-cell", "--no-manifest-sync", "--no-animset", "--no-validate", "--no-debug-bundle"],
        { ASSETS_PACK_ROOT: packRoot },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      // The manifest should NOT have been written back (apart from the
      // earlier override-cell call which set the original target_fill).
      // We reload and assert the _cell_dim is unchanged from the value
      // saved at the start of this test (after override-cell call).
      const manifestAfter = await fs.readFile(MANIFEST_PATH, "utf8");
      assert.equal(manifestAfter, manifestBefore, "manifest must not change under --no-manifest-sync");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("qc-loop rescale action: spawns override-cell --multiply-target-fill via applyAction", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-rescale-action-"));
    try {
      // Snapshot the manifest's current target_fill (or absence) for cell 4.
      let manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      let asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
      delete asset._painted_cells_overrides; // start clean
      await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");

      const { runQcLoop } = await import("../lib/qc-loop.mjs");
      // Synthetic strip — eval-animation only cares that the file
      // exists for log emission. The rescale action doesn't read it.
      const stripPath = path.join(tmp, "strip.png");
      assert.equal(spawnSync("magick", ["-size", "900x300", "xc:none", stripPath], { encoding: "utf8" }).status, 0);

      const result = await runQcLoop({
        stripPath,
        groupName: "locomotion",
        assetId: "unit:ash_scout:sprite",
        cellCount: 3,
        maxRetries: 1,
        // Force a single rescale action regardless of diagnostic.
        onDecide: () => [{ type: "rescale", cell: 4, relative_size: 0.5, reason: "test" }],
      });
      // The loop reads the (eval-animation-clean) diagnostic, the test
      // decide callback returns a rescale, applyAction spawns the
      // override-cell CLI. After the loop, the manifest should have
      // cell 4's target_fill set to 0.92 * 0.5 = 0.46.
      manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
      asset = manifest.packs.flatMap((p) => p.assets).find((a) => a.id === "unit:ash_scout:sprite");
      // The CALL happens regardless of result.accepted (the deciding
      // factor is whether onDecide returned actions, which it did).
      assert.ok(asset._painted_cells_overrides?.["4"], `expected _painted_cells_overrides[4] to be written; got: ${JSON.stringify(asset._painted_cells_overrides)}`);
      assert.equal(asset._painted_cells_overrides["4"].target_fill, 0.46);
      // The result itself is not strictly relevant here, but the loop
      // should not have crashed.
      assert.ok(result);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runSheetQcForUnit emits per-round debug bundle (sheet-before / overrides snapshots / action-results / round-log / sheet-qc summary)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-sheet-qc-debug-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    const visionCap = path.join(repoRoot, ".tmp", ".codex-vision-cap");
    try { await fs.unlink(visionCap); } catch {}
    try {
      const unitDir = path.join(runDir, "ash_scout");
      const spriteDir = path.join(unitDir, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const f = path.join(spriteDir, `group-${g + 1}-${groups[g]}.png`);
        assert.equal(spawnSync("magick", ["-size", "900x300", "xc:none", f], { encoding: "utf8" }).status, 0);
      }
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 10,10 80,80", sheetPath], { encoding: "utf8" }).status, 0);
      // Stub `codex`: round 1 returns ONE rescale action so we
      // exercise the apply-then-reassemble path; round 2 returns
      // empty (sheet accepted). The counter increments ONLY on calls
      // with `-o <path>` (real exec invocations); the probe call
      // `codex exec --help` from detectCodexVisionCapability has no
      // `-o` and must not bump the counter.
      const callCounterPath = path.join(tmp, "call-count");
      const codexStub = path.join(tmp, "codex-stub.sh");
      await fs.writeFile(
        codexStub,
        "#!/bin/sh\nout_path=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    shift\n    out_path=\"$1\"\n  fi\n  shift\ndone\nif [ -z \"$out_path\" ]; then\n  # Probe / help — return empty success.\n  exit 0\nfi\ncount=0\nif [ -f " + JSON.stringify(callCounterPath) + " ]; then\n  count=$(cat " + JSON.stringify(callCounterPath) + ")\nfi\ncount=$((count + 1))\necho $count > " + JSON.stringify(callCounterPath) + "\nif [ \"$count\" = \"1\" ]; then\n  printf '%s' '{\"actions\": [{\"type\": \"rescale\", \"cell\": 5, \"relative_size\": 0.8, \"reason\": \"test\"}]}' > \"$out_path\"\nelse\n  printf '%s' '{\"actions\": []}' > \"$out_path\"\nfi\nexit 0\n",
        "utf8",
      );
      await fs.chmod(codexStub, 0o755);
      const opts = {
        skipSheetQc: false,
        sheetQcMaxRounds: 2,
        quiet: true,
        codexBin: codexStub,
        sandbox: "read-only",
        bypassApprovals: false,
        timeoutSeconds: 30,
        responsiveCell: false,
      };
      const result = await driver.runSheetQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
      });
      // result.ok should reflect whether the loop made forward progress
      // — even if assemble fails on round 1 (synthetic tiny strips),
      // the debug bundle for round 1 must still exist.
      const sheetQcDir = path.join(unitDir, "sprite", "debug", "sheet-qc");
      const round1Dir = path.join(sheetQcDir, "round-1");
      for (const f of [
        "sheet-before.png",
        "overrides-before.json",
        "eval-sheet-cli-result.json",
        "eval-sheet-result.json",
        "actions.json",
        "action-results.json",
        "overrides-after.json",
        "assemble-result.json",
        "round-log.json",
      ]) {
        const p = path.join(round1Dir, f);
        const exists = await fs.stat(p).then(() => true).catch(() => false);
        assert.ok(exists, `round-1 debug bundle missing ${f}`);
      }
      const roundLog = JSON.parse(await fs.readFile(path.join(round1Dir, "round-log.json"), "utf8"));
      assert.equal(roundLog.round, 1);
      assert.ok(
        ["applied", "assemble-failed"].includes(roundLog.outcome),
        `unexpected round-1 outcome: ${roundLog.outcome}`,
      );
      assert.equal(roundLog.actions.length, 1, "round-1 had one action");
      assert.equal(roundLog.actions[0].type, "rescale");
      assert.equal(roundLog.actions[0].cell, 5);

      const actionResults = JSON.parse(await fs.readFile(path.join(round1Dir, "action-results.json"), "utf8"));
      assert.equal(actionResults.length, 1);
      assert.equal(actionResults[0].action.cell, 5);
      assert.ok(actionResults[0].result, "action result must be captured");
      assert.ok(
        typeof actionResults[0].result.status === "number" || actionResults[0].result.status === null,
        "status must be a number or null",
      );

      // overrides-before vs overrides-after: rescale should mutate cell 5's target_fill
      // IF the override-cell call succeeded (captured in action-results).
      const overridesAfter = JSON.parse(await fs.readFile(path.join(round1Dir, "overrides-after.json"), "utf8"));
      if (actionResults[0].result.ok) {
        assert.ok(
          overridesAfter._painted_cells_overrides?.["5"]?.target_fill !== undefined,
          `expected overrides[5].target_fill set; got ${JSON.stringify(overridesAfter)}`,
        );
      }

      // Top-level summary.json must exist and reference round 1.
      const summary = JSON.parse(await fs.readFile(path.join(sheetQcDir, "summary.json"), "utf8"));
      assert.equal(summary.assetId, "unit:ash_scout:sprite");
      assert.ok(Array.isArray(summary.rounds));
      assert.ok(summary.rounds.length >= 1);

      // The result itself: ok=true regardless of assemble success
      // because the loop reached a decision (the assemble-failed path
      // also writes a debug bundle then returns).
      assert.ok(result, `result must be returned; got: ${JSON.stringify(result)}`);
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: writeConsolidatedQcSummary writes a qc-summary.json combining per-group QC + sheet QC results", async () => {
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-qc-summary-"));
    const runDir = path.join(tmp, "runs");
    try {
      const qcResult = {
        accepted: { idle: "p/idle.png", locomotion: "p/loco.flip-c1.png", combat: "p/combat.png", death: "p/death.png" },
        rejected: [],
        reassembled: true,
      };
      const sheetQcResult = {
        ok: true,
        rounds: 2,
        actions: [{ round: 1, actions: [{ type: "rescale", cell: 9, relative_size: 0.55 }] }],
        finalActions: [],
        summaryPath: path.join(runDir, "ash_scout/sprite/debug/sheet-qc/summary.json"),
      };
      await driver.writeConsolidatedQcSummary({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        qcResult,
        sheetQcResult,
        sessionStatus: "exited_ok",
      });
      const summaryPath = path.join(runDir, "ash_scout/sprite/debug/qc-summary.json");
      const summary = JSON.parse(await fs.readFile(summaryPath, "utf8"));
      assert.equal(summary.unit, "ash_scout");
      assert.equal(summary.sessionStatus, "exited_ok");
      assert.deepEqual(summary.perGroupQc.acceptedGroups, ["idle", "locomotion", "combat", "death"]);
      assert.deepEqual(summary.perGroupQc.rejected, []);
      assert.equal(summary.perGroupQc.reassembled, true);
      assert.equal(summary.sheetQc.ok, true);
      assert.equal(summary.sheetQc.rounds, 2);
      assert.equal(summary.sheetQc.finalActions.length, 0);
      assert.ok(summary.sheetQc.actionsByRound[0].actions[0].type === "rescale");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("driver: runSheetQcForUnit accepts on round 1 when eval-sheet returns 0 actions (codex bin stubbed)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const driver = await import("../assets-codex-driver.mjs");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "assets-sheet-qc-pass-"));
    const runDir = path.join(tmp, "runs");
    const packRoot = path.join(tmp, "packs");
    const previousPackRoot = process.env.ASSETS_PACK_ROOT;
    process.env.ASSETS_PACK_ROOT = packRoot;
    // Reset the codex vision-capability cache so the probe runs against
    // the stub for this test (otherwise a stale "image" entry could
    // cause the stub to be called with --image flags it ignores).
    const visionCap = path.join(repoRoot, ".tmp", ".codex-vision-cap");
    try { await fs.unlink(visionCap); } catch {}
    try {
      const unitDir = path.join(runDir, "ash_scout");
      const spriteDir = path.join(unitDir, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      // Stub strips (eval-sheet doesn't read them, but the driver expects them at canonical paths).
      const groups = ["idle", "locomotion", "combat", "death"];
      for (let g = 0; g < 4; g += 1) {
        const f = path.join(spriteDir, `group-${g + 1}-${groups[g]}.png`);
        assert.equal(spawnSync("magick", ["-size", "900x300", "xc:none", f], { encoding: "utf8" }).status, 0);
      }
      // Sheet must exist where the asset path resolves — eval-sheet reads
      // the asset's path field and joins it with ASSETS_PACK_ROOT.
      const sheetPath = path.join(packRoot, "emberwild_faction/assets/sprites/ash-scout.png");
      await fs.mkdir(path.dirname(sheetPath), { recursive: true });
      assert.equal(spawnSync("magick", ["-size", "576x480", "xc:none", "-fill", "#aa5522", "-draw", "rectangle 10,10 80,80", sheetPath], { encoding: "utf8" }).status, 0);

      // Stub `codex` binary — writes a canned `{actions:[]}` response
      // to whatever path follows `-o` in argv. Uses POSIX shell to stay
      // portable. The detectCodexVisionCapability probe invokes
      // `codex exec --help`; the stub returns success with no output
      // (no -o argument present), so capability resolves to "base64".
      const codexStub = path.join(tmp, "codex-stub.sh");
      await fs.writeFile(
        codexStub,
        "#!/bin/sh\nout_path=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    shift\n    out_path=\"$1\"\n  fi\n  shift\ndone\nif [ -n \"$out_path\" ]; then\n  printf '%s' '{\"actions\": []}' > \"$out_path\"\nfi\nexit 0\n",
        "utf8",
      );
      await fs.chmod(codexStub, 0o755);

      const opts = {
        skipSheetQc: false,
        sheetQcMaxRounds: 2,
        quiet: true,
        codexBin: codexStub,
        sandbox: "read-only",
        bypassApprovals: false,
        timeoutSeconds: 30,
        responsiveCell: false,
      };
      const result = await driver.runSheetQcForUnit({
        unit: { slug: "ash_scout", pack: "emberwild_faction" },
        runDir,
        opts,
      });
      // The stub returns `{ actions: [] }` so vision finds nothing. The
      // default `--sheet-qc-fallback=heuristic` then runs the
      // deterministic per-cell-bbox heuristic. On this synthetic sheet
      // (single 70x70 rectangle drawn at cell 0; all other cells empty)
      // the heuristic also finds nothing. Outcome: 1 round, accepted.
      assert.equal(result.ok, true, `expected ok; got: ${JSON.stringify(result)}`);
      // Read the round-1 actions.json to confirm 0 actions came from
      // BOTH vision AND heuristic before asserting rounds count.
      const round1ActionsPath = path.join(unitDir, "sprite/debug/sheet-qc/round-1/actions.json");
      const round1Actions = JSON.parse(await fs.readFile(round1ActionsPath, "utf8"));
      assert.equal(round1Actions.actions.length, 0, `round 1 should produce 0 actions; got: ${JSON.stringify(round1Actions.actions)}`);
      assert.equal(result.rounds, 1, `expected 1 round; got ${result.rounds}`);
      assert.equal(result.finalActions.length, 0);
    } finally {
      if (previousPackRoot === undefined) delete process.env.ASSETS_PACK_ROOT;
      else process.env.ASSETS_PACK_ROOT = previousPackRoot;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
