// Integration tests for `assets resolve-chroma` — sidecar write +
// optional --persist-chroma manifest update. Mirrors the test
// scaffolding in scripts/__tests__/assets.test.mjs (env-var-injected
// temp manifest + ledger; subprocess invocation via spawnSync).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { repoRoot } from "../lib/repo-utils.mjs";

const REAL_MANIFEST_PATH = path.join(repoRoot, "docs/planning/mvp-asset-deliverables.json");

function runAssets(args, extraEnv = {}) {
  return spawnSync(process.execPath, ["scripts/assets.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

describe("assets resolve-chroma", () => {
  let tmpDir = null;
  let MANIFEST_PATH = null;
  let LEDGER_PATH = null;

  before(async () => {
    try { await fs.access(REAL_MANIFEST_PATH); } catch { throw new Error(`real manifest not found: ${REAL_MANIFEST_PATH}`); }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-resolve-cmd-"));
    MANIFEST_PATH = path.join(tmpDir, "mvp-asset-deliverables.json");
    LEDGER_PATH = path.join(tmpDir, "mvp-asset-progress.json");
    await fs.copyFile(REAL_MANIFEST_PATH, MANIFEST_PATH);
    process.env.ASSETS_MANIFEST_PATH = MANIFEST_PATH;
    process.env.ASSETS_PROGRESS_PATH = LEDGER_PATH;
  });

  after(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    delete process.env.ASSETS_MANIFEST_PATH;
    delete process.env.ASSETS_PROGRESS_PATH;
  });

  test("requires --chroma flag", () => {
    const r = runAssets(["resolve-chroma", "unit:ash_hound:sprite", "--reason=test"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--chroma=<name> is required/);
  });

  test("requires asset id", () => {
    const r = runAssets(["resolve-chroma", "--chroma=magenta", "--reason=test"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Usage: assets resolve-chroma/);
  });

  test("requires --unit-work or --persist-chroma", () => {
    const r = runAssets(["resolve-chroma", "unit:ash_hound:sprite", "--chroma=magenta", "--reason=test"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--unit-work|--persist-chroma/);
  });

  test("--unit-work writes a sidecar at <dir>/chroma.json", async () => {
    const unitWork = path.join(tmpDir, "uw-test-1");
    const r = runAssets([
      "resolve-chroma", "unit:ash_hound:sprite",
      "--chroma=magenta", "--reason=teal-collision",
      `--unit-work=${unitWork}`,
      "--swap-count=1",
      "--json",
    ]);
    assert.equal(r.status, 0, `expected exit 0; stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.chosen, "magenta");
    assert.equal(parsed.swap_count, 1);
    assert.equal(parsed.manifestUpdated, false);

    const sidecarPath = path.join(unitWork, "chroma.json");
    const sidecarRaw = await fs.readFile(sidecarPath, "utf8");
    const sidecar = JSON.parse(sidecarRaw);
    assert.equal(sidecar.chosen, "magenta");
    assert.equal(sidecar.reason, "teal-collision");
    assert.equal(sidecar.swap_count, 1);
    assert.ok(sidecar.updated_at, "updated_at must be present");
  });

  test("--persist-chroma updates _chroma on EVERY asset of the unit (sprite + portrait + icon + animset + reference)", async () => {
    // Pick a real unit. Use auroral_hound — currently _chroma=green.
    const r = runAssets([
      "resolve-chroma", "unit:auroral_hound:sprite",
      "--chroma=magenta",
      "--reason=auto-swap test",
      "--persist-chroma",
      "--json",
    ]);
    assert.equal(r.status, 0, `expected exit 0; stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.manifestUpdated, true);
    assert.ok(Array.isArray(parsed.manifestUpdatedAssets));
    assert.ok(parsed.manifestUpdatedAssets.length >= 3,
      `expected ≥3 unit assets touched; got ${parsed.manifestUpdatedAssets.length}: ${parsed.manifestUpdatedAssets.join(", ")}`);

    // Verify the manifest is well-formed JSON after the write.
    const manifestRaw = await fs.readFile(MANIFEST_PATH, "utf8");
    const manifest = JSON.parse(manifestRaw);

    // Every asset of unit:auroral_hound:* should now have _chroma="magenta".
    const updated = [];
    for (const pack of manifest.packs ?? []) {
      for (const a of pack.assets ?? []) {
        if (typeof a.id !== "string" || !a.id.startsWith("unit:auroral_hound:")) continue;
        updated.push({ id: a.id, chroma: a._chroma });
      }
    }
    assert.ok(updated.length > 0, "expected auroral_hound assets in manifest");
    for (const { id, chroma } of updated) {
      assert.equal(chroma, "magenta", `${id} should have _chroma=magenta after persist-chroma; got ${chroma}`);
    }
  });

  test("--persist-chroma rejects non-unit-scoped ids", () => {
    const r = runAssets([
      "resolve-chroma", "tile:terrain:grass",
      "--chroma=magenta",
      "--reason=test",
      "--persist-chroma",
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unit-scoped/i);
  });
});
