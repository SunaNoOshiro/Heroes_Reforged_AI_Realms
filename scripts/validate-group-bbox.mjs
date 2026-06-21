#!/usr/bin/env node
// Intra-group + cross-group bbox validation for the 4-group sprite
// flow. Run AFTER chroma-key, BEFORE `assets:assemble`. Catches AI
// pose-size variance early so the codex loop regenerates the bad
// group instead of letting the assembler smuggle the variance into
// the final sheet via per-cell normalization. With per-cell scaling
// the visual jitter is muted, but the underlying source variance
// still hurts pose readability (tiny poses get blown up, huge poses
// get crushed). This validator forces those cases back into the AI
// generation step.
//
// Usage:
//   node scripts/validate-group-bbox.mjs \
//     --groups=1=path/to/group-1-idle.png,2=...,3=...,4=... \
//     [--cells-per-group=3] \
//     [--intra-tolerance=0.15] \
//     [--cross-tolerance=0.40] \
//     [--debug-dir=<path>] \
//     [--label=<asset-id>] \
//     [--debug-on-pass]
//
// Exit codes:
//   0  all checks passed
//   1  one or more checks failed (actionable message on stderr)
//   2  bad arguments
//
// `--fatal-only`: only EMPTY-cell and BOUNDARY-touch failures gate the
// exit code; INTRA-OUTLIER and CROSS-GROUP-spread are downgraded to
// `[ADVISORY]` lines on stderr and exit stays 0 if no fatal failures.
// Used by the codex driver loop so the AI is not asked to regenerate
// for pose-size variance — that's resolved post-assembly via the
// vision-LLM sheet-QC pass (target_fill overrides + responsive-cell
// re-assembly), not by re-rendering the strip.
//
// The intra-group check: within a group (e.g. idle's 3 poses), every
// cell's bbox height must be within ±intra-tolerance of the group
// median. Default 15 %.
//
// The cross-group check: max(group_bbox_h) / min(group_bbox_h) must
// be ≤ 1 + cross-tolerance. Default 40 % spread. Catches the death-
// frame-runs-hot case (group-4 at 260, others at 174-215) before the
// assembler has to compensate.
//
// Debug bundle (auto-written on failure to .tmp/debug/validate-group-
// bbox/<label>-<isoTimestamp>/ unless --debug-dir overrides):
//   report.json            — full structured measurements per group/cell.
//   report.md              — human-readable summary + "what to do next".
//   group-<k>.png          — copy of each source strip.
//   group-<k>-overlay.png  — strip with cell boundaries (cyan), per-cell
//                            bbox rectangles (lime=ok, red=intra-fail,
//                            magenta=boundary-touch), and cell labels.
// Pass --debug-on-pass to write the bundle even when validation passes
// (useful for baseline captures).

import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathExists, defaultDebugDir } from "./lib/repo-utils.mjs";
import { magickAvailable, identifyDimensions, trimBbox, silhouetteArea, median } from "./lib/magick-bbox.mjs";

// Bbox measurement uses an alpha threshold so the chroma-key
// `--soft-matte` halo (5-25% partial alpha covering every chroma-
// tinted pixel) is excluded — only the SOLID character body matters.
// Without this threshold, the soft halo trips bbox to the full cell
// (padL/padR/padT/padB = 0) and every group reports a false
// boundary-touch. 50% is a comfortable middle: under-50% partial-
// alpha is character wisps the assembler clips anyway; over-50% is
// the rendered silhouette proper.
const BBOX_ALPHA_THRESHOLD_PCT = 50;
// Frame-leak detector tuning. When all 4 cell-edge pads are <= 1, we
// distinguish "AI painted character touching boundary on all 4 sides"
// (a real splat / spread pose with high fill) from "frame guides
// leaked through chroma-key" (a thin hollow rectangle with very low
// fill). A genuine all-four-edges-touching character pose runs ~50-
// 70% bbox-fill in the worst case; a 4-px-thick gray rectangle outline
// at the v4/v5 cell-frame positions sits well under 10%.
const FRAME_LEAK_BBOX_FILL_THRESHOLD = 0.35;
const FRAME_LEAK_CELL_FILL_THRESHOLD = 0.10;

function parseArgs(argv) {
  const flags = {};
  for (const arg of argv.slice(2)) {
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq === -1) flags[arg.slice(2)] = true;
    else flags[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return flags;
}

function parseGroupsArg(s) {
  if (typeof s !== "string" || s.length === 0) {
    throw new Error("--groups is required (e.g. --groups=1=a.png,2=b.png,3=c.png,4=d.png)");
  }
  const entries = s.split(",").map((e) => e.trim()).filter(Boolean);
  const groups = [];
  for (const e of entries) {
    const eq = e.indexOf("=");
    if (eq <= 0) throw new Error(`bad --groups entry "${e}" (expected key=path)`);
    const key = e.slice(0, eq).trim();
    const value = e.slice(eq + 1).trim();
    if (!value) throw new Error(`bad --groups entry "${e}" (empty path)`);
    groups.push({ key, path: value });
  }
  if (groups.length === 0) throw new Error("--groups produced 0 entries");
  return groups;
}

function sanitizeForPath(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, "_");
}

function defaultDebugDirForValidator(label, groups) {
  // Co-locate next to the source strips when they live under .tmp/ so
  // a unit-driven invocation lands the bundle inside
  // .tmp/<date>/<unit>/sprite/debug/; falls back to centralized
  // .tmp/debug/validate-group-bbox/ for ad-hoc / non-.tmp inputs.
  const firstPath = groups && groups.length > 0 ? groups[0].path : null;
  const nearby = firstPath
    ? (path.isAbsolute(firstPath) ? firstPath : path.resolve(process.cwd(), firstPath))
    : null;
  return defaultDebugDir(nearby, "validate-group-bbox", label);
}

function buildMarkdownReport(report) {
  const lines = [];
  lines.push("# validate-group-bbox debug bundle");
  lines.push("");
  lines.push(`- generated: ${report.generatedAt}`);
  if (report.label) lines.push(`- label: ${report.label}`);
  lines.push(`- status: ${report.failed ? "FAILED" : "OK"}`);
  lines.push(`- failure count: ${report.failures.length}`);
  lines.push("");
  lines.push("## Thresholds");
  lines.push(`- cells per group: ${report.thresholds.cellsPerGroup}`);
  lines.push(`- intra-group tolerance: ±${(report.thresholds.intraTol * 100).toFixed(0)}%`);
  lines.push(`- cross-group tolerance: ±${(report.thresholds.crossTol * 100).toFixed(0)}%`);
  lines.push("");
  lines.push("## Per-group measurements");
  for (const g of report.groups) {
    lines.push(`### Group ${g.key}`);
    lines.push(`- source path: \`${g.path}\``);
    if (g.dims) lines.push(`- strip dims: ${g.dims.w}x${g.dims.h}`);
    if (g.cellW) lines.push(`- cell width: ${g.cellW}px`);
    lines.push(`- bbox heights: ${g.cells.map((c) => (c.bbox ? c.bbox.h : "EMPTY")).join(" / ")}`);
    lines.push(`- median bbox h: ${g.median}`);
    lines.push("");
    lines.push("| cell | bbox WxH | x,y | padL | padR | dev% from median | flags |");
    lines.push("|------|----------|-----|------|------|------------------|-------|");
    for (const c of g.cells) {
      const wh = c.bbox ? `${c.bbox.w}x${c.bbox.h}` : "EMPTY";
      const xy = c.bbox ? `${c.bbox.x},${c.bbox.y}` : "—";
      const padL = c.padL ?? "—";
      const padR = c.padR ?? "—";
      const dev = c.bbox && g.median > 0
        ? `${(((c.bbox.h - g.median) / g.median) * 100).toFixed(1)}%`
        : "—";
      const flags = [];
      if (c.empty) flags.push("EMPTY");
      if (c.frameLeak) flags.push(`FRAME-LEAK (fill ${(c.fillRatio * 100).toFixed(0)}%)`);
      if (c.boundaryTouch) flags.push("BOUNDARY");
      if (c.intraOutlier) flags.push("INTRA-OUTLIER");
      lines.push(`| ${c.i} | ${wh} | ${xy} | ${padL} | ${padR} | ${dev} | ${flags.join(", ") || "ok"} |`);
    }
    if (g.failures.length > 0) {
      lines.push("");
      lines.push("**Failures for this group:**");
      for (const f of g.failures) {
        // `f` is `{ severity, kind, message }` since 2026-05-25.
        // Legacy callers may still pass plain strings — preserve compat.
        const text = typeof f === "string" ? f : f.message;
        const tag = typeof f === "string" ? "" : `[${f.severity.toUpperCase()}] `;
        lines.push(`- ${tag}${text}`);
      }
    }
    lines.push("");
  }
  if (report.crossGroup) {
    lines.push("## Cross-group spread");
    const meds = report.groups.map((g) => `${g.key}=${g.median}`).join(", ");
    lines.push(`- medians: ${meds}`);
    if (report.crossGroup.spread != null) {
      lines.push(`- spread: ${(report.crossGroup.spread * 100).toFixed(0)}% (threshold ${(report.thresholds.crossTol * 100).toFixed(0)}%)`);
    }
    if (report.crossGroup.failure) {
      lines.push("");
      const cf = report.crossGroup.failure;
      const text = typeof cf === "string" ? cf : cf.message;
      const tag = typeof cf === "string" ? "" : `[${cf.severity.toUpperCase()}] `;
      lines.push(`**${tag}${text}**`);
    }
    lines.push("");
  }
  lines.push("## What to do next");
  if (!report.failed) {
    lines.push("All checks passed. No regeneration required.");
  } else {
    lines.push("Each `REGEN group <key>:` line above identifies one group that");
    lines.push("failed at least one check. The `group-<k>-overlay.png` files");
    lines.push("in this bundle visualize the detected bbox against the cell");
    lines.push("boundary (cyan = cell boundary, lime = bbox ok, red = intra-");
    lines.push("group outlier, magenta = character touched the cell edge).");
    lines.push("");
    lines.push("Failure-mode → fix:");
    lines.push("- EMPTY cell: AI rendered nothing in that position. Regenerate");
    lines.push("  the group; in the prompt, re-state the cell count and per-");
    lines.push("  cell intent explicitly.");
    lines.push("- INTRA-OUTLIER: one pose in the strip is wildly larger or");
    lines.push("  smaller than its siblings. Re-prompt with a stronger size");
    lines.push("  constraint (\"all three poses must stand at the same height,");
    lines.push("  fill roughly 80% of the cell vertically\").");
    lines.push("- BOUNDARY: the character touched the cell edge — the");
    lines.push("  assembler will clip on slice. Re-prompt with a larger inner");
    lines.push("  margin (\"leave at least 12 px gutter on every side of each");
    lines.push("  pose\").");
    lines.push("- Cross-group spread: one group's median height is dragging");
    lines.push("  the per-cell normalization scale. Regenerate the outlier");
    lines.push("  group with a shorter (or taller) pose to match the others.");
  }
  return `${lines.join("\n")}\n`;
}

// Font lookup for overlay labels. The overlay can run on macOS, Linux,
// and CI containers — magick's default font lookup is unreliable across
// these environments (empty `magick.xml` font cache fails with
// `unable to read font ''`). Probe a few common paths and use the first
// that exists. Returns null when no font is found, in which case the
// overlay is rendered without text labels.
function findUsableFont() {
  const candidates = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Supplemental/Verdana.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
  ];
  for (const c of candidates) {
    try {
      fsSync.accessSync(c);
      return c;
    } catch { /* try next */ }
  }
  return null;
}

async function renderOverlay(srcPath, outPath, group) {
  if (!group.dims || !group.cellW) return false;
  const cw = group.cellW;
  const h = group.dims.h;

  // Phase 1 — geometry. Cell boundary lines + per-cell bbox rectangles.
  // No font dependency, so this always works on any system with magick
  // installed. Done as a single magick invocation that writes outPath.
  const geomArgs = [srcPath, "-fill", "none"];
  for (let i = 1; i < group.cells.length; i += 1) {
    geomArgs.push("-stroke", "cyan", "-strokewidth", "2",
      "-draw", `line ${i * cw},0 ${i * cw},${h}`);
  }
  for (const c of group.cells) {
    if (!c.bbox) continue;
    const xOff = c.i * cw;
    const x0 = xOff + c.bbox.x;
    const y0 = c.bbox.y;
    const x1 = x0 + c.bbox.w;
    const y1 = y0 + c.bbox.h;
    let color = "lime";
    if (c.frameLeak) color = "yellow";
    else if (c.boundaryTouch) color = "magenta";
    else if (c.intraOutlier) color = "red";
    geomArgs.push("-stroke", color, "-strokewidth", "3",
      "-draw", `rectangle ${x0},${y0} ${x1},${y1}`);
  }
  geomArgs.push(outPath);
  const geomR = spawnSync("magick", geomArgs, { encoding: "utf8" });
  if (geomR.status !== 0) {
    process.stderr.write(`[debug] overlay geometry failed for ${srcPath}: ${geomR.stderr || geomR.stdout}\n`);
    return false;
  }

  // Phase 2 — text labels (best-effort). Reads outPath, adds annotations,
  // overwrites outPath. If no usable font is available or magick fails,
  // the geometry-only overlay from Phase 1 is preserved.
  const fontPath = findUsableFont();
  if (!fontPath) return true;
  const textArgs = [outPath, "-font", fontPath, "-pointsize", "20", "-fill", "yellow", "-stroke", "none"];
  for (const c of group.cells) {
    const xOff = c.i * cw + 8;
    let label = `c${c.i}`;
    if (c.bbox) {
      label += ` h${c.bbox.h}`;
      if (group.median > 0) {
        const dev = ((c.bbox.h - group.median) / group.median) * 100;
        label += ` ${dev >= 0 ? "+" : ""}${dev.toFixed(0)}%`;
      }
    } else {
      label += " EMPTY";
    }
    textArgs.push("-draw", `text ${xOff},22 '${label.replace(/'/g, "")}'`);
  }
  textArgs.push(outPath);
  const textR = spawnSync("magick", textArgs, { encoding: "utf8" });
  if (textR.status !== 0) {
    process.stderr.write(`[debug] overlay text annotation failed (geometry overlay kept): ${textR.stderr || textR.stdout}\n`);
  }
  return true;
}

async function writeDebugBundle(debugDir, report) {
  await fs.mkdir(debugDir, { recursive: true });
  await fs.writeFile(
    path.join(debugDir, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(debugDir, "report.md"),
    buildMarkdownReport(report),
    "utf8",
  );
  for (const g of report.groups) {
    if (!g.absPath) continue;
    if (!(await pathExists(g.absPath))) continue;
    const stem = `group-${sanitizeForPath(g.key)}`;
    const copyDst = path.join(debugDir, `${stem}.png`);
    await fs.copyFile(g.absPath, copyDst);
    const overlayDst = path.join(debugDir, `${stem}-overlay.png`);
    await renderOverlay(g.absPath, overlayDst, g);
  }
  return debugDir;
}

async function main() {
  const flags = parseArgs(process.argv);
  let groups;
  try {
    groups = parseGroupsArg(flags.groups);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  const cellsPerGroup = Number.parseInt(flags["cells-per-group"] ?? "3", 10);
  if (!(cellsPerGroup > 0)) {
    process.stderr.write(`--cells-per-group must be > 0 (got ${flags["cells-per-group"]})\n`);
    process.exit(2);
  }
  const intraTol = Number.parseFloat(flags["intra-tolerance"] ?? "0.15");
  const crossTol = Number.parseFloat(flags["cross-tolerance"] ?? "0.40");
  if (!(intraTol > 0 && intraTol < 1)) {
    process.stderr.write(`--intra-tolerance must be in (0, 1) (got ${flags["intra-tolerance"]})\n`);
    process.exit(2);
  }
  if (!(crossTol > 0 && crossTol < 2)) {
    process.stderr.write(`--cross-tolerance must be in (0, 2) (got ${flags["cross-tolerance"]})\n`);
    process.exit(2);
  }

  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }

  const thresholds = { cellsPerGroup, intraTol, crossTol };
  const report = {
    generatedAt: new Date().toISOString(),
    label: flags.label || null,
    thresholds,
    groups: [],
    crossGroup: null,
    failures: [],
    failed: false,
  };

  for (const g of groups) {
    const abs = path.isAbsolute(g.path) ? g.path : path.resolve(process.cwd(), g.path);
    const groupReport = {
      key: g.key,
      path: g.path,
      absPath: abs,
      dims: null,
      cellW: null,
      cells: [],
      median: 0,
      failures: [],
    };
    report.groups.push(groupReport);

    if (!(await pathExists(abs))) {
      const msg = `REGEN group ${g.key}: file not found (${g.path})`;
      groupReport.failures.push({ severity: "fatal", kind: "missing-file", message: msg });
      report.failures.push({ severity: "fatal", kind: "missing-file", message: msg });
      continue;
    }
    const dims = identifyDimensions(abs);
    if (!dims) {
      const msg = `REGEN group ${g.key}: magick identify failed on ${g.path}`;
      groupReport.failures.push({ severity: "fatal", kind: "identify-failed", message: msg });
      report.failures.push({ severity: "fatal", kind: "identify-failed", message: msg });
      continue;
    }
    groupReport.dims = dims;
    const cw = Math.floor(dims.w / cellsPerGroup);
    if (cw <= 0) {
      const msg = `REGEN group ${g.key}: strip width ${dims.w} too small for ${cellsPerGroup} cells`;
      groupReport.failures.push({ severity: "fatal", kind: "strip-too-narrow", message: msg });
      report.failures.push({ severity: "fatal", kind: "strip-too-narrow", message: msg });
      continue;
    }
    groupReport.cellW = cw;

    const cellBboxHs = [];
    for (let i = 0; i < cellsPerGroup; i += 1) {
      const xOff = i * cw;
      const cropSpec = `${cw}x${dims.h}+${xOff}+0`;
      const bbox = trimBbox(abs, cropSpec, BBOX_ALPHA_THRESHOLD_PCT);
      const cellEntry = {
        i,
        bbox: null,
        padL: null,
        padR: null,
        padT: null,
        padB: null,
        empty: false,
        boundaryTouch: false,
        frameLeak: false,
        fillRatio: null,
        intraOutlier: false,
      };
      groupReport.cells.push(cellEntry);
      if (!bbox) {
        cellEntry.empty = true;
        cellBboxHs.push(0);
        continue;
      }
      cellEntry.bbox = bbox;
      const padL = bbox.x;
      const padR = cw - bbox.x - bbox.w;
      const padT = bbox.y;
      const padB = dims.h - bbox.y - bbox.h;
      cellEntry.padL = padL;
      cellEntry.padR = padR;
      cellEntry.padT = padT;
      cellEntry.padB = padB;
      cellBboxHs.push(bbox.h);
      if (padL <= 1 || padR <= 1) cellEntry.boundaryTouch = true;
      // Frame-leak detector: a hollow rectangle outline touching all
      // 4 edges with very low silhouette fill is the AI re-painting
      // the seed-template guide frames in a neutral color (gray) that
      // the chroma-key could not remove. Re-classify so the operator
      // gets a tailored fix-recipe instead of the misleading
      // "character touched boundary" message.
      if (padL <= 1 && padR <= 1 && padT <= 1 && padB <= 1) {
        const silArea = silhouetteArea(abs, cropSpec, BBOX_ALPHA_THRESHOLD_PCT);
        if (Number.isFinite(silArea) && silArea > 0) {
          const bboxArea = bbox.w * bbox.h;
          const cellArea = cw * dims.h;
          const fillRatio = silArea / bboxArea;
          cellEntry.fillRatio = fillRatio;
          if (fillRatio < FRAME_LEAK_BBOX_FILL_THRESHOLD &&
              silArea / cellArea < FRAME_LEAK_CELL_FILL_THRESHOLD) {
            cellEntry.frameLeak = true;
          }
        }
      }
    }

    const emptyCells = groupReport.cells.filter((c) => c.empty).map((c) => c.i);
    if (emptyCells.length > 0) {
      const msg = `REGEN group ${g.key}: cell(s) ${emptyCells.join(", ")} are empty (no opaque pixels after chroma-key). The AI rendered nothing in those positions.`;
      groupReport.failures.push({ severity: "fatal", kind: "empty", message: msg });
      report.failures.push({ severity: "fatal", kind: "empty", message: msg });
      continue;
    }

    const med = median(cellBboxHs);
    groupReport.median = med;
    if (med > 0) {
      const offenders = groupReport.cells
        .filter((c) => c.bbox)
        .map((c) => ({ i: c.i, h: c.bbox.h, dev: Math.abs(c.bbox.h - med) / med, cell: c }))
        .filter((c) => c.dev > intraTol);
      for (const off of offenders) off.cell.intraOutlier = true;
      if (offenders.length > 0) {
        const heightsStr = cellBboxHs.join("/");
        const worstDev = Math.max(...offenders.map((c) => c.dev));
        const msg = `ADVISORY group ${g.key}: cell bbox heights ${heightsStr} (median ${med}); cells ${offenders.map((c) => c.i).join(", ")} deviate ${(worstDev * 100).toFixed(0)}% > ${(intraTol * 100).toFixed(0)}% threshold. The post-assembly sheet-QC will rescale outlier cells via target_fill overrides — no regen needed.`;
        groupReport.failures.push({ severity: "advisory", kind: "intra-outlier", message: msg });
        report.failures.push({ severity: "advisory", kind: "intra-outlier", message: msg });
      }
    }

    // Frame-leak cells are detected ABOVE inside the per-cell loop.
    // Emit a tailored failure FIRST so it pre-empts the boundary
    // failure (which would mis-attribute the cause). Suppress the
    // boundaryTouch flag on these cells so they don't double-report.
    const leakCells = groupReport.cells.filter((c) => c.frameLeak && c.bbox);
    if (leakCells.length > 0) {
      const desc = leakCells
        .map((c) => `cell ${c.i} (fill ratio ${(c.fillRatio * 100).toFixed(0)}%)`)
        .join("; ");
      const recovery = `Fix without regen: \`node scripts/declean-frame-leak.mjs --in=${g.path} --in-place --cells=${cellsPerGroup}\` (or pass --auto-declean-frames to the codex driver). If declean doesn't recover the strip, regen the group.`;
      const msg = `REGEN group ${g.key}: ${desc} — frame guides leaked through chroma-key (the AI painted gray rectangles where the seed-template's chroma-tinted guides were). ${recovery}`;
      groupReport.failures.push({ severity: "fatal", kind: "frame-leak", message: msg });
      report.failures.push({ severity: "fatal", kind: "frame-leak", message: msg });
      for (const c of leakCells) c.boundaryTouch = false;
    }

    const boundaryCells = groupReport.cells.filter((c) => c.boundaryTouch && c.bbox);
    if (boundaryCells.length > 0) {
      const desc = boundaryCells
        .map((c) => `cell ${c.i} (width ${c.bbox.w}, padL ${c.padL}, padR ${c.padR})`)
        .join("; ");
      const msg = `REGEN group ${g.key}: ${desc} — character touched the cell boundary. The assembler will clip the pose during slice.`;
      groupReport.failures.push({ severity: "fatal", kind: "boundary", message: msg });
      report.failures.push({ severity: "fatal", kind: "boundary", message: msg });
    }
  }

  const usableMedians = report.groups
    .filter((g) => g.median > 0)
    .map((g) => ({ key: g.key, median: g.median }));
  if (usableMedians.length >= 2) {
    const meds = usableMedians.map((g) => g.median);
    const maxM = Math.max(...meds);
    const minM = Math.min(...meds);
    const spread = (maxM - minM) / minM;
    report.crossGroup = { spread, maxMedian: maxM, minMedian: minM };
    if (spread > crossTol) {
      const tallest = usableMedians.find((g) => g.median === maxM);
      const msg = `ADVISORY group ${tallest.key}: cross-group bbox-height spread ${(spread * 100).toFixed(0)}% > ${(crossTol * 100).toFixed(0)}% threshold (medians ${usableMedians.map((g) => `${g.key}=${g.median}`).join(", ")}). The post-assembly sheet-QC will rescale outlier groups via target_fill overrides — no regen needed.`;
      report.crossGroup.failure = { severity: "advisory", kind: "cross-group", message: msg };
      report.failures.push({ severity: "advisory", kind: "cross-group", message: msg });
    }
  }

  // Sort failures by severity for the report + exit-code gating.
  const fatalFailures = report.failures.filter((f) => f.severity === "fatal");
  const advisoryFailures = report.failures.filter((f) => f.severity === "advisory");
  report.failed = report.failures.length > 0;
  report.fatalFailed = fatalFailures.length > 0;

  // Stream failures to stderr. `[FAIL]` is the legacy prefix; we keep
  // it for fatal items so existing parsers / tests don't change.
  // Advisory items use a distinct `[ADVISORY]` prefix so the codex
  // loop (which greps for `REGEN` lines) doesn't accidentally trigger
  // a regen for an advisory.
  for (const f of fatalFailures) process.stderr.write(`[FAIL] ${f.message}\n`);
  for (const f of advisoryFailures) process.stderr.write(`[ADVISORY] ${f.message}\n`);

  // Debug bundle. Auto-write on failure unless the operator asked to
  // skip with --no-debug-bundle. Also write on success when the
  // operator passed --debug-on-pass or an explicit --debug-dir.
  const explicitDebugDir = typeof flags["debug-dir"] === "string" && flags["debug-dir"].length > 0;
  const skipDebugBundle = flags["no-debug-bundle"] === true;
  const shouldWrite = !skipDebugBundle && (report.failed || flags["debug-on-pass"] === true || explicitDebugDir);
  if (shouldWrite) {
    const debugDir = explicitDebugDir
      ? (path.isAbsolute(flags["debug-dir"]) ? flags["debug-dir"] : path.resolve(process.cwd(), flags["debug-dir"]))
      : defaultDebugDirForValidator(report.label, groups);
    try {
      await writeDebugBundle(debugDir, report);
      const rel = path.relative(process.cwd(), debugDir) || debugDir;
      process.stderr.write(`[debug bundle] ${rel}\n`);
    } catch (e) {
      process.stderr.write(`[debug bundle] failed to write to ${debugDir}: ${e?.stack || e}\n`);
    }
  }

  // Exit-code gate. Default behaviour: fail on ANY failure (legacy).
  // With --fatal-only: only EMPTY / BOUNDARY / missing-file / identify-
  // failed / strip-too-narrow trigger exit 1; INTRA-OUTLIER and CROSS-
  // GROUP advisories print to stderr but don't gate the exit. This is
  // what the codex driver loop uses since the post-assembly sheet-QC
  // handles size variance via target_fill overrides.
  if (flags["fatal-only"]) {
    if (report.fatalFailed) process.exit(1);
  } else {
    if (report.failed) process.exit(1);
  }

  const summary = report.groups
    .filter((g) => g.median > 0)
    .map((g) => `${g.key}=h${g.median} (${g.cells.map((c) => c.bbox?.h ?? 0).join("/")})`)
    .join(", ");
  const advisoryNote = report.failures.some((f) => f.severity === "advisory")
    ? ` (with ${report.failures.filter((f) => f.severity === "advisory").length} advisory item(s) — see [ADVISORY] lines above; sheet-QC will handle)`
    : "";
  process.stdout.write(`[OK] group-bbox validation passed: ${summary}${advisoryNote}\n`);
}

main().catch((err) => {
  process.stderr.write(`validate-group-bbox: unexpected error: ${err?.stack || err}\n`);
  process.exit(1);
});
