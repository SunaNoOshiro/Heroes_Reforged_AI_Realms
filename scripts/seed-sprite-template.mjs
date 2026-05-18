import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { repoRoot, pathExists, repoRelative } from "./lib/repo-utils.mjs";

// Each cell shows THREE visibly nested colored rectangles + WHITE
// top/bottom bands. From outside-in:
//
//   1. WHITE (top + bottom bands)  — hard boundary; any character pixel
//                                    here is a LOUD fail. NOT flattened.
//   2. OUTER box (per-profile)     — "recovery zone". Character should
//                                    NOT be here; if it bleeds in, the
//                                    pick-poses bleed detector logs the
//                                    overflow but still crops to INNER.
//                                    Color is profile-specific and
//                                    distinct from chroma so the model
//                                    reads it as a "stop" boundary.
//   3. MIDDLE box (lighter chroma) — "safezone". Weapons, cloak,
//                                    extended limbs, FX, etc. ARE
//                                    allowed here. Chroma-key removes
//                                    anything in this band cleanly
//                                    after the 30 % fuzz flatten.
//   4. INNER box (chroma)          — character body MUST fit here.
//                                    Drawn in pure chroma so chroma-key
//                                    removes the box behind the
//                                    composited creature directly — no
//                                    inner-box flatten pass needed.
//
// OUTER color is per-profile, picked so it does NOT overlap each
// profile's expected creature palette (so a 30 % fuzz flatten on
// pixels NEAR OUTER color doesn't chew character pixels that bled
// into the recovery zone):
//   - green profile  (warm: orange/red/brown/charcoal/gold/ash)
//                    → OUTER = red #ff0000. Warm palettes do contain
//                      red shades (e.g. pyre-red #B82800), but those
//                      are >80 RGB units from pure red — outside the
//                      30 % fuzz radius of ~76 units. Bleed clipping
//                      is intentional anyway (recovery zone).
//   - magenta profile (green/forest/verdant)
//                    → OUTER = blue #0000ff. Forest palettes have ~0
//                      pure blue, so safe.
//   - blue profile   (magenta/pink + ice fallback)
//                    → OUTER = cyan #00ffff. Magenta-pink palettes
//                      have ~0 cyan. Ice palettes have cyan, but the
//                      OUTER zone is meant to be EMPTY of character
//                      pixels — anything that bleeds in there is
//                      lost on purpose.
//
// All three zones are PORTRAIT rectangles (taller than wide), nested
// with 40 px padding on every side. Sizes:
//   OUTER  362 × 564 at (0,  80)   full content area
//   MIDDLE 282 × 484 at (40, 120)
//   INNER  202 × 404 at (80, 160)
//
// Post-process needs THREE flatten passes before chroma-key removal:
// BOUNDARY → chroma, MIDDLE → chroma, OUTER → chroma; then chroma-key
// removes chroma (the INNER box is already chroma — no flatten pass
// needed for it). WHITE bands stay in place as a non-keyable boundary
// marker for violation detection.
//
// MIDDLE shade is ≈ 30 % white + 70 % chroma per planning doc.
const CHROMA_PROFILES = {
  green: {
    chroma: "#00ff00",
    boundary: "#ff00ff",
    middle: "#4dff4d",
    outer: "#ff0000",
  },
  magenta: {
    chroma: "#ff00ff",
    // BOUNDARY=yellow (NOT green): at 50 % fuzz, a green boundary
    // would catch forest creatures' bright leaf-greens (~109 RGB
    // distance from #00ff00, inside the 127.5 fuzz radius) and chew
    // them on flatten → chroma-key. Yellow is ~252 RGB from forest
    // greens — comfortably outside the radius.
    boundary: "#ffff00",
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

const MIN_SAFEZONE_ALPHA_FRACTION = 0.08;

// Layout of one cell (362×724 wide × tall). THREE colored SQUARE
// zones (height = width) nested with consistent 30 px padding +
// WHITE frame on ALL four sides. Each zone is a true square standalone
// "box" with visible WHITE / outer-color space around it on every side.
//
//   - WHITE FRAME      top 201, bottom 201, sides 20 (per cell)
//                      hard boundary; any non-white pixel here is a
//                      LOUD fail
//   - OUTER square     x ∈ [20, 342),
//                      y ∈ [201, 523)     322×322  recovery zone
//                                                  (per-profile color)
//   - MIDDLE square    x ∈ [50, 312),
//                      y ∈ [231, 493)     262×262  safezone
//                                                  (lighter chroma)
//   - INNER square     x ∈ [80, 282),
//                      y ∈ [261, 463)     202×202  character footprint
//                                                  (pure chroma)
//
// All three zones are centered both horizontally and vertically inside
// the cell, padding is uniform 30 px on every side between consecutive
// zones. The vertical WHITE bands are large (~201 px) because the cell
// is taller than the OUTER square is wide.
//
// Templates are uniform across all unit types (humanoid, quadruped,
// colossal); only the per-profile colors differ.
const LAYOUT = {
  cellW: 362,
  stripW: 2172,
  stripH: 724,
  cells: 6,
  whiteBandH: 201,
  whiteSideW: 20,
  // OUTER square: inset 20 px horiz, 201 px vert from cell edges.
  outerX: 20,
  outerY: 201,
  outerW: 322,
  outerH: 322,
  // MIDDLE square: inset 30 px on every side from OUTER.
  middleX: 50,
  middleY: 231,
  middleW: 262,
  middleH: 262,
  // INNER square (character footprint): inset 30 px on every side from MIDDLE.
  innerW: 202,
  innerH: 202,
  innerX: 80,
  innerY: 261,
};

// Uniform inner-box fit AND uniform gravity: every body type uses the
// same 202×202 square. Reference is centered inside it (both
// horizontally and vertically).
const TYPE_DEFAULTS = {
  humanoid: { fit: "202x202", gravity: "center" },
  quadruped: { fit: "202x202", gravity: "center" },
  colossal: { fit: "202x202", gravity: "center" },
};

function usage(code = 2) {
  const text = [
    "Usage: seed-sprite-template --reference=<png> [--type=humanoid|quadruped|colossal] [--chroma=green|magenta|blue] [--out-dir=<dir>]",
    "",
    "Builds a seeded 2172x724 sprite-strip template ENTIRELY from constants",
    "(LAYOUT + CHROMA_PROFILES + TYPE_DEFAULTS). The output shows THREE nested",
    "SQUARES (height = width) per cell plus a WHITE frame on all four sides:",
    "  - WHITE frame (top, bottom, sides)  hard boundary",
    "  - OUTER square (per-profile color)  recovery zone (soft fail)",
    "  - MIDDLE square (lighter chroma)    safezone (weapons/extras OK)",
    "  - INNER square (chroma)             character footprint (must fit here)",
    "All three zones are squares (322 / 262 / 202 px on a side), nested with",
    "30 px padding on every side. The scaled reference creature is composited",
    "on top of the chroma-colored inner square.",
    "",
    "No source PNG is read by default — pre-built creature-strip-template-*.png",
    "files have been removed in favor of dynamic generation. The --template",
    "override is kept for hand-authored fixtures (tests, debugging).",
    "",
    "Options:",
    "  --reference=<png>         Existing generated creature reference image.",
    "  --type=<type>             Body fit type. Default: humanoid.",
    "  --chroma=<name>           Template chroma profile. Default: green.",
    "  --out-dir=<dir>           Output scratch dir. Default: .tmp/seeded-sprite-templates/<reference>-<timestamp>.",
    "  --template=<png>          Optional custom base template (skips dynamic build).",
    "  --fit=<WxH>               Inner-square size (WxH). Must fit inside the 262x262",
    "                            MIDDLE square. Default: 202x202 square.",
    "  --gravity=<gravity>       ImageMagick gravity for the reference paste INSIDE the",
    "                            inner box. Default: center (both H and V centered).",
    "                            Override to south for ground-anchored variants if needed.",
    "  --reference-key=auto|none|#rrggbb",
    "                            Background removal for the reference. Default: auto.",
    "                            auto removes the border-sampled color only when the reference has no alpha.",
    "  --json                    Print machine-readable output paths.",
  ].join("\n");
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (key === "json" || key === "help") {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
      continue;
    }
    flags[key] = next;
    i += 1;
  }
  if (flags.help) usage(0);
  if (!flags.reference && positional[0]) flags.reference = positional[0];
  return flags;
}

function requireMatch(name, value, pattern) {
  if (!pattern.test(value)) {
    process.stderr.write(`Invalid ${name}: ${value}\n`);
    process.exit(2);
  }
}

function resolveInputPath(value) {
  if (!value || typeof value !== "string") return null;
  return path.isAbsolute(value) ? value : path.join(repoRoot, value);
}

function safeName(value) {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "reference";
}

function run(command, args, label) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) {
    const rendered = [command, ...args].join(" ");
    const status = result.status === null ? `signal ${result.signal}` : `exit ${result.status}`;
    throw new Error(`${label} failed (${status}) — ${rendered}\n${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function magick(args, label) {
  return run("magick", args, label);
}

function assertMagickAvailable() {
  const probe = spawnSync("magick", ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    throw new Error(
      "ImageMagick v7 (`magick`) is required but not on PATH. Install with `brew install imagemagick` (macOS) or your distro's package manager.",
    );
  }
  const versionLine = (probe.stdout.split("\n")[0] ?? "").trim();
  if (!/ImageMagick\s+7\./i.test(versionLine)) {
    throw new Error(
      `ImageMagick v7 required; found "${versionLine}". The v6 \`convert\` binary is not supported.`,
    );
  }
}

function pythonCommand() {
  return process.env.PYTHON ?? "python";
}

function chromaHelperPath() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "skills/.system/imagegen/scripts/remove_chroma_key.py");
}

async function imageHasAlpha(filePath) {
  const channels = magick(["identify", "-format", "%[channels]", filePath], "identify channels");
  return /alpha|matte|rgba|srgba|cmyka/i.test(channels);
}

async function safeZoneAlphaFraction(safezoneReference) {
  const stats = magick(
    [
      safezoneReference,
      "-alpha", "extract",
      "-format", "%[fx:mean]",
      "info:",
    ],
    "measure reference-safezone alpha density",
  );
  const value = Number.parseFloat(stats);
  if (!Number.isFinite(value)) {
    throw new Error(`could not parse safe-zone alpha density: ${stats}`);
  }
  return value;
}

async function assertReferenceHasContent(safezoneReference) {
  const fraction = await safeZoneAlphaFraction(safezoneReference);
  if (fraction < MIN_SAFEZONE_ALPHA_FRACTION) {
    throw new Error(
      `anchor-box cutout looks empty (${(fraction * 100).toFixed(2)}% opaque) — the reference image had no usable subject after chroma-key removal and trim. Expected ≥ ${(MIN_SAFEZONE_ALPHA_FRACTION * 100).toFixed(0)}% opaque pixels.`,
    );
  }
}

async function prepareReference({ referencePath, outDir, referenceKey }) {
  const alphaPath = path.join(outDir, "reference-alpha.png");
  const hasAlpha = await imageHasAlpha(referencePath);
  if (referenceKey === "none" || hasAlpha) {
    await fs.copyFile(referencePath, alphaPath);
    return alphaPath;
  }

  const helper = chromaHelperPath();
  if (!(await pathExists(helper))) {
    throw new Error(`Chroma-key helper not found: ${helper}`);
  }

  const helperArgs = [
    helper,
    "--input", referencePath,
    "--out", alphaPath,
    "--soft-matte",
    "--transparent-threshold", "12",
    "--opaque-threshold", "220",
    "--despill",
    "--force",
  ];
  if (referenceKey === "auto") {
    helperArgs.push("--auto-key", "border");
  } else {
    helperArgs.push("--key-color", referenceKey);
  }
  run(pythonCommand(), helperArgs, "reference chroma-key removal");
  return alphaPath;
}

function parseFit(fit) {
  const match = /^(\d+)x(\d+)$/.exec(fit);
  if (!match) throw new Error(`Invalid fit: ${fit}`);
  return { w: Number(match[1]), h: Number(match[2]) };
}

// Position the inner box inside the MIDDLE box for a given gravity.
// south  → bottom-anchored inside MIDDLE
// center → vertically + horizontally centered inside MIDDLE
// north  → top-anchored inside MIDDLE
// All gravities horizontally center the inner box inside MIDDLE;
// gravity only affects vertical placement.
function computeInner(innerW, innerH, gravity) {
  const x = LAYOUT.middleX + Math.floor((LAYOUT.middleW - innerW) / 2);
  let y;
  if (gravity === "south") {
    y = LAYOUT.middleY + LAYOUT.middleH - innerH;
  } else if (gravity === "north") {
    y = LAYOUT.middleY;
  } else {
    y = LAYOUT.middleY + Math.floor((LAYOUT.middleH - innerH) / 2);
  }
  return { x, y, w: innerW, h: innerH };
}

// Build the empty layout: WHITE base + OUTER + MIDDLE + BOUNDARY
// dividers per cell. INNER boxes are drawn later (in
// buildSeededTemplate) so the same base is reusable across
// reference-paste calls.
function buildBaseTemplateMagickArgs(profile, outPath) {
  // Start with a fully WHITE strip. The WHITE bands at top/bottom
  // are everything not overdrawn by the OUTER box.
  const args = ["-size", `${LAYOUT.stripW}x${LAYOUT.stripH}`, `xc:${WHITE}`];
  // OUTER box per cell — the recovery zone. Per-profile distinct color.
  args.push("-stroke", "none", "-fill", profile.outer);
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + LAYOUT.outerX;
    const y0 = LAYOUT.outerY;
    const x1 = x0 + LAYOUT.outerW;
    const y1 = y0 + LAYOUT.outerH;
    args.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }
  // MIDDLE box per cell — the safezone (weapons/extras OK).
  args.push("-fill", profile.middle);
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + LAYOUT.middleX;
    const y0 = LAYOUT.middleY;
    const x1 = x0 + LAYOUT.middleW;
    const y1 = y0 + LAYOUT.middleH;
    args.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }
  // Cell-boundary dividers (5 lines, BOUNDARY color, 3 px stroke).
  // Drawn last so they sit on top of every other fill.
  args.push("-strokewidth", "3", "-stroke", profile.boundary, "-fill", "none");
  for (let i = 1; i < LAYOUT.cells; i += 1) {
    const x = i * LAYOUT.cellW;
    args.push("-draw", `line ${x},0 ${x},${LAYOUT.stripH}`);
  }
  args.push(outPath);
  return args;
}

async function buildSeededTemplate(options) {
  const {
    type,
    chromaName,
    templatePath,
    referencePath,
    outDir,
    fit,
    gravity,
    referenceKey,
  } = options;
  const profile = CHROMA_PROFILES[chromaName];

  await fs.mkdir(outDir, { recursive: true });

  const baseTemplate = path.join(outDir, "template-source.png");
  const redrawnTemplate = path.join(outDir, "template-redrawn.png");
  const safezoneReference = path.join(outDir, "reference-safezone.png");
  const seededTemplate = path.join(outDir, "seeded-template.png");

  // Build the empty layout (WHITE base + OUTER + MIDDLE + BOUNDARY
  // dividers). If the caller passes a custom --template, use it as-is
  // — the canonical sample PNGs under
  // `docs/planning/asset-generation-templates/` already contain the
  // full per-cell layout. The INNER chroma-filled square is drawn
  // later in this function so the same base can be reused across
  // reference-paste calls. No flatten — every layer in the input
  // template must be preserved as visible cell structure.
  if (templatePath) {
    await fs.copyFile(templatePath, baseTemplate);
  } else {
    magick(buildBaseTemplateMagickArgs(profile, baseTemplate), "build base template");
  }

  const alphaReference = await prepareReference({ referencePath, outDir, referenceKey });

  const { w: innerW, h: innerH } = parseFit(fit);
  if (innerW > LAYOUT.middleW || innerH > LAYOUT.middleH) {
    throw new Error(
      `--fit ${fit} exceeds the ${LAYOUT.middleW}x${LAYOUT.middleH} MIDDLE box; reduce fit.`,
    );
  }
  const inner = computeInner(innerW, innerH, gravity);

  // The AI sees four visibly nested regions per cell in the seeded
  // template:
  //   1. WHITE top/bottom bands     (drawn by base — hard boundary)
  //   2. OUTER box                  (drawn by base — per-profile color,
  //                                  recovery zone)
  //   3. MIDDLE box                 (drawn by base — lighter chroma,
  //                                  safezone / weapons OK)
  //   4. INNER box                  (drawn here — pure CHROMA color;
  //                                  character footprint)
  // The INNER box is filled with the profile's CHROMA color so the
  // composited reference creature sits on the same color the
  // chroma-key removal targets — no inner-box flatten pass is needed
  // in post-process.
  const innerDrawArgs = [];
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x0 = cell * LAYOUT.cellW + inner.x;
    const y0 = inner.y;
    const x1 = x0 + inner.w;
    const y1 = y0 + inner.h;
    innerDrawArgs.push("-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }
  magick(
    [
      baseTemplate,
      "-stroke", "none",
      "-fill", profile.chroma,
      ...innerDrawArgs,
      redrawnTemplate,
    ],
    "draw solid inner-box fills (chroma color)",
  );

  // Cutout the reference at exactly the inner-box size. Aspect ratio
  // is preserved by -resize (image fits inside innerW × innerH), then
  // -extent pads to inner dimensions with `gravity` (default center
  // for all types — reference is centered both horizontally and
  // vertically inside the inner square). Filename kept as
  // `reference-safezone.png` for back-compat with assets.test.mjs and
  // docs/planning/codex-asset-generation-loop.md.
  magick(
    [
      alphaReference,
      "-trim", "+repage",
      "-resize", `${innerW}x${innerH}`,
      "-background", "none",
      "-gravity", gravity,
      "-extent", `${innerW}x${innerH}`,
      safezoneReference,
    ],
    "fit reference into inner box",
  );

  await assertReferenceHasContent(safezoneReference);

  const compositeArgs = [redrawnTemplate];
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x = inner.x + cell * LAYOUT.cellW;
    compositeArgs.push(
      "(",
      safezoneReference,
      "-geometry",
      `+${x}+${inner.y}`,
      ")",
      "-composite",
    );
  }
  compositeArgs.push(seededTemplate);
  magick(compositeArgs, "paste reference into inner box of every cell");

  const dimensions = magick(["identify", "-format", "%wx%h", seededTemplate], "identify seeded template");
  if (dimensions !== `${LAYOUT.stripW}x${LAYOUT.stripH}`) {
    throw new Error(`seeded template dimensions ${dimensions} did not match ${LAYOUT.stripW}x${LAYOUT.stripH}`);
  }

  return {
    outDir,
    templateSource: baseTemplate,
    templateRedrawn: redrawnTemplate,
    referenceAlpha: alphaReference,
    referenceSafeZone: safezoneReference,
    seededTemplate,
    type,
    chroma: chromaName,
    fit,
    gravity,
  };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  try {
    assertMagickAvailable();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  const referencePath = resolveInputPath(flags.reference);
  if (!referencePath) usage(2);
  if (!(await pathExists(referencePath))) {
    process.stderr.write(`Reference image not found: ${referencePath}\n`);
    process.exit(1);
  }

  const type = flags.type ?? "humanoid";
  const chromaName = flags.chroma ?? "green";
  if (!TYPE_DEFAULTS[type]) {
    process.stderr.write(`Unknown --type: ${type} (expected ${Object.keys(TYPE_DEFAULTS).join(", ")})\n`);
    process.exit(2);
  }
  if (!CHROMA_PROFILES[chromaName]) {
    process.stderr.write(`Unknown --chroma: ${chromaName} (expected ${Object.keys(CHROMA_PROFILES).join(", ")})\n`);
    process.exit(2);
  }

  const defaults = TYPE_DEFAULTS[type];
  const fit = flags.fit ?? defaults.fit;
  const gravity = flags.gravity ?? defaults.gravity;
  const referenceKey = flags["reference-key"] ?? "auto";
  requireMatch("--fit", fit, /^\d+x\d+$/);
  requireMatch("--gravity", gravity, /^[A-Za-z]+$/);
  if (referenceKey !== "auto" && referenceKey !== "none") {
    requireMatch("--reference-key", referenceKey, /^#[0-9a-fA-F]{6}$/);
  }

  // --template is optional. When omitted, the seeder builds the
  // empty layout dynamically from LAYOUT + CHROMA_PROFILES. When set,
  // the caller supplies a custom base (hand-authored fixture, debug
  // case, etc.) and the seeder still draws the anchor + pastes the
  // reference on top.
  let templatePath = null;
  if (flags.template) {
    templatePath = resolveInputPath(flags.template);
    if (!(await pathExists(templatePath))) {
      process.stderr.write(`Template image not found: ${templatePath}\n`);
      process.exit(1);
    }
  }

  const defaultDirName = `${safeName(path.basename(referencePath, path.extname(referencePath)))}-${Date.now()}`;
  const outDir = resolveInputPath(flags["out-dir"]) ?? path.join(repoRoot, ".tmp/seeded-sprite-templates", defaultDirName);

  try {
    const result = await buildSeededTemplate({
      type,
      chromaName,
      templatePath,
      referencePath,
      outDir,
      fit,
      gravity,
      referenceKey,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, typeof v === "string" && path.isAbsolute(v) ? repoRelative(v) : v])), null, 2)}\n`);
      return;
    }
    process.stdout.write(`Seeded template: ${repoRelative(result.seededTemplate)}\n`);
    process.stdout.write(`Reference safe zone: ${repoRelative(result.referenceSafeZone)}\n`);
    process.stdout.write(`Template copy: ${repoRelative(result.templateSource)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

await main();
