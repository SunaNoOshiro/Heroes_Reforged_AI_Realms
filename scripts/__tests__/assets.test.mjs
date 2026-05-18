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

  test("prompt for unit sprite: includes style anchor, palette hex, subject block, frame budget", () => {
    const r = runAssets(["prompt", "unit:ash_scout:sprite"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Hand-painted 2D fantasy/);
    assert.match(r.stdout, /baseline-corridor style/);
    // ash_scout has _cell_dim=96x96 override in the manifest → resolved
    // dims are 96x96 / 576x480, not the role default 128x96 / 768x480.
    assert.match(r.stdout, /Dimensions: 96x96/);
    assert.match(r.stdout, /Sheet: 576x480/);
    assert.match(r.stdout, /Anchor: pixel \(48,95\)/);
    assert.match(r.stdout, /Palette \(emberwild/);
    assert.match(r.stdout, /ember-orange #F25C29/);
    assert.match(r.stdout, /Forbidden colors:/);
    assert.match(r.stdout, /Frame budget:/);
    assert.match(r.stdout, /Animation sequences/);
    assert.match(r.stdout, /Subject \(what this specific asset depicts\):/);
    assert.match(r.stdout, /name: Ash Scout/);
    assert.match(r.stdout, /signature_detail:/);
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
    assert.match(r.stdout, /frames \[0,1,0,1\]/);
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
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.match(r.stdout, /assembled 12 cells/);
      assert.match(r.stdout, /576x480/);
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
      assert.match(ident.stdout, /^576x480/);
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
      // ash_scout's _cell_dim=96x96 override resolves to 96x96 frames.
      assert.equal(animset.frameSize.width, 96);
      assert.equal(animset.frameSize.height, 96);
      assert.deepEqual(animset.sequences.idle.frames, [0, 1, 0, 1]);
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
      assert.equal(identify.stdout, "2172x724");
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
});
