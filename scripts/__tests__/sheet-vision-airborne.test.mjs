// Regression tests for the AIRBORNE classification policy embedded in
// the sheet-eval vision prompt (scripts/lib/sheet-vision.mjs). The
// policy was hardened on 2026-05-29 after a winged-creature combat
// strike (chromatic_phoenix cell 7) kept being read as a GROUNDED
// "landing": the model exploited a "landing" clause and assumed a
// hidden planted foot under a flame burst. The fix removed the
// non-existent "landing" phase escape hatch and added an explicit
// obscured-feet rule. These assertions lock in the wording so the
// policy can't silently revert to the foot-contact-only version.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildSheetEvalPrompt } from "../lib/sheet-vision.mjs";

function minimalPrompt() {
  const cells = [
    { index: 6, group: "combat" },
    { index: 7, group: "combat" },
    { index: 8, group: "combat" },
  ];
  const measurements = cells.map((c) => ({
    index: c.index,
    bbox: { x: 0, y: 0, w: 200, h: 200 },
    bodyBbox: { x: 20, y: 20, w: 120, h: 120 },
    area: 12000,
    bodyMassPx: 4000,
  }));
  return buildSheetEvalPrompt({
    assetId: "unit:test_flyer:sprite",
    cells,
    measurements,
    sheetPath: "/tmp/test-sheet.png",
    sheetDims: { w: 1152, h: 960, cellW: 192, cellH: 192 },
    role: "creature-sprite",
  });
}

describe("sheet-eval airborne policy", () => {
  test("returns a non-empty prompt string", () => {
    const prompt = minimalPrompt();
    assert.equal(typeof prompt, "string");
    assert.ok(prompt.length > 0);
  });

  test("weights WING POSTURE as an airborne signal for winged creatures", () => {
    const prompt = minimalPrompt();
    assert.match(prompt, /WING POSTURE/);
    assert.match(prompt, /active flight beat/i);
  });

  test("treats effect-obscured feet as airborne, not a hidden planted foot", () => {
    const prompt = minimalPrompt();
    assert.match(prompt, /OBSCURED by an effect/);
    assert.match(prompt, /do NOT assume a\s+hidden planted/i);
  });

  test("forbids downgrading a winged strike to a non-existent 'landing' phase", () => {
    const prompt = minimalPrompt();
    assert.match(prompt, /NO dedicated landing phase/);
    assert.match(prompt, /idle \/ locomotion \/ combat \/ death/);
    // The old escape-hatch wording must be gone.
    assert.doesNotMatch(prompt, /recover-into-landing/);
  });

  test("tie-breaker resolves an ambiguous winged frame toward AIRBORNE", () => {
    const prompt = minimalPrompt();
    assert.match(prompt, /winged creature with active wings → AIRBORNE/);
    // A planted foot still wins for the grounded default.
    assert.match(prompt, /foot UNAMBIGUOUSLY planted flat → GROUNDED/);
  });

  test("keeps locomotion grounded (leg-driven movement)", () => {
    const prompt = minimalPrompt();
    assert.match(prompt, /LOCOMOTION \/ movement/);
    assert.match(prompt, /moves on its LEGS/);
  });
});
