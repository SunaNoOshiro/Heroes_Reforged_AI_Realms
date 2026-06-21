// Unit tests for the 2026-06-01 SIZE-OWNERSHIP change in
// scripts/lib/sheet-vision.mjs: peer-relative size is owned by the
// assembler's torso-mass normalization, so computeSheetBaselines does NOT
// emit small/large-body-h or small/large-area outliers by default
// (flagSize off). Cell-overflow — a hard physical constraint — is ALWAYS
// flagged. This is what removes the post-assembly size-rescale oscillation
// at its source. The gated math still exists (flagSize: true) and is
// covered by the sibling tests in assets.test.mjs.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  computeSheetBaselines,
  heuristicSheetActions,
  buildSheetEvalPrompt,
} from "../lib/sheet-vision.mjs";

const CELLS = [
  { index: 0, group: "idle" },
  { index: 1, group: "idle" },
  { index: 2, group: "idle" },
];
// Cell 1 is a clear peer-size outlier (~1.3× the others by perceived
// torso size); cell 2 OVERFLOWS its cell width (124/128 = 97% > 92%).
const MEASUREMENTS = [
  { index: 0, row: 0, col: 0, bbox: { w: 60, h: 60 }, area: 3000, bodyBbox: { w: 50, h: 50 }, bodyMassPx: 2000 },
  { index: 1, row: 0, col: 1, bbox: { w: 96, h: 96 }, area: 8000, bodyBbox: { w: 90, h: 90 }, bodyMassPx: 6000 },
  { index: 2, row: 0, col: 2, bbox: { w: 124, h: 60 }, area: 3000, bodyBbox: { w: 50, h: 50 }, bodyMassPx: 2000 },
];
const SHEET_DIMS = { w: 384, h: 128, cellW: 128, cellH: 128 };

describe("sheet-vision: size ownership (flagSize default off)", () => {
  test("by default a peer-size outlier is NOT flagged, but overflow still is", () => {
    const baseline = computeSheetBaselines({ cells: CELLS, measurements: MEASUREMENTS, sheetDims: SHEET_DIMS });
    const c1 = baseline.cells.find((c) => c.index === 1);
    assert.ok(!c1.outlierReasons.includes("large-body-h"),
      `peer-size must NOT flag by default; got: ${c1.outlierReasons.join(",")}`);
    assert.ok(!c1.outlier, "the big-but-non-overflowing cell must not be an outlier by default");
    const c2 = baseline.cells.find((c) => c.index === 2);
    assert.ok(c2.outlierReasons.includes("overflow-w"),
      `overflow is a hard constraint and must still flag; got: ${c2.outlierReasons.join(",")}`);
  });

  test("the heuristic emits ONLY the overflow shrink — no peer-size rescale (no oscillation source)", () => {
    const result = heuristicSheetActions({ cells: CELLS, measurements: MEASUREMENTS, sheetDims: SHEET_DIMS });
    assert.equal(result.actions.length, 1, `expected only the overflow shrink; got ${JSON.stringify(result.actions)}`);
    assert.equal(result.actions[0].cell, 2);
    assert.ok(result.actions[0].relative_size < 1, "an overflow correction only ever shrinks");
  });

  test("flagSize:true restores peer-size flagging (the math is GATED, not deleted)", () => {
    const baseline = computeSheetBaselines({
      cells: CELLS, measurements: MEASUREMENTS, sheetDims: SHEET_DIMS, options: { flagSize: true },
    });
    assert.ok(baseline.cells.find((c) => c.index === 1).outlierReasons.includes("large-body-h"),
      "flagSize:true must re-enable the peer-size outlier flag");
  });

  test("the eval prompt forbids size/rescale actions and offers only flip/override/regen", () => {
    const prompt = buildSheetEvalPrompt({
      assetId: "unit:test:sprite",
      cells: CELLS,
      measurements: MEASUREMENTS,
      sheetPath: "/tmp/s.png",
      sheetDims: SHEET_DIMS,
      role: "creature-sprite",
    });
    assert.match(prompt, /SIZE is NOT your job/);
    assert.doesNotMatch(prompt, /relative_size/);
    assert.doesNotMatch(prompt, /"type": "rescale"/);
    assert.match(prompt, /"type": "regen"/);
  });
});
