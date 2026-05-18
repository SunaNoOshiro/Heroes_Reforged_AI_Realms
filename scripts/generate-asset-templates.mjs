// generate-asset-templates — regenerate the 3 sample sprite-strip
// templates under `docs/planning/asset-generation-templates/`.
//
// These PNGs are DOCUMENTATION-ONLY visual references showing the
// three nested-region layout the seeder produces. The seeder itself
// (`scripts/seed-sprite-template.mjs`) builds templates dynamically
// from the SAME constants — these snapshots are not read by any
// runtime code path. Regenerate after editing LAYOUT, TYPE_DEFAULTS,
// or CHROMA_PROFILES to keep the docs in sync.
//
// One sample per chroma (3 total). Each template is 2172×724, divided
// into 6 cells of 362×724 with THREE visibly nested portrait
// rectangles per cell plus WHITE top/bottom bands:
//
//   1. WHITE bands  — top + bottom, 80 px each. Hard boundary.
//   2. OUTER box    — 362×564 rectangle filling the area between the
//                     white bands. Color is per-profile (red/blue/cyan)
//                     — distinct from chroma so the model reads it as
//                     a clear "stop here" recovery-zone wall.
//   3. MIDDLE box   — 282×484 rectangle inset 40 px on every side
//                     from the OUTER box. Lighter-chroma color
//                     (~30 % white + 70 % chroma). Safezone for
//                     weapons / extended limbs / FX.
//   4. INNER box    — 202×404 rectangle inset 40 px on every side
//                     from the MIDDLE box. Filled with the profile's
//                     pure CHROMA color so the chroma-key removal
//                     dissolves it directly. Character body MUST
//                     fit here.
//
// All three rectangles are portrait (taller than wide) and share the
// same aspect ratio. The seeder composites the reference creature on
// top of the chroma-colored inner box and writes the result as
// `seeded-template.png`.
//
// Run: `node scripts/generate-asset-templates.mjs`

import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { repoRoot, repoRelative } from "./lib/repo-utils.mjs";

const OUT_DIR = path.join(
  repoRoot,
  "docs/planning/asset-generation-templates",
);

// Must stay in sync with LAYOUT in scripts/seed-sprite-template.mjs.
// THREE nested SQUARES + WHITE frame on all 4 sides per cell.
const LAYOUT = {
  cellW: 362,
  stripW: 2172,
  stripH: 724,
  cells: 6,
  whiteBandH: 201,
  whiteSideW: 20,
  outerX: 20,
  outerY: 201,
  outerW: 322,
  outerH: 322,
  middleX: 50,
  middleY: 231,
  middleW: 262,
  middleH: 262,
  innerW: 202,
  innerH: 202,
  innerX: 80,
  innerY: 261,
};

// Must stay in sync with TYPE_DEFAULTS in scripts/seed-sprite-template.mjs.
const TYPE_DEFAULTS = {
  humanoid: { fit: [202, 202], gravity: "center" },
  quadruped: { fit: [202, 202], gravity: "center" },
  colossal: { fit: [202, 202], gravity: "center" },
};

// Must stay in sync with CHROMA_PROFILES in scripts/seed-sprite-template.mjs.
// Each profile uses 4 colors:
//   chroma   — INNER box fill; chroma-key target
//   middle   — MIDDLE box fill (lighter chroma; safezone)
//   outer    — OUTER box fill (per-profile distinct color; recovery zone)
//   boundary — cell dividers
const CHROMA_PROFILES = {
  green: {
    chroma: "#00ff00",
    boundary: "#ff00ff",
    middle: "#4dff4d",
    outer: "#ff0000",
  },
  magenta: {
    chroma: "#ff00ff",
    boundary: "#ffff00",  // yellow (not green) — see seed-sprite-template.mjs
    middle: "#ff4dff",
    outer: "#0000ff",
  },
  blue: {
    chroma: "#0000ff",
    boundary: "#ffff00",
    middle: "#4d4dff",
    outer: "#00ffff",
  },
};

const WHITE = "#ffffff";

function computeInner(innerW, innerH, gravity) {
  const x = LAYOUT.middleX + Math.floor((LAYOUT.middleW - innerW) / 2);
  let y;
  if (gravity === "south") y = LAYOUT.middleY + LAYOUT.middleH - innerH;
  else if (gravity === "north") y = LAYOUT.middleY;
  else y = LAYOUT.middleY + Math.floor((LAYOUT.middleH - innerH) / 2);
  return { x, y, w: innerW, h: innerH };
}

function assertMagickAvailable() {
  const probe = spawnSync("magick", ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    throw new Error(
      "ImageMagick v7 (`magick`) is required but not on PATH. " +
        "Install via `brew install imagemagick` (macOS).",
    );
  }
}

function buildMagickArgs(type, chromaName, outPath) {
  const profile = CHROMA_PROFILES[chromaName];
  const [innerW, innerH] = TYPE_DEFAULTS[type].fit;
  const gravity = TYPE_DEFAULTS[type].gravity;
  const inner = computeInner(innerW, innerH, gravity);

  // Start with a WHITE strip. WHITE top/bottom bands are everything
  // not overdrawn by the OUTER box.
  const args = ["-size", `${LAYOUT.stripW}x${LAYOUT.stripH}`, `xc:${WHITE}`];

  // 1. OUTER box per cell — the recovery zone (per-profile color).
  args.push("-stroke", "none", "-fill", profile.outer);
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + LAYOUT.outerX;
    const y0 = LAYOUT.outerY;
    const x1 = x0 + LAYOUT.outerW;
    const y1 = y0 + LAYOUT.outerH;
    args.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }

  // 2. MIDDLE box per cell — the safezone (lighter chroma).
  args.push("-fill", profile.middle);
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + LAYOUT.middleX;
    const y0 = LAYOUT.middleY;
    const x1 = x0 + LAYOUT.middleW;
    const y1 = y0 + LAYOUT.middleH;
    args.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }

  // 3. INNER box per cell — character footprint, filled with pure chroma.
  args.push("-fill", profile.chroma);
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + inner.x;
    const y0 = inner.y;
    const x1 = x0 + inner.w;
    const y1 = y0 + inner.h;
    args.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }

  // 4. Cell-boundary dividers (5 lines, BOUNDARY color, 3 px stroke).
  // Drawn last so they sit on top of every other fill.
  args.push("-strokewidth", "3", "-stroke", profile.boundary, "-fill", "none");
  for (let i = 1; i < LAYOUT.cells; i += 1) {
    const x = i * LAYOUT.cellW;
    args.push("-draw", `line ${x},0 ${x},${LAYOUT.stripH}`);
  }

  args.push(outPath);
  return args;
}

// Filename uses CHROMA only (per-chroma documentation). The TYPE
// argument selects which anchor pattern the sample PNG demonstrates;
// all three (green-quadruped, magenta-humanoid, blue-colossal) appear
// across the SAMPLE_TEMPLATES set so the documentation shows all
// three anchor shapes.
function generateOne(type, chromaName) {
  const outName = `creature-strip-template-${chromaName}.png`;
  const outPath = path.join(OUT_DIR, outName);
  const args = buildMagickArgs(type, chromaName, outPath);
  const result = spawnSync("magick", args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `magick failed for ${outName}: ${result.stderr || result.stdout}`,
    );
  }
  process.stdout.write(`wrote ${repoRelative(outPath)}\n`);
}

// One sample template per chroma (3 total). All three are visually
// identical except for color — same WHITE frame, same nested OUTER /
// MIDDLE / INNER squares — so units sharing a chroma can be grouped /
// extracted by template color. Type is arbitrary at the PNG level
// (it only affects runtime reference paste, not the empty template).
const SAMPLE_TEMPLATES = [
  { type: "humanoid", chroma: "green" },
  { type: "humanoid", chroma: "magenta" },
  { type: "humanoid", chroma: "blue" },
];

function main() {
  assertMagickAvailable();
  for (const { type, chroma } of SAMPLE_TEMPLATES) {
    generateOne(type, chroma);
  }
  process.stdout.write(`done. ${SAMPLE_TEMPLATES.length} sample templates written.\n`);
}

main();
