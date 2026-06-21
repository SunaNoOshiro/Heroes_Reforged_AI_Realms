// Unit tests for scripts/lib/chroma-sidecar.mjs — sidecar JSON I/O
// + the precedence rules in resolveChromaForAsset.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  SIDECAR_FILENAME,
  readSidecar,
  writeSidecar,
  resolveChromaForAsset,
} from "../lib/chroma-sidecar.mjs";

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-sidecar-"));
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("writeSidecar + readSidecar", () => {
  test("round-trip basic payload", async () => {
    const payload = {
      chosen: "magenta",
      reason: "teal collision on auroral_hound",
      swap_count: 1,
      candidate_scores: { green: { collisionPx: 2400 }, magenta: { collisionPx: 0 } },
    };
    const written = await writeSidecar(tmpDir, payload);
    assert.equal(written.chosen, "magenta");
    assert.equal(written.swap_count, 1);
    assert.ok(written.updated_at, "updated_at must be set");
    const read = await readSidecar(tmpDir);
    assert.deepEqual(read, written);
  });

  test("file written at <dir>/chroma.json", async () => {
    await writeSidecar(tmpDir, { chosen: "blue" });
    const expectedPath = path.join(tmpDir, SIDECAR_FILENAME);
    const exists = await fs.access(expectedPath).then(() => true).catch(() => false);
    assert.ok(exists, `expected sidecar at ${expectedPath}`);
  });

  test("readSidecar returns null when file missing", async () => {
    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), "no-sidecar-"));
    try {
      const r = await readSidecar(fresh);
      assert.equal(r, null);
    } finally {
      await fs.rm(fresh, { recursive: true, force: true });
    }
  });

  test("readSidecar returns null on malformed JSON", async () => {
    await fs.writeFile(path.join(tmpDir, SIDECAR_FILENAME), "{not valid", "utf8");
    const r = await readSidecar(tmpDir);
    assert.equal(r, null);
  });

  test("readSidecar returns null when chosen field missing", async () => {
    await fs.writeFile(path.join(tmpDir, SIDECAR_FILENAME), `{"reason":"x"}`, "utf8");
    const r = await readSidecar(tmpDir);
    assert.equal(r, null);
  });

  test("writeSidecar atomic-rename (no .tmp leftover on success)", async () => {
    await writeSidecar(tmpDir, { chosen: "green" });
    const entries = await fs.readdir(tmpDir);
    const tmpFiles = entries.filter((e) => e.includes(".tmp."));
    assert.equal(tmpFiles.length, 0, `no .tmp.* files should remain; got ${tmpFiles.join(", ")}`);
    assert.ok(entries.includes(SIDECAR_FILENAME));
  });

  test("writeSidecar throws when chosen is missing", async () => {
    await assert.rejects(() => writeSidecar(tmpDir, {}), /chosen/);
    await assert.rejects(() => writeSidecar(tmpDir, { chosen: 123 }), /chosen/);
  });

  test("writeSidecar throws when unitWorkDirAbs is missing", async () => {
    await assert.rejects(() => writeSidecar(null, { chosen: "green" }), /unitWorkDirAbs/);
  });
});

describe("resolveChromaForAsset (precedence)", () => {
  test("sidecar wins over asset._chroma", async () => {
    await writeSidecar(tmpDir, { chosen: "blue", reason: "sidecar wins" });
    const r = await resolveChromaForAsset({
      asset: { _chroma: "magenta", _pack: "emberwild_faction" },
      manifest: { packs: [{ packId: "emberwild_faction", _defaults: { _chroma: "green" } }] },
      unitWorkDirAbs: tmpDir,
    });
    assert.equal(r.chroma, "blue");
    assert.equal(r.source, "sidecar");
    assert.equal(r.sidecar.chosen, "blue");
  });

  test("asset._chroma wins over pack._defaults._chroma when no sidecar", async () => {
    const r = await resolveChromaForAsset({
      asset: { _chroma: "magenta", _pack: "emberwild_faction" },
      manifest: { packs: [{ packId: "emberwild_faction", _defaults: { _chroma: "green" } }] },
      unitWorkDirAbs: tmpDir,
    });
    assert.equal(r.chroma, "magenta");
    assert.equal(r.source, "asset");
  });

  test("pack._defaults._chroma is consulted when asset._chroma absent", async () => {
    const r = await resolveChromaForAsset({
      asset: { _pack: "emberwild_faction" },
      manifest: { packs: [{ packId: "emberwild_faction", _defaults: { _chroma: "blue" } }] },
    });
    assert.equal(r.chroma, "blue");
    assert.equal(r.source, "defaults");
  });

  test("ultimate fallback is green", async () => {
    const r = await resolveChromaForAsset({
      asset: { _pack: "unknown_pack" },
      manifest: { packs: [] },
    });
    assert.equal(r.chroma, "green");
    assert.equal(r.source, "fallback");
  });

  test("no unitWorkDirAbs → sidecar not consulted", async () => {
    await writeSidecar(tmpDir, { chosen: "blue" });
    const r = await resolveChromaForAsset({
      asset: { _chroma: "magenta", _pack: "emberwild_faction" },
      manifest: { packs: [] },
      // unitWorkDirAbs intentionally omitted
    });
    assert.equal(r.chroma, "magenta");
    assert.equal(r.source, "asset");
  });
});
