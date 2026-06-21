#!/usr/bin/env node
// Post-chroma-key declean for sprite-group strips.
//
// Symptom this fixes: after `remove_chroma_key.py --soft-matte`, the
// seeded-template's chroma-tinted cell frame outlines (drawn in
// `seed-sprite-template.mjs:buildBaseTemplateMagickArgs`) sometimes
// leave a faint partial-alpha halo at the frame-line positions, OR
// the AI re-renders those guide rectangles in a neutral gray that
// the chroma-key step cannot remove. Either way, the assembled
// animation ends up with visible gray rectangles around each cell.
//
// Approach: deterministically scrub the narrow bands at the v4/v5
// frame-line positions. Two pixel classes get killed inside each band:
//
//   1. Low-alpha halo pixels (`< --alpha-floor` percent opaque). These
//      are soft-matte chroma-key residue at the frame edges.
//   2. Low-saturation opaque pixels (`< --saturation-floor` percent
//      saturated). These are gray frame guides the AI re-painted in
//      neutral colors.
//
// Character pixels survive because:
//   - Saturated character pixels (colorful fur, armor, weapons) sit
//     well above the saturation floor.
//   - Solid character pixels at the frame edge (rare but possible)
//     sit well above the alpha floor.
//   - Neutral character pixels OUTSIDE the band are not touched at all
//     — bands are narrow (8 px wide by default, matching the 4-px
//     stroke plus a 2-px bleed on each side).
//
// Limitation: a charcoal or ash-white character pixel that lands
// EXACTLY on a frame-line position and has full alpha will be killed.
// This is an accepted side-effect — the alternative is leaving the
// gray frame intact, which is worse.
//
// The script is idempotent: re-running on a decleaned strip is a
// no-op (no low-alpha or low-saturation pixels remain in the bands).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { magickAvailable, identifyDimensions } from "./lib/magick-bbox.mjs";
import {
  LAYOUT,
  CELL_FRAME_THICKNESS,
  POSE_TARGET_FILL,
} from "./seed-sprite-template.mjs";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(moduleDir, "..");

function usage(code = 2) {
  const text = [
    "Usage: declean-frame-leak --in=<png> [--out=<png>|--in-place] --cells=<N>",
    "                         [--frame-thickness=<px>] [--pose-fill=<fraction>]",
    "                         [--alpha-floor=<pct>] [--saturation-floor=<pct>]",
    "                         [--bleed=<px>] [--debug-mask=<png>]",
    "",
    "Removes leftover frame-guide pixels (gray rectangles, soft-matte halo)",
    "from a chroma-keyed sprite-group strip. Runs as a post-process after",
    "`remove_chroma_key.py` and BEFORE `assets:validate-group-bbox`.",
    "",
    "Reads LAYOUT constants from scripts/seed-sprite-template.mjs and scales",
    "them to the actual strip width. Default v4/v5 layout: 362-wide cells,",
    "innerX=45, innerY=45, innerW=272, innerH=272, frame-thickness=4 px,",
    "pose-fill=0.85. If the strip is 2x scaled (e.g. 2172x724 for 3 cells)",
    "all positions and thicknesses scale proportionally.",
    "",
    "Options:",
    "  --in=<png>                  Input PNG (chroma-keyed sprite-group strip).",
    "  --out=<png>                 Output PNG. Mutually exclusive with --in-place.",
    "  --in-place                  Overwrite --in.",
    "  --cells=<N>                 Cells per strip (REQUIRED). v2 flow uses 3.",
    "  --frame-thickness=<px>      Frame stroke thickness in BASE layout pixels.",
    `                              Default ${CELL_FRAME_THICKNESS} (from seed-sprite-template.mjs).`,
    "  --pose-fill=<fraction>      Inner pose-target frame inset (0..1).",
    `                              Default ${POSE_TARGET_FILL}.`,
    "  --alpha-floor=<pct>         Kill in-band opaque-ish pixels with alpha",
    "                              < this percent. Default 80.",
    "  --saturation-floor=<pct>    Kill in-band opaque pixels with HSL",
    "                              saturation < this percent. Default 10.",
    "  --bleed=<px>                Extra px added to band thickness on each",
    "                              side (in BASE layout units). Default 2.",
    "  --debug-mask=<png>          Optional: also write the band mask to this",
    "                              path for visual debugging.",
    "  --json                      Emit a machine-readable summary on stdout.",
  ].join("\n");
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  if (flags.help) usage(0);
  return flags;
}

function requirePositiveInt(name, value) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) {
    process.stderr.write(`--${name} must be a positive integer (got ${value})\n`);
    process.exit(2);
  }
  return n;
}

function requireFraction(name, value, lo = 0, hi = 1) {
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    process.stderr.write(`--${name} must be a number in [${lo}, ${hi}] (got ${value})\n`);
    process.exit(2);
  }
  return n;
}

// Compute the 8 frame band rectangles per cell (4 outer + 4 inner).
// Each band is a thin rectangle aligned to a frame-line side:
//   outer top, outer bottom, outer left, outer right
//   inner top, inner bottom, inner left, inner right
// `bandPx` is the half-thickness (the band spans the frame line ± bandPx).
// Returns an array of {x, y, w, h} in strip coordinates.
export function computeFrameBands(opts) {
  const {
    cells,
    cellW,
    innerX,
    innerY,
    innerW,
    innerH,
    poseFill,
    bandPx,
  } = opts;
  const innerPoseW = Math.max(1, Math.floor(innerW * poseFill));
  const innerPoseH = Math.max(1, Math.floor(innerH * poseFill));
  const innerPoseInsetX = Math.floor((innerW - innerPoseW) / 2);
  const innerPoseInsetY = Math.floor((innerH - innerPoseH) / 2);

  const bands = [];
  for (let cell = 0; cell < cells; cell += 1) {
    const outerL = cell * cellW + innerX;
    const outerT = innerY;
    const outerR = outerL + innerW;
    const outerB = outerT + innerH;

    // OUTER frame bands — 4 sides, each `2*bandPx` thick.
    bands.push({ x: outerL - bandPx, y: outerT - bandPx, w: innerW + 2 * bandPx, h: 2 * bandPx });
    bands.push({ x: outerL - bandPx, y: outerB - bandPx, w: innerW + 2 * bandPx, h: 2 * bandPx });
    bands.push({ x: outerL - bandPx, y: outerT - bandPx, w: 2 * bandPx, h: innerH + 2 * bandPx });
    bands.push({ x: outerR - bandPx, y: outerT - bandPx, w: 2 * bandPx, h: innerH + 2 * bandPx });

    const innerL = outerL + innerPoseInsetX;
    const innerT = outerT + innerPoseInsetY;
    const innerR = innerL + innerPoseW;
    const innerB = innerT + innerPoseH;

    // INNER pose-target bands — 4 sides.
    bands.push({ x: innerL - bandPx, y: innerT - bandPx, w: innerPoseW + 2 * bandPx, h: 2 * bandPx });
    bands.push({ x: innerL - bandPx, y: innerB - bandPx, w: innerPoseW + 2 * bandPx, h: 2 * bandPx });
    bands.push({ x: innerL - bandPx, y: innerT - bandPx, w: 2 * bandPx, h: innerPoseH + 2 * bandPx });
    bands.push({ x: innerR - bandPx, y: innerT - bandPx, w: 2 * bandPx, h: innerPoseH + 2 * bandPx });
  }
  return bands;
}

let _tmpDir = null;
function tmpFile(prefix) {
  if (!_tmpDir) _tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "declean-frame-leak-"));
  return path.join(_tmpDir, `${prefix}.png`);
}
function cleanupTmpDir() {
  if (_tmpDir && fs.existsSync(_tmpDir)) {
    try { fs.rmSync(_tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

function magick(args, label) {
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) {
    process.stderr.write(`magick ${label} failed (exit ${r.status})\n`);
    process.stderr.write(`args: ${args.join(" ")}\n`);
    process.stderr.write(r.stderr || r.stdout || "");
    process.exit(1);
  }
  return r;
}

// Build the band mask PNG: white inside the band rectangles, black
// outside. Magick draws one filled rectangle per band; rectangles
// outside the strip are clipped automatically.
function buildBandMask(bands, dims, outPath) {
  const args = [
    "-size",
    `${dims.w}x${dims.h}`,
    "xc:black",
    "-fill",
    "white",
  ];
  for (const b of bands) {
    const x1 = b.x;
    const y1 = b.y;
    const x2 = b.x + b.w;
    const y2 = b.y + b.h;
    args.push("-draw", `rectangle ${x1},${y1} ${x2 - 1},${y2 - 1}`);
  }
  args.push(outPath);
  magick(args, "buildBandMask");
}

// Build a "low-alpha mask": white where original alpha is below
// `--alpha-floor`, black elsewhere. Pixels with alpha = 0 (fully
// transparent) ARE included in white (alpha is "<" floor), but they
// don't matter — the final alpha-multiply will yield 0 either way.
// Run on the input via a chained magick pipeline so we never write
// the intermediate to disk.
function buildLowAlphaMask(inPath, dims, alphaFloorPct, outPath) {
  magick([
    inPath,
    "-alpha",
    "extract",
    "-threshold",
    `${alphaFloorPct}%`,
    "-negate",
    outPath,
  ], "buildLowAlphaMask");
}

// Build a "low-saturation mask": white where the pixel's HSL
// saturation is below `--saturation-floor`, black elsewhere.
function buildLowSatMask(inPath, dims, satFloorPct, outPath) {
  magick([
    inPath,
    "-colorspace",
    "HSL",
    "-channel",
    "G",
    "-separate",
    "+channel",
    "-threshold",
    `${satFloorPct}%`,
    "-negate",
    outPath,
  ], "buildLowSatMask");
}

// Combine two mask PNGs with logical OR (max). Result is white where
// EITHER mask is white.
function combineMasksOr(maskA, maskB, outPath) {
  magick([maskA, maskB, "-compose", "Lighten", "-composite", outPath], "combineMasksOr");
}

// Combine two mask PNGs with logical AND (multiply). Result is white
// only where BOTH masks are white.
function combineMasksAnd(maskA, maskB, outPath) {
  magick([maskA, maskB, "-compose", "Multiply", "-composite", outPath], "combineMasksAnd");
}

// Apply the kill mask to the input alpha: new_alpha = orig_alpha ×
// NOT(kill_mask). Pixels where kill_mask is white get alpha=0.
function applyKillMask(inPath, killMaskPath, outPath) {
  const keepMask = tmpFile("keep-mask");
  // Build the keep-mask = orig_alpha × (255 - kill_mask) and copy it
  // back as the new alpha channel of the input.
  magick([
    inPath,
    "(",
    "-clone",
    "0",
    "-alpha",
    "extract",
    ")",
    "(",
    killMaskPath,
    "-negate",
    ")",
    "-delete",
    "0",
    "-compose",
    "Multiply",
    "-composite",
    keepMask,
  ], "applyKillMask:buildKeepMask");
  magick([
    inPath,
    keepMask,
    "-alpha",
    "off",
    "-compose",
    "CopyOpacity",
    "-composite",
    "PNG32:" + outPath,
  ], "applyKillMask:copyOpacity");
}

function main(argv) {
  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }
  const flags = parseArgs(argv);
  if (!flags.in) {
    process.stderr.write("--in=<png> is required\n");
    usage(2);
  }
  if (!flags.cells) {
    process.stderr.write("--cells=<N> is required\n");
    usage(2);
  }
  if (flags.out && flags["in-place"]) {
    process.stderr.write("--out and --in-place are mutually exclusive\n");
    usage(2);
  }
  if (!flags.out && !flags["in-place"]) {
    process.stderr.write("Specify --out=<png> or --in-place\n");
    usage(2);
  }

  const inPath = path.resolve(repoRoot, flags.in);
  const outPath = flags["in-place"]
    ? inPath
    : path.resolve(repoRoot, flags.out);
  const cells = requirePositiveInt("cells", flags.cells);
  const frameThicknessBase = flags["frame-thickness"]
    ? requirePositiveInt("frame-thickness", flags["frame-thickness"])
    : CELL_FRAME_THICKNESS;
  const poseFill = flags["pose-fill"]
    ? requireFraction("pose-fill", flags["pose-fill"], 0.1, 1)
    : POSE_TARGET_FILL;
  const alphaFloorPct = flags["alpha-floor"]
    ? requireFraction("alpha-floor", flags["alpha-floor"], 0, 100)
    : 80;
  const satFloorPct = flags["saturation-floor"]
    ? requireFraction("saturation-floor", flags["saturation-floor"], 0, 100)
    : 10;
  // Bleed adds margin on EACH side of the frame centerline so the
  // band captures the AI's actual frame position, not just the v4/v5
  // spec position. The AI does not preserve pixel positions exactly
  // when up-rendering from the seeded template — observed drift is
  // up to ±40 px in HiQ (2× scale) outputs (auroral_hound combat
  // 2026-05-27: dashed frame top at y=70 instead of spec y=90; inner
  // frame right edge at x=635 instead of spec x=594).
  // bleed=22 → bandPx = (2 + 22) * scale → 24 px (base) / 48 px (HiQ).
  // Character pixels at the cell perimeter still survive because the
  // character is typically centered in the inner pose-target box
  // (~85% of inner area), and the band sits OUTSIDE that box. Lower
  // this if you observe character pixels being chewed.
  const bleedBase = flags.bleed
    ? requirePositiveInt("bleed", flags.bleed)
    : 22;

  if (!fs.existsSync(inPath)) {
    process.stderr.write(`--in not found: ${inPath}\n`);
    process.exit(2);
  }

  const dims = identifyDimensions(inPath);
  if (!dims) {
    process.stderr.write(`magick identify failed on ${inPath}\n`);
    process.exit(1);
  }
  const cellW = Math.floor(dims.w / cells);
  if (cellW <= 0) {
    process.stderr.write(`strip width ${dims.w} too small for ${cells} cells\n`);
    process.exit(2);
  }
  // Scale all base-layout pixel quantities to the actual strip. The
  // base layout uses 362-wide cells; high-Q renders (e.g. 2172x724
  // for 3 cells = 724-wide cells) double everything.
  const scale = cellW / LAYOUT.cellW;
  const innerX = Math.round(LAYOUT.innerX * scale);
  const innerY = Math.round(LAYOUT.innerY * scale);
  const innerW = Math.round(LAYOUT.innerW * scale);
  const innerH = Math.round(LAYOUT.innerH * scale);
  // Half-thickness of the band centered on the frame line. The frame
  // line itself is ~`frameThicknessBase * scale` wide; we add
  // `bleed * scale` on each side to catch anti-aliased halo pixels.
  const bandPx = Math.max(
    1,
    Math.round((frameThicknessBase / 2 + bleedBase) * scale),
  );

  const bands = computeFrameBands({
    cells,
    cellW,
    innerX,
    innerY,
    innerW,
    innerH,
    poseFill,
    bandPx,
  });

  const bandMask = tmpFile("band-mask");
  const lowAlphaMask = tmpFile("low-alpha");
  const lowSatMask = tmpFile("low-sat");
  const sourceMask = tmpFile("low-source");
  const killMask = tmpFile("kill");

  buildBandMask(bands, dims, bandMask);
  buildLowAlphaMask(inPath, dims, alphaFloorPct, lowAlphaMask);
  buildLowSatMask(inPath, dims, satFloorPct, lowSatMask);
  // A pixel qualifies as "frame residue" if it has low alpha OR low
  // saturation (the two failure modes — soft-matte halo and re-painted
  // gray frame). OR-combine the two source masks.
  combineMasksOr(lowAlphaMask, lowSatMask, sourceMask);
  // Then AND with the band mask: only pixels INSIDE the frame bands
  // get killed.
  combineMasksAnd(sourceMask, bandMask, killMask);
  applyKillMask(inPath, killMask, outPath);

  if (flags["debug-mask"]) {
    const dst = path.resolve(repoRoot, flags["debug-mask"]);
    fs.copyFileSync(killMask, dst);
  }

  cleanupTmpDir();

  if (flags.json) {
    process.stdout.write(JSON.stringify({
      in: path.relative(repoRoot, inPath),
      out: path.relative(repoRoot, outPath),
      dims,
      cells,
      cellW,
      scale,
      bandPx,
      bandsCount: bands.length,
      alphaFloorPct,
      saturationFloorPct: satFloorPct,
    }) + "\n");
  } else {
    process.stdout.write(`declean-frame-leak: ${path.relative(repoRoot, outPath)} ` +
      `(${dims.w}x${dims.h}, ${cells} cells, scale=${scale.toFixed(2)}, ` +
      `${bands.length} bands, alpha-floor=${alphaFloorPct}%, sat-floor=${satFloorPct}%)\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2));
}
