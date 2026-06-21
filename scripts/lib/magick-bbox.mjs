// Shared magick wrappers for bbox / dimension / availability checks.
// Centralized so validate-group-bbox.mjs and the future
// animation-eval.mjs (and any other tool that needs to measure
// silhouettes) call into one well-tested helper instead of
// re-implementing the magick invocations.

import { spawnSync } from "node:child_process";

export function magickAvailable() {
  const r = spawnSync("magick", ["-version"], { encoding: "utf8" });
  return r.status === 0;
}

export function identifyDimensions(filePath) {
  const r = spawnSync("magick", ["identify", "-format", "%w %h", filePath], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const parts = r.stdout.trim().split(/\s+/).map(Number);
  if (parts.length !== 2 || !(parts[0] > 0) || !(parts[1] > 0)) return null;
  return { w: parts[0], h: parts[1] };
}

// magick's `%@` format reports the trim bbox (WxH+X+Y) of opaque
// pixels. Returns null on parse failure or zero-area bbox.
// `cropSpec` is an optional magick crop spec (e.g. "200x200+0+0") to
// constrain bbox measurement to one slice of a larger image.
// `alphaThresholdPct` (optional, 0-100) thresholds the alpha channel
// BEFORE trim. Default behaviour (no threshold) trims any non-
// background pixel and picks up anti-aliased halos at very low alpha
// — which inflates the bbox vs. the visible silhouette. Pass a
// threshold (e.g. 50) to measure the SOLID body of the silhouette.
export function trimBbox(filePath, cropSpec, alphaThresholdPct) {
  const args = [filePath];
  if (cropSpec) args.push("-crop", cropSpec, "+repage");
  if (Number.isFinite(alphaThresholdPct) && alphaThresholdPct > 0 && alphaThresholdPct < 100) {
    args.push("-channel", "A", "-threshold", `${alphaThresholdPct}%`, "+channel");
  }
  args.push("-background", "none", "-format", "%@", "info:");
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) return null;
  const m = r.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w <= 0 || h <= 0) return null;
  return { w, h, x: Number(m[3]), y: Number(m[4]) };
}

// Count the opaque pixels in a slice of an image. This is the
// best-available proxy for "character scale" — a wolf at the same
// size in different poses (standing, lying, twisted) has roughly the
// same opaque-pixel count even when its bbox dimensions vary wildly.
// Bbox-W×H conflates pose shape with character size; opaque-area
// separates them.
//
// Uses `magick identify -format "%[fx:mean]"` to get the mean alpha
// over the (possibly cropped + alpha-thresholded) region. Multiplying
// by region width × height gives the pixel count of opaque cells
// (since after thresholding, alpha is binary 0 or 1 ⇒ mean × area =
// count of 1s).
//
// Returns the integer pixel count, or null on magick failure.
export function silhouetteArea(filePath, cropSpec, alphaThresholdPct = 50) {
  const args = [filePath];
  if (cropSpec) args.push("-crop", cropSpec, "+repage");
  if (Number.isFinite(alphaThresholdPct) && alphaThresholdPct > 0 && alphaThresholdPct < 100) {
    args.push("-channel", "A", "-threshold", `${alphaThresholdPct}%`, "+channel");
  }
  // Sum opaque (alpha=1 after threshold) pixels by reading the alpha
  // channel's mean and multiplying by area. `%[fx:mean.a]` ranges 0-1.
  args.push("-format", "%[fx:mean.a]\n%[fx:w*h]", "info:");
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) return null;
  const lines = r.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const meanAlpha = Number.parseFloat(lines[0]);
  const totalPx = Number.parseInt(lines[1], 10);
  if (!Number.isFinite(meanAlpha) || !Number.isFinite(totalPx) || totalPx <= 0) return null;
  return Math.round(meanAlpha * totalPx);
}

// Body MASS: opaque pixel count AFTER eroding thin extensions — i.e. the
// visible "weight" of the torso/core, excluding wings/tails/limbs at
// reach. This is the closest geometric proxy to PERCEIVED creature size
// (what a viewer reads as "how big is it"), and unlike the body bbox it
// captures fill, so a stretched/foreshortened dynamic pose (same bbox,
// less mass) is correctly seen as lighter. Returns the opaque pixel
// count, or null on failure.
export function bodyMass(filePath, cropSpec, options = {}) {
  const alphaThresholdPct = Number.isFinite(options.alphaThresholdPct) ? options.alphaThresholdPct : 50;
  const erosionRadius = Number.isFinite(options.erosionRadius) ? options.erosionRadius : 2;
  const args = [filePath];
  if (cropSpec) args.push("-crop", cropSpec, "+repage");
  args.push("-alpha", "extract");
  if (alphaThresholdPct > 0 && alphaThresholdPct < 100) {
    args.push("-threshold", `${alphaThresholdPct}%`);
  }
  if (erosionRadius > 0) args.push("-morphology", "Erode", `Disk:${erosionRadius}`);
  args.push("-format", "%[fx:mean]\n%[fx:w*h]", "info:");
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) return null;
  const lines = r.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const mean = Number.parseFloat(lines[0]);
  const totalPx = Number.parseInt(lines[1], 10);
  if (!Number.isFinite(mean) || !Number.isFinite(totalPx) || totalPx <= 0) return null;
  return Math.round(mean * totalPx);
}

// Body-core extent of an opaque silhouette: trim bbox AFTER eroding
// the alpha channel. Erosion peels off thin extensions (sword blades,
// extended bowstrings, dagger tips, antennas, ash trails) so the
// remaining bbox approximates the character's BODY rather than the
// full silhouette including weapons/limbs at full reach.
//
// `bodyHeight = bodyExtent.h` is the visually-dominant "is this the
// same character at the same scale" signal — robust across poses with
// different limb/weapon extensions (which inflate the full bbox and
// the silhouette area without changing the perceived character size).
//
// `erosionRadius` controls the disk radius for the morphological
// erode. Default 2 (a 5×5 disk) removes extensions thinner than
// ~4-5 px while preserving torso/legs (the body is usually >= 10 px
// thick in a 96-px hi-Q cell). For very small sprites (cell ≤ 48 px)
// callers should pass a smaller radius (e.g. 1) or this will erode
// the whole silhouette.
//
// Returns { w, h, x, y } in the cropped coordinate frame, or null on
// magick failure or when the erosion ate the entire silhouette (which
// is itself a useful signal: the source pose is too thin/wispy and
// should probably be regenerated).
export function bodyExtent(filePath, cropSpec, options = {}) {
  const alphaThresholdPct = Number.isFinite(options.alphaThresholdPct) ? options.alphaThresholdPct : 50;
  const erosionRadius = Number.isFinite(options.erosionRadius) ? options.erosionRadius : 2;
  const args = [filePath];
  if (cropSpec) args.push("-crop", cropSpec, "+repage");
  if (alphaThresholdPct > 0 && alphaThresholdPct < 100) {
    args.push("-channel", "A", "-threshold", `${alphaThresholdPct}%`, "+channel");
  }
  if (erosionRadius > 0) {
    args.push("-morphology", "Erode", `Disk:${erosionRadius}`);
  }
  args.push("-background", "none", "-format", "%@", "info:");
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) return null;
  const m = r.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w <= 0 || h <= 0) return null;
  return { w, h, x: Number(m[3]), y: Number(m[4]) };
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Convert a cell's raw torso `massDiam` (equivalent-diameter of the
// eroded torso) into the pose-invariant SIZE MEASURE handed to the
// render scaler. The render scale downstream is `bodyTarget / measure`
// with the source's OWN longest axis in the numerator, so equalizing
// rendered size relies on `measure` tracking the raw massDiam (the
// source pixels cancel → every frame renders to the same torso size).
//
// `calibFactor` aligns this cell's per-call strip onto the cross-group
// scale. Each animation phase is a SEPARATE image_gen call, so one
// strip can be drawn at a different absolute scale; left alone, a
// uniformly-larger strip pins at the clamp CEILING and renders ~1.5×
// too big. We multiply onto the calibrated scale so the SINGLE global
// clamp band `[clampLo, clampHi] × medianMassDiam` is meaningful for
// every group, clamp there, then divide the factor back OUT — a
// NON-clamped cell keeps its raw massDiam (factor cancels), so
// calibration is a no-op exactly when nothing needed correcting. The
// factor only persists through a genuine clamp truncation, which is
// precisely when a per-group-relative (not global) correction is
// wanted. `medianMassDiam` is expected in the SAME calibrated space.
//
// Returns the size measure (massDiam units / sheetMassRatio), or 0 when
// any input is non-positive (caller falls back to bbox anchoring).
export function calibratedBodyMeasure(
  massDiam,
  medianMassDiam,
  sheetMassRatio,
  calibFactor = 1,
  clampLo = 0.78,
  clampHi = 1.30,
) {
  if (!(massDiam > 0) || !(medianMassDiam > 0) || !(sheetMassRatio > 0) || !(calibFactor > 0)) {
    return 0;
  }
  const calibrated = massDiam * calibFactor;
  const clamped = Math.min(medianMassDiam * clampHi, Math.max(medianMassDiam * clampLo, calibrated));
  return (clamped / calibFactor) / sheetMassRatio;
}
