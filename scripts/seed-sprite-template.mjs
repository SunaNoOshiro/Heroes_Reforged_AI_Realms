import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { repoRoot, pathExists, repoRelative, dateTimeStamp } from "./lib/repo-utils.mjs";

// SIMPLE LAYOUT — CHROMA-TINTED FRAME VARIANT (2026-05-23 v4). The
// strip is a solid chroma rectangle with a thin chroma-TINTED frame
// drawn around each cell's safe zone. The frame is in a near-chroma
// color (e.g., #00E500 on green chroma #00FF00 — max RGB delta 26)
// that fully keys out at the default `--transparent-threshold 12`
// (despill widens the kill zone), so character pixels are untouched
// AND the frame leaves no residue. The assembler still slices at
// known x-coords; the AI now has an EXPLICIT safe-zone boundary per
// cell so action poses stop overflowing into the neighbour cell.
//
// Post-process: SINGLE chroma-key step, identical to the reference-
// image pipeline. No flatten, no divider cleanup.
//
// History (failure modes that drove the v4 design):
//   - Magenta divider (v1): required a `-fuzz X% -opaque magenta`
//     flatten before chroma-key. At 50% fuzz, ember-orange was only
//     12 RGB away from being eaten; at 70% fuzz the flatten ate
//     the wolf body. Failure mode: charcoal sits 300 RGB from
//     magenta, inside the 309 RGB radius at 70% fuzz.
//   - Transparent gap (v2): doesn't survive image_gen. The model
//     interpreted the 2-px alpha=0 input as a checker-preview
//     pattern and painted opaque light-gray pixels into the gap
//     area — "fake transparency" that chroma-key cannot remove.
//   - No divider (v3): solid chroma background. AI sees no visible
//     boundaries. Cell separation relied on the 3 reference
//     composites alone, and the AI rendered wide action poses
//     (mid-leap combat, full stride) that crossed the conceptual
//     cell boundary at x=362 / 724. The per-cell horizontal trim
//     in the assembler can't recover when the silhouette spans two
//     slices. Failure mode: ash_hound 2026-05-23 run produced
//     leaping wolf paws clipped at adjacent-cell edges; idle wolves'
//     snouts touched the right edge of cell 5.
//   - Chroma-tinted frame (v4, 2026-05-23): solid chroma fill
//     plus a thin (4-px stroke) rectangle outline around each
//     cell's safe zone, drawn in a frame color that lives inside
//     the chroma-key kill zone. Visible to the AI as a clear "stay
//     inside this box" cue, invisible after chroma-key. Inner safe
//     zone reduced from 308×308 to 272×272 (~75 % cell width) so
//     the implied pose footprint leaves margin for limb extension.
//   - Dashed chroma-tinted frame (this version, v5, 2026-05-27):
//     same chroma-tinted color as v4, but the outer + inner frames
//     are drawn as DASHED rectangles (12-px dash, 6-px gap) instead
//     of solid outlines. Drove this change: auroral_hound 2026-05-27
//     produced gray rectangles at the v4 frame positions — the AI
//     re-rendered solid green guide lines in neutral gray, which the
//     chroma-key step cannot remove. A dashed line is a much
//     stronger "this is a guide, not a real border" visual signal
//     that the AI is less likely to substitute with a solid neutral
//     fill. Combined with the new `scripts/declean-frame-leak.mjs`
//     declean step (runs after chroma-key) and the validator's
//     frame-leak detection, the failure mode is now caught + fixed
//     automatically.
//
// Historical note: the pre-2026-05-22 template carried a WHITE
// frame + 3 nested rectangles per cell and needed 4 flatten passes.
// `outer` / `middle` / `boundary` keys are retained in
// CHROMA_PROFILES as historical-decision documentation; they are no
// longer read by the drawing code.
const CHROMA_PROFILES = {
  green: {
    chroma: "#00ff00",
    // v4 FRAME color. Drawn as a thin (CELL_FRAME_THICKNESS-px) outline
    // around each cell's safe zone. Color must lie inside the chroma-key
    // kill zone so it removes cleanly along with the chroma background.
    // Verified: #00e500 (max delta 26 from chroma) keys to 100 %
    // transparent at --transparent-threshold 12 with --despill (the
    // despill helper widens the effective kill radius). #00d000 (delta
    // 47) leaks 21 % partial transparency — too aggressive. Pick the
    // largest near-chroma delta that still keys cleanly, so the AI gets
    // maximum boundary contrast without leaving residue.
    frame: "#00e500",
    boundary: "#ff00ff",
    middle: "#4dff4d",
    // OUTER = dark cyan #008080 (NOT a red shade). Any warm-spectrum
    // OUTER (red, crimson, orange) sits within ~80 RGB of Emberwild's
    // pyre-red #B82800 / ember-orange #F25C29 / gold #D9A441 — right
    // at the 30 % fuzz radius (~76.5), so the OUTER → CHROMA flatten
    // chews warm character pixels (fire veins, gold trim, deep-red
    // armor edges) along with the OUTER box. Verified failure mode:
    // ash_hound 2026-05-22 run produced pale streaks where pyre-red
    // ember veins should have been.
    //
    // Dark cyan margins against the warm-palette + charcoal base:
    //   pyre-red       #B82800 → 241 RGB ✓
    //   ember-orange   #F25C29 → 260 RGB ✓
    //   ember-yellow   #FFB347 → 317 RGB ✓
    //   gold           #D9A441 → 178 RGB ✓
    //   ash-white      #E8E0D5 → 265 RGB ✓
    //   charcoal       #2A2A30 → 125 RGB ✓
    // All comfortably above 76. Picked over pure cyan #00ffff (the
    // blue profile's OUTER) so the green and blue profiles stay
    // visually distinct.
    outer: "#008080",
  },
  magenta: {
    chroma: "#ff00ff",
    // v4 FRAME (see green profile for rationale). #e500e5 is delta-26
    // from #ff00ff on both R and B channels — same kill-zone math.
    frame: "#e500e5",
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
    // v4 FRAME (see green profile for rationale). #0000e5 is delta-26
    // on the B channel — same kill-zone math.
    frame: "#0000e5",
    boundary: "#ffff00",
    middle: "#4d4dff",
    // OUTER = deep purple #800080 (NOT cyan). Pure cyan #00ffff sits at
    // 0 RGB distance from ice palettes' cyan accents (eye-glow, magical
    // signatures, frost particles), which would be eaten by the 30 %
    // OUTER → CHROMA flatten — same class of bug as the green profile's
    // pure-red OUTER chewing pyre-red fire details. Deep purple is far
    // from BOTH the magenta-pink target palette (its chroma) AND any
    // future ice/cyan palette.
    //
    // Deep purple margins:
    //   pale-blue ice  #b0e0e6 → ≈311 RGB ✓
    //   pure cyan       #00ffff → ≈295 RGB ✓
    //   steel-blue     #4682b4 → ≈220 RGB ✓
    //   hot-pink       #ff69b4 → ≈207 RGB ✓ (still safe for magenta target)
    //   fuchsia        #ff00ff → ≈128 RGB ✓ (above 76.5 radius; fuchsia
    //                                       is rare in actual character
    //                                       art since the chroma IS blue
    //                                       — fuchsia accents would clash)
    outer: "#800080",
  },
};

const MIN_SAFEZONE_ALPHA_FRACTION = 0.08;

// Per-strip layout: solid chroma rectangle with a chroma-tinted
// frame around each cell's safe zone (v4, 2026-05-23). Cells exist
// as conceptual positions at x = i*cellW. Character composited at
// 272×272 (~75 % of cell area) centered in each cell. Templates are
// uniform across all unit types (humanoid, quadruped, colossal);
// only the per-profile chroma + frame colors differ.
const CELL_W = 362;
const STRIP_H = 362;
// CHROMA-TINTED FRAME LAYOUT (2026-05-23 v4). The strip is a single
// solid chroma rectangle (e.g., 1086×362 for cells=3) with thin
// (CELL_FRAME_THICKNESS-px stroke) chroma-tinted rectangle outlines
// drawn around each cell's safe zone. The frame color sits inside
// the chroma-key kill zone (delta ~26 from chroma) so it removes
// cleanly. The assembler slices at x = i*cellW; the AI now has
// EXPLICIT visible boundaries per cell.
//
//   cell 0:  x =    0..362  frame outline at (innerX, innerY)..(innerX+innerW, innerY+innerH)
//   cell 1:  x =  362..724  frame outline at (362+innerX, innerY)..(362+innerX+innerW, innerY+innerH)
//   cell 2:  x =  724..1086 frame outline at (724+innerX, innerY)..(724+innerX+innerW, innerY+innerH)
//
// Reference creature is composited centered in each cell at 272×272
// inside the framed safe zone. Margin around the frame: 45 px on
// each side (top, bottom, left, right of cell).
//
// LAYOUT is built dynamically per --cells. Default cells=3 → 1086×362.
export const CELL_FRAME_THICKNESS = 4;
// v5 (2026-05-27) — dashed-frame parameters. The outer + inner frame
// outlines are drawn as dashed rectangles instead of solid outlines.
// Rationale: a dashed line is a far stronger "this is a layout
// guide, not a border" visual signal — the AI is less likely to
// substitute it with a solid neutral fill (which is what caused the
// auroral_hound 2026-05-27 gray-frame leak). The `scripts/declean-
// frame-leak.mjs` step reads these constants to know which bands to
// scrub if a leak still occurs.
export const FRAME_DASH_ON = 12;
export const FRAME_DASH_OFF = 6;
// Fraction of the outer safe zone the inner pose-target frame fills.
// Drives both the visible inner-frame outline AND the reference-paste
// size — they share this constant so the AI sees one coherent fill
// target. Tuned for visual contrast against the outer frame: at 0.85
// the inner frame sits ~20 px inside the outer 272×272 box on each
// side, clearly distinct at thumbnail scale. The assembler's
// DEFAULT_CELL_FILL (0.92, scripts/assets.mjs cmdAssembleGroups) is
// intentionally a bit higher; the corrective up-scale (~+8 %) the
// per-cell normalizer applies stays gentle enough to preserve detail.
export const POSE_TARGET_FILL = 0.85;
export const LAYOUT = {
  cellW: CELL_W,
  stripW: CELL_W * 3,
  stripH: STRIP_H,
  cells: 3,
  // Reference creature placement: 272×272 centered in the 362×362 cell.
  // Frame outline is drawn at the same (innerX, innerY)..(+innerW, +innerH)
  // box so it tightly hugs the reference safe zone.
  innerW: 272,
  innerH: 272,
  innerX: 45,
  innerY: 45,
};

// Uniform inner-box fit AND uniform gravity. Every body type uses the
// same square, sized to the INNER pose-target frame (LAYOUT.innerW ×
// POSE_TARGET_FILL) so the pasted reference visually aligns with the
// "fill THIS box" cue the AI sees. Without this, the reference sat at
// the outer 272×272 frame while the prompt told the AI to fill the
// inner ~250×250 frame — mixed message that drove the model toward
// outer-frame-sized poses regardless of the inner-frame instruction.
const REFERENCE_FIT_PX = Math.max(1, Math.floor(272 * POSE_TARGET_FILL));
const REFERENCE_FIT = `${REFERENCE_FIT_PX}x${REFERENCE_FIT_PX}`;
const TYPE_DEFAULTS = {
  humanoid: { fit: REFERENCE_FIT, gravity: "center" },
  quadruped: { fit: REFERENCE_FIT, gravity: "center" },
  colossal: { fit: REFERENCE_FIT, gravity: "center" },
};

function usage(code = 2) {
  const text = [
    "Usage: seed-sprite-template --reference=<png> [--type=humanoid|quadruped|colossal] [--chroma=green|magenta|blue] [--cells=N] [--out-dir=<dir>]",
    "",
    "Builds a seeded sprite-strip template ENTIRELY from constants",
    "(LAYOUT + CHROMA_PROFILES + TYPE_DEFAULTS). Width scales with --cells.",
    "Default cells=3 → 1086x362 strip (one strip per animation phase in",
    "the v2 4-group / 3-poses-per-call pipeline).",
    "",
    "Chroma-tinted frame layout (2026-05-23 v4): solid chroma strip",
    "(1086x362 for --cells=3) with a thin (4-px) chroma-tinted",
    "rectangle outline drawn around each cell's 272x272 safe zone.",
    "The frame color sits inside the chroma-key kill zone so it",
    "removes cleanly along with the chroma background. Reference",
    "creature is composited centered in each cell at 272x272 (~75 %);",
    "the visible frames give the AI an explicit 'stay inside this box'",
    "cue. Post-process is a SINGLE chroma-key step (no flatten) —",
    "pipeline matches the reference image exactly. The character can",
    "use any palette color except the chroma color itself.",
    "",
    "No source PNG is read by default — pre-built creature-strip-template-*.png",
    "files have been removed in favor of dynamic generation. The --template",
    "override is kept for hand-authored fixtures (tests, debugging).",
    "",
    "Options:",
    "  --reference=<png>         Existing generated creature reference image.",
    "  --type=<type>             Body fit type. Default: humanoid.",
    "  --chroma=<name>           Template chroma profile. Default: green.",
    "  --cells=<N>               Cells per strip. Default: 3.",
    "  --out-dir=<dir>           Output scratch dir. Default: .tmp/seeded-sprite-templates/<reference>-<timestamp>.",
    "  --template=<png>          Optional custom base template (skips dynamic build).",
    "  --fit=<WxH>               Reference inner size (WxH). Must fit inside the 272x272",
    "                            inner area. Default: 272x272.",
    "  --gravity=<gravity>       ImageMagick gravity for the reference paste INSIDE the",
    "                            inner area. Default: center (both H and V centered).",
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

// Position the reference creature inside one cell for a given gravity.
// south  → bottom-anchored inside the cell
// center → vertically + horizontally centered (default)
// north  → top-anchored inside the cell
// Horizontal placement is always centered; gravity only affects vertical.
function computeInner(innerW, innerH, gravity) {
  // Reference creature inside one cell. With the v4 frame layout the
  // cell is a chroma rectangle with a thin frame outline; the
  // reference sits centered (or south-anchored if requested) inside
  // the 272×272 framed safe zone at (LAYOUT.innerX, LAYOUT.innerY).
  const x = LAYOUT.innerX + Math.floor((LAYOUT.innerW - innerW) / 2);
  let y;
  if (gravity === "south") {
    y = LAYOUT.innerY + LAYOUT.innerH - innerH;
  } else if (gravity === "north") {
    y = LAYOUT.innerY;
  } else {
    y = LAYOUT.innerY + Math.floor((LAYOUT.innerH - innerH) / 2);
  }
  return { x, y, w: innerW, h: innerH };
}

// Build the base layout: a solid chroma rectangle the size of the
// whole strip with a thin chroma-tinted frame outline drawn around
// each cell's safe zone. The frame color (profile.frame) lies inside
// the chroma-key kill zone so it removes cleanly without flatten.
// Reference creatures are composited on top later by
// buildSeededTemplate.
function buildBaseTemplateMagickArgs(profile, outPath) {
  const args = [
    "-size",
    `${LAYOUT.stripW}x${LAYOUT.stripH}`,
    `xc:${profile.chroma}`,
    "-fill",
    "none",
    "-stroke",
    profile.frame,
    "-strokewidth",
    String(CELL_FRAME_THICKNESS),
  ];
  // Draw two rectangle outlines per cell:
  //   1. The OUTER frame at the safe-zone boundary (innerW × innerH).
  //      This is the hard "do not cross" boundary — anything past it
  //      gets sliced into a neighbour cell.
  //   2. The INNER pose-target frame at innerW × POSE_TARGET_FILL ×
  //      innerH × POSE_TARGET_FILL, centered inside the outer frame.
  //      This is the "fill THIS box" visual cue. With per-cell
  //      normalization downstream (scripts/assets.mjs cmdAssembleGroups,
  //      DEFAULT_CELL_FILL = 0.92) the painted character is height-
  //      normalized to fill 92 % of the final cell — the inner-frame
  //      sits at 85 % of the outer frame, giving a visible margin
  //      between the two outlines while keeping the corrective
  //      up-scale to ~+8 %.
  // Both rectangles use the same chroma-tinted frame color so the
  // single chroma-key pass removes both cleanly.
  //
  // v5 (2026-05-27): the rectangles are drawn DASHED using the
  // SVG-style `stroke-dasharray <on> <off>` directive inside each
  // -draw call. This is a strong visual signal that the frames are
  // layout guides, not real character outlines — the AI is less
  // likely to substitute a dashed guide with a solid neutral fill
  // (which is what caused the auroral_hound gray-frame leak).
  const innerPoseW = Math.max(1, Math.floor(LAYOUT.innerW * POSE_TARGET_FILL));
  const innerPoseH = Math.max(1, Math.floor(LAYOUT.innerH * POSE_TARGET_FILL));
  const innerPoseInsetX = Math.floor((LAYOUT.innerW - innerPoseW) / 2);
  const innerPoseInsetY = Math.floor((LAYOUT.innerH - innerPoseH) / 2);
  const dash = `stroke-dasharray ${FRAME_DASH_ON} ${FRAME_DASH_OFF}`;
  for (let cell = 0; cell < LAYOUT.cells; cell += 1) {
    const x1 = cell * LAYOUT.cellW + LAYOUT.innerX;
    const y1 = LAYOUT.innerY;
    const x2 = x1 + LAYOUT.innerW;
    const y2 = y1 + LAYOUT.innerH;
    args.push("-draw", `${dash} rectangle ${x1},${y1} ${x2},${y2}`);
    const px1 = x1 + innerPoseInsetX;
    const py1 = y1 + innerPoseInsetY;
    const px2 = px1 + innerPoseW;
    const py2 = py1 + innerPoseH;
    args.push("-draw", `${dash} rectangle ${px1},${py1} ${px2},${py2}`);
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

  // Build the empty layout (solid chroma fill + chroma-tinted cell
  // frames) dynamically from LAYOUT + CHROMA_PROFILES constants. If
  // the caller passes a custom --template, use it as-is (escape hatch
  // for hand-authored fixtures used by tests / debugging).
  if (templatePath) {
    await fs.copyFile(templatePath, baseTemplate);
  } else {
    magick(buildBaseTemplateMagickArgs(profile, baseTemplate), "build base template");
  }

  const alphaReference = await prepareReference({ referencePath, outDir, referenceKey });

  const { w: innerW, h: innerH } = parseFit(fit);
  if (innerW > LAYOUT.innerW || innerH > LAYOUT.innerH) {
    throw new Error(
      `--fit ${fit} exceeds the ${LAYOUT.innerW}x${LAYOUT.innerH} reference inner area; reduce fit.`,
    );
  }
  const inner = computeInner(innerW, innerH, gravity);

  // With the simple layout the WHOLE cell is already chroma. No INNER
  // box is drawn; we just copy the base template through to the
  // redrawn-template filename so the rest of the pipeline (which reads
  // `template-redrawn.png` and composites the reference on top) keeps
  // working. The filename is preserved for back-compat with assets.test.mjs.
  await fs.copyFile(baseTemplate, redrawnTemplate);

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
  if (flags.cells !== undefined) {
    const n = Number(flags.cells);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      process.stderr.write(`Invalid --cells: ${flags.cells} (expected integer 1..12)\n`);
      process.exit(2);
    }
    LAYOUT.cells = n;
    LAYOUT.stripW = LAYOUT.cellW * n;
  }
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

  const defaultDirName = `${safeName(path.basename(referencePath, path.extname(referencePath)))}-${dateTimeStamp()}`;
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

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
