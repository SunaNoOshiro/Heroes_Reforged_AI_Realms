// Unit tests for calibratedBodyMeasure (scripts/lib/magick-bbox.mjs) —
// the per-group scale-calibration + median-clamp math that keeps a
// creature's PERCEIVED torso size constant across every animation frame.
//
// Background (2026-05-30): each animation phase (idle / locomotion /
// combat / death) is a SEPARATE image_gen call, so the AI can draw the
// creature at a different absolute scale per call. auroral_hound's idle
// strip measured ~1.24× the other groups' torso mass. The per-frame
// clamp alone only catches drift that OVERFLOWS its [0.78,1.30] band; a
// uniformly-larger group that pins at the CEILING renders ~1.5× too big
// (the reported "idle wolves bigger than the rest" bug).
//
// The render scale downstream is `bodyTarget / measure` with the
// source's OWN longest axis in the numerator, so the returned measure
// must track the RAW massDiam for a non-clamped cell (the source pixels
// cancel → every frame renders to the same torso size). calibFactor is
// multiplied on for the clamp comparison and divided back out, so it is
// a NO-OP when nothing clamps and only persists through a genuine
// truncation. These tests lock that invariant in.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { calibratedBodyMeasure } from "../lib/magick-bbox.mjs";

// Rendered torso size is proportional to massDiam_raw / measure (the
// render scale is bodyTarget/measure applied to the source pixels, and
// bodyTarget is constant across a creature's frames). This helper is the
// quantity that must be EQUAL across frames for a consistent animation.
const renderedRel = (massDiamRaw, measure) => massDiamRaw / measure;

describe("calibratedBodyMeasure", () => {
  test("is a no-op when the calibrated torso stays inside the clamp band", () => {
    // A cell 10% above the sheet median is well inside [0.78,1.30], so no
    // clamp fires. The measure must then be independent of calibFactor —
    // calibration never perturbs a sheet that did not need correcting.
    const noFactor = calibratedBodyMeasure(1.1, 1, 1, 1.0);
    const downFactor = calibratedBodyMeasure(1.1, 1, 1, 0.9);
    const upFactor = calibratedBodyMeasure(1.1, 1, 1, 1.15);
    assert.equal(noFactor, 1.1); // == massDiam / sheetMassRatio
    assert.ok(Math.abs(downFactor - noFactor) < 1e-9);
    assert.ok(Math.abs(upFactor - noFactor) < 1e-9);
  });

  test("divides sheetMassRatio out of the measure", () => {
    // massDiam 1.0, in-band, sheetMassRatio 2 → 1.0 / 2 = 0.5.
    assert.ok(Math.abs(calibratedBodyMeasure(1.0, 1, 2, 0.9) - 0.5) < 1e-9);
  });

  test("calibration renders a drifted group at the SAME size as a reference cell", () => {
    // Reference cell: at the sheet median, no drift.
    const refMeasure = calibratedBodyMeasure(1.0, 1, 1, 1.0);
    const refRendered = renderedRel(1.0, refMeasure);

    // Drifted group: this phase's strip is 2× the cross-group scale, but
    // calibration (factor 0.5) realigns it to the median. The raw torso
    // is still 2.0, so the realigned cell lands in-band and the factor
    // divides back out → renders at exactly the reference size.
    const onMeasure = calibratedBodyMeasure(2.0, 1, 1, 0.5);
    const onRendered = renderedRel(2.0, onMeasure);
    assert.ok(
      Math.abs(onRendered - refRendered) < 1e-9,
      `calib-ON drift should render at reference size (${onRendered} vs ${refRendered})`,
    );
  });

  test("WITHOUT calibration the same drift pins at the ceiling and renders ~1.5x too big", () => {
    // factor 1.0 = calibration off. The raw 2.0 torso overflows the 1.30
    // ceiling, clamps to 1.30, and the render comes out 2.0/1.30 = 1.538×
    // the reference — the exact "idle bigger than the rest" bug.
    const offMeasure = calibratedBodyMeasure(2.0, 1, 1, 1.0);
    const offRendered = renderedRel(2.0, offMeasure);
    assert.ok(Math.abs(offMeasure - 1.3) < 1e-9, `expected ceiling clamp 1.30, got ${offMeasure}`);
    assert.ok(
      Math.abs(offRendered - 1.5384615) < 1e-6,
      `calib-OFF drift should render ~1.538× too big, got ${offRendered}`,
    );
    // And calibration must SHRINK that giant back down.
    const onRendered = renderedRel(2.0, calibratedBodyMeasure(2.0, 1, 1, 0.5));
    assert.ok(onRendered < offRendered, "calibration must render the drifted group smaller than calib-off");
  });

  test("still clamps a GENUINE within-group outlier (safety rail preserved)", () => {
    // No per-group drift (factor 1.0) but this single cell is truly 2× the
    // sheet median (a puffed/blown-up pose). The clamp must still fire so
    // one frame can't balloon — calibration does not disable the rail.
    const measure = calibratedBodyMeasure(2.0, 1, 1, 1.0);
    assert.ok(Math.abs(measure - 1.3) < 1e-9, `genuine outlier must clamp to 1.30, got ${measure}`);
    // Symmetrically, a collapsed low-mass pose floors at 0.78.
    const low = calibratedBodyMeasure(0.5, 1, 1, 1.0);
    assert.ok(Math.abs(low - 0.78) < 1e-9, `collapsed pose must floor at 0.78, got ${low}`);
  });

  test("returns 0 on degenerate inputs (caller falls back to bbox anchor)", () => {
    assert.equal(calibratedBodyMeasure(0, 1, 1, 1), 0);
    assert.equal(calibratedBodyMeasure(-1, 1, 1, 1), 0);
    assert.equal(calibratedBodyMeasure(1, 0, 1, 1), 0);
    assert.equal(calibratedBodyMeasure(1, 1, 0, 1), 0);
    assert.equal(calibratedBodyMeasure(1, 1, 1, 0), 0);
  });
});
