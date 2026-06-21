// Tests for the driver-side frame-gate wiring in
// scripts/assets-codex-driver.mjs: resolveBodyPlan (pure) and
// runFrameGateForUnit (integration — builds a real 3-cell strip and
// asserts the deterministic gate flags it blocking with zero LLM tokens).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { resolveBodyPlan, runFrameGateForUnit } from "../assets-codex-driver.mjs";
import { magickAvailable } from "../lib/magick-bbox.mjs";

describe("resolveBodyPlan", () => {
  test("explicit _body_plan wins", () => {
    assert.equal(resolveBodyPlan({ _body_plan: "biped" }), "biped");
    assert.equal(resolveBodyPlan({ _body_plan: "flyer" }), "flyer");
    assert.equal(resolveBodyPlan({ _body_plan: "quadruped" }), "quadruped");
  });
  test("_airborne maps to flyer", () => {
    assert.equal(resolveBodyPlan({ _airborne: true }), "flyer");
  });
  test("defaults to quadruped for null / empty / unknown", () => {
    assert.equal(resolveBodyPlan(null), "quadruped");
    assert.equal(resolveBodyPlan({}), "quadruped");
    assert.equal(resolveBodyPlan({ _body_plan: "bogus" }), "quadruped");
  });
});

describe("runFrameGateForUnit (integration)", () => {
  test("flags a group with a blank cell as blocking (MISSING), and skips missing strips", async (t) => {
    if (!magickAvailable()) { t.skip("magick not available"); return; }
    const work = await fs.mkdtemp(path.join(os.tmpdir(), "frame-gate-driver-"));
    try {
      const spriteDir = path.join(work, "sprite");
      await fs.mkdir(spriteDir, { recursive: true });
      // locomotion strip: cells 0 + 1 filled, cell 2 left transparent → MISSING.
      const strip = path.join(spriteDir, "group-2-locomotion.png");
      const r = spawnSync("magick", [
        "-size", "120x40", "xc:none",
        "(", "-size", "30x30", "xc:white", ")", "-geometry", "+5+5", "-composite",
        "(", "-size", "30x30", "xc:white", ")", "-geometry", "+45+5", "-composite",
        strip,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick strip build failed: ${r.stderr}`);

      const summary = await runFrameGateForUnit({
        unit: { slug: "gate_test_unit" },
        unitWorkDirAbs: work,
        opts: { quiet: true, gateAutoRegen: false },
      });

      assert.ok(summary.blockingPhases.includes("locomotion"),
        `expected locomotion blocking; got ${JSON.stringify(summary.blockingPhases)}`);
      const loco = summary.groups.find((g) => g.phase === "locomotion");
      assert.ok(loco && loco.findings.some((f) => f.type === "MISSING"),
        `expected a MISSING finding; got ${JSON.stringify(loco?.findings)}`);
      // The other three phases have no strip on disk → skipped, not blocking.
      assert.ok(summary.skipped.some((s) => s.phase === "idle"),
        "phases without a strip must be skipped, not failed");
      assert.equal(summary.bodyPlan, "quadruped", "unknown unit defaults to quadruped");
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  });
});
