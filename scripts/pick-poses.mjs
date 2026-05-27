#!/usr/bin/env node
/**
 * pick-poses.mjs
 *
 * Take K candidate strip PNGs per strip group (each chroma-key-removed,
 * with alpha), contour-extract each pose via connected-component
 * analysis, score candidates per pose-slot, and emit a clean
 * "best-of-K" synthetic strip ready for `assets:assemble --strip-a/-b`.
 *
 * Intent: replace the "regen the whole strip when one cell clips"
 * retry loop with "generate K attempts, contour-extract every pose,
 * pick the best per pose-slot." Token-efficient — zero AI calls in
 * the base path.
 *
 * Phase 2 hook: --rejections=<json> lets a caller (e.g. an AI reviewing
 * the contact sheet) discard specific cell picks; the script picks the
 * next-best candidate for those cells. Rejection JSON shape:
 *   { "rejections": ["3-0", "7-1", "11"] }
 *   - "N-K"  rejects attempt K for global cell N
 *   - "N"    rejects every attempt for global cell N (fallback to best
 *            rejected pick if no alternatives survive)
 *
 * Usage:
 *   node scripts/pick-poses.mjs \
 *     --strip-a=p1.png,p2.png \
 *     --strip-b=q1.png,q2.png \
 *     --cells-per-strip=6 \
 *     (--cells-out=<dir>   # writes cell-0.png ... cell-N.png at cellSize)
 *     (--out=<dir>         # legacy: writes 2 synthetic strips for assembler) \
 *     [--cell-size=WxH]    # default 96x96; only used with --cells-out \
 *     [--cell-mode=heuristic|deterministic]  # default heuristic
 *     [--contact-sheet=<path>] \
 *     [--report=<path>] \
 *     [--rejections=<json-file>]
 *
 * Cell-mode:
 *   - heuristic (default): connected-components blob extraction, cluster
 *     into 6 bands by centroid x. Fits the OLD "AI produces clean strip"
 *     workflow where cell boundaries are AI-judged.
 *   - deterministic: assume the input strip preserves the template's
 *     cell structure (6 equal cells of stripW/cellsPerStrip width).
 *     For each cell N, crop x ∈ [N*cellW, (N+1)*cellW) and find the
 *     bbox of opaque pixels inside that crop. Used by the literal-
 *     preserve workflow where the AI was asked to keep boundary lines
 *     in place — blobs never get assigned to the wrong cell.
 *
 * Cells-out mode (recommended) writes 12 final-sized cell PNGs:
 *   - cross-strip shared scale: tallest pose anywhere → 92% of cell height
 *   - per-cell width-fit: any pose whose scaled width exceeds (cellW - 4)
 *     gets shrunk in aspect just enough to fit. Other cells stay at the
 *     shared scale. So tall idle/walk poses keep full height; only the
 *     unusually-wide combat poses (death-lying, attack-lunge) compress.
 */

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

function parseArgs(argv) {
  const flags = {};
  for (const a of argv.slice(2)) {
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else flags[a.slice(2)] = true;
  }
  return flags;
}

function identifyDim(file) {
  const r = spawnSync("magick", ["identify", "-format", "%w %h", file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`identify failed for ${file}: ${r.stderr}`);
  const [w, h] = r.stdout.trim().split(/\s+/).map(Number);
  return { w, h };
}

// Extract character-shaped connected components from a strip's alpha
// channel. Returns one entry per painted blob: bbox, centroid, area.
function extractCharacterComponents(stripPath, minArea = 5000) {
  const r = spawnSync(
    "magick",
    [
      stripPath,
      "-alpha", "extract",
      "-threshold", "32%",
      "-define", "connected-components:verbose=true",
      "-define", `connected-components:area-threshold=${minArea}`,
      "-connected-components", "4",
      "null:",
    ],
    { encoding: "utf8" },
  );
  const text = (r.stderr || "") + (r.stdout || "");
  const components = [];
  for (const line of text.split("\n")) {
    // Format: "  ID: WxH+X+Y  CX,CY  AREA  srgb(R,G,B)"
    const m = line.match(/^\s*(\d+):\s+(\d+)x(\d+)\+(\d+)\+(\d+)\s+([\d.]+),([\d.]+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const color = m[9].trim();
    // After -alpha extract + threshold: painted blobs are white,
    // background is black. Keep only white blobs.
    if (!/^(gray\(255\)|srgb\(255,255,255\))/.test(color)) continue;
    components.push({
      id: Number(m[1]),
      bbox: { w: Number(m[2]), h: Number(m[3]), x: Number(m[4]), y: Number(m[5]) },
      centroid: { x: Number(m[6]), y: Number(m[7]) },
      area: Number(m[8]),
    });
  }
  return components;
}

// Deterministic-cell mode: assume the input strip already has equal-
// width cells (because the AI was asked to preserve the template's
// boundary positions). For each cell N, crop x ∈ [N*cellW, (N+1)*cellW)
// and find the bbox of opaque pixels inside that crop. Returns one
// bucket per cell (or null if the cell is empty / has no detectable
// alpha content).
//
// This eliminates the "two adjacent poses merge into one blob and one
// cell ends up empty" failure mode that heuristic-mode can hit when
// the AI draws poses too close together.
function extractDeterministicCells(stripPath, stripW, stripH, cellsPerStrip, minArea = 1000) {
  const cellW = Math.floor(stripW / cellsPerStrip);
  const buckets = [];
  for (let i = 0; i < cellsPerStrip; i++) {
    const bandX0 = i * cellW;
    // Use explicit pixel dimensions, NOT percentage — `-crop WxN%`
    // mixed with pixel width silently produces the FULL image instead
    // of the requested crop, defeating per-cell isolation.
    const r = spawnSync(
      "magick",
      [
        stripPath,
        "-crop", `${cellW}x${stripH}+${bandX0}+0`,
        "+repage",
        "-alpha", "extract",
        "-threshold", "32%",
        "-define", "connected-components:verbose=true",
        "-define", `connected-components:area-threshold=${minArea}`,
        "-connected-components", "4",
        "null:",
      ],
      { encoding: "utf8" },
    );
    const text = (r.stderr || "") + (r.stdout || "");
    const components = [];
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*(\d+):\s+(\d+)x(\d+)\+(\d+)\+(\d+)\s+([\d.]+),([\d.]+)\s+(\S+)\s+(.+)$/);
      if (!m) continue;
      const color = m[9].trim();
      if (!/^(gray\(255\)|srgb\(255,255,255\))/.test(color)) continue;
      components.push({
        bbox: { w: Number(m[2]), h: Number(m[3]), x: Number(m[4]), y: Number(m[5]) },
        area: Number(m[8]),
      });
    }
    if (components.length === 0) {
      buckets.push(null);
      continue;
    }
    // Merge every blob in this cell into one union bbox — handles
    // body + detached-weapon cases and is naturally cell-bounded.
    const minX = Math.min(...components.map((c) => c.bbox.x));
    const maxX = Math.max(...components.map((c) => c.bbox.x + c.bbox.w));
    const minY = Math.min(...components.map((c) => c.bbox.y));
    const maxY = Math.max(...components.map((c) => c.bbox.y + c.bbox.h));
    const totalArea = components.reduce((s, c) => s + c.area, 0);
    buckets.push({
      band: i,
      bandX0,
      bandX1: bandX0 + cellW,
      bandW: cellW,
      bbox: { x: bandX0 + minX, y: minY, w: maxX - minX, h: maxY - minY },
      area: totalArea,
      componentCount: components.length,
    });
  }
  return buckets;
}

// Bucket components by horizontal band (n bands of equal width across stripW).
// Multiple blobs in the same band (e.g. body + detached weapon) merge
// into a single union bbox so the pose stays whole.
function bucketByBand(components, stripW, n) {
  const bandW = stripW / n;
  const buckets = Array.from({ length: n }, () => []);
  for (const c of components) {
    const band = Math.max(0, Math.min(n - 1, Math.floor(c.centroid.x / bandW)));
    buckets[band].push(c);
  }
  return buckets.map((bucket, band) => {
    if (bucket.length === 0) return null;
    const minX = Math.min(...bucket.map((c) => c.bbox.x));
    const maxX = Math.max(...bucket.map((c) => c.bbox.x + c.bbox.w));
    const minY = Math.min(...bucket.map((c) => c.bbox.y));
    const maxY = Math.max(...bucket.map((c) => c.bbox.y + c.bbox.h));
    const totalArea = bucket.reduce((s, c) => s + c.area, 0);
    return {
      band,
      bandX0: band * bandW,
      bandX1: (band + 1) * bandW,
      bandW,
      bbox: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      area: totalArea,
      componentCount: bucket.length,
    };
  });
}

function median(arr) {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Score = 50% padding (penalized, not rejected, when touching) + 30%
// size-conformity to the band's median + 20% alpha density. Higher is
// better. Edge-touching candidates are still valid winners — the
// synthetic strip adds explicit 20% gutter padding around every
// extracted pose, so even tight source candidates produce clean output.
// The penalty just means a non-touching candidate wins when one exists.
function scoreCandidate(bucket, medianH, medianW) {
  if (!bucket) return { score: -Infinity, padL: 0, padR: 0, reason: "no-blob" };
  const padL = bucket.bbox.x - bucket.bandX0;
  const padR = bucket.bandX1 - (bucket.bbox.x + bucket.bbox.w);
  const isTouching = padL <= 1 || padR <= 1;
  const minPad = Math.max(0, Math.min(padL, padR));
  const padScore = isTouching ? 0 : Math.min(1, minPad / (bucket.bandW * 0.15));
  const hRatio = medianH > 0 ? bucket.bbox.h / medianH : 1;
  const wRatio = medianW > 0 ? bucket.bbox.w / medianW : 1;
  const sizeDelta = Math.abs(hRatio - 1) + Math.abs(wRatio - 1);
  const sizeScore = Math.max(0, 1 - sizeDelta);
  const densityScore = medianH > 0 && medianW > 0
    ? Math.min(1, bucket.area / (medianH * medianW * 0.3))
    : 0;
  const score = padScore * 0.5 + sizeScore * 0.3 + densityScore * 0.2;
  return {
    score,
    padL, padR, padScore, sizeScore, densityScore,
    reason: isTouching ? "touches-band-edge" : undefined,
  };
}

function parseRejections(raw) {
  // Returns { rejectedCells: Set<number>, rejectedPicks: Set<string> ("cell-attempt") }
  const rejectedCells = new Set();
  const rejectedPicks = new Set();
  const list = Array.isArray(raw) ? raw : (raw?.rejections || []);
  for (const item of list) {
    const s = String(item).trim();
    const m = s.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    const cell = Number(m[1]);
    if (m[2] === undefined) rejectedCells.add(cell);
    else rejectedPicks.add(`${cell}-${Number(m[2])}`);
  }
  return { rejectedCells, rejectedPicks };
}

async function processStripGroup({ candidatePaths, cellsPerStrip, cellOffset, rejections, cellMode }) {
  if (candidatePaths.length === 0) {
    throw new Error(`strip group at offset ${cellOffset}: no candidates supplied`);
  }
  const attempts = [];
  for (const p of candidatePaths) {
    if (!existsSync(p)) throw new Error(`strip candidate not found: ${p}`);
    const dim = identifyDim(p);
    let buckets;
    let componentCount;
    if (cellMode === "deterministic") {
      buckets = extractDeterministicCells(p, dim.w, dim.h, cellsPerStrip);
      componentCount = buckets.reduce((s, b) => s + (b?.componentCount || 0), 0);
    } else {
      const components = extractCharacterComponents(p);
      buckets = bucketByBand(components, dim.w, cellsPerStrip);
      componentCount = components.length;
    }
    attempts.push({ path: p, dim, buckets, componentCount });
  }
  // Per-band medians across attempts (uses the bucket bboxes, not the
  // raw components — so merged body+weapon blobs count as one pose).
  const medianPerBand = [];
  for (let i = 0; i < cellsPerStrip; i++) {
    const present = attempts.map((a) => a.buckets[i]).filter(Boolean);
    medianPerBand.push({
      h: median(present.map((b) => b.bbox.h)),
      w: median(present.map((b) => b.bbox.w)),
    });
  }
  const results = [];
  for (let band = 0; band < cellsPerStrip; band++) {
    const globalCell = band + cellOffset;
    const scoredCandidates = attempts.map((a, attemptIdx) => {
      const scoring = scoreCandidate(a.buckets[band], medianPerBand[band].h, medianPerBand[band].w);
      return {
        attemptIdx,
        attemptPath: a.path,
        attemptDim: a.dim,
        bucket: a.buckets[band],
        ...scoring,
      };
    });
    scoredCandidates.sort((x, y) => y.score - x.score);
    // Eligibility = has a real blob. Edge-touching is allowed (handled
    // downstream by the synthetic-strip gutter); the only hard reject
    // is "no blob detected in this band for this attempt."
    const eligible = scoredCandidates.filter((cs) => cs.bucket);
    const fallback = eligible[0] || null;
    let winner = null;
    for (const cs of eligible) {
      if (rejections.rejectedCells.has(globalCell)) continue;
      if (rejections.rejectedPicks.has(`${globalCell}-${cs.attemptIdx}`)) continue;
      winner = cs;
      break;
    }
    if (!winner) winner = fallback;
    results.push({ band, globalCell, winner, allCandidates: scoredCandidates, medianHW: medianPerBand[band] });
  }
  return results;
}

// Write one cell PNG at final size (cellW × cellH), with the winner's
// pose scaled by the cross-strip sharedScale and anchored bottom-center.
// If that scaled width would exceed (cellW - 4) — the in-cell content
// budget that leaves 2px gutter on each side — apply a per-cell shrink
// to fit width, shortening this cell's height proportionally. Other
// cells stay at sharedScale, so the common case (tall idle/walk poses)
// is unaffected and only the genuinely wide outliers compress.
async function writeCellPng(winner, sharedScale, cellW, cellH, outPath) {
  const b = winner.bucket.bbox;
  const targetH = Math.floor(cellH * 0.92);
  let scaledW = b.w * sharedScale;
  let scaledH = b.h * sharedScale;
  const maxContentW = Math.max(1, cellW - 4);
  if (scaledW > maxContentW) {
    const fitScale = maxContentW / scaledW;
    scaledW *= fitScale;
    scaledH *= fitScale;
  }
  // Also guard against rounding/edge cases where scaledH exceeds the
  // cell's vertical budget (shouldn't happen if sharedScale = targetH /
  // maxBboxH, but the per-cell shrink might land at the upper bound).
  if (scaledH > targetH) {
    const fitScale = targetH / scaledH;
    scaledW *= fitScale;
    scaledH *= fitScale;
  }
  const finalW = Math.max(1, Math.round(scaledW));
  const finalH = Math.max(1, Math.round(scaledH));
  const cmd = spawnSync(
    "magick",
    [
      winner.attemptPath,
      "-crop", `${b.w}x${b.h}+${b.x}+${b.y}`, "+repage",
      "-resize", `${finalW}x${finalH}!`,
      "-background", "none",
      "-gravity", "south",
      "-extent", `${cellW}x${cellH}`,
      outPath,
    ],
    { encoding: "utf8" },
  );
  if (cmd.status !== 0) {
    throw new Error(`cell PNG write failed (cell ${winner.attemptIdx} from ${winner.attemptPath}): ${cmd.stderr || cmd.stdout}`);
  }
  return { finalW, finalH };
}

// Build a clean synthetic strip from the picked winners by:
//   - tight-cropping each winner's bbox out of its source attempt
//   - placing each crop into a fixed-width cell with bottom-center
//     anchor and 15% horizontal gutter (so the downstream assembler
//     never trips its source-side clip detection)
//   - horizontally concatenating the 6 cells
async function buildSyntheticStrip(results, outPath) {
  const winners = results.map((r) => r.winner);
  if (winners.some((w) => !w || !w.bucket)) {
    const missing = results.filter((r) => !r.winner || !r.winner.bucket).map((r) => r.band).join(",");
    throw new Error(`bands ${missing}: no pose blob detected in any attempt for this band — either every AI candidate skipped this pose, or two adjacent poses merged into one blob (centroid landed in the neighbouring band). Regenerate the strip OR raise minArea/lower the connected-components threshold.`);
  }
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pick-poses-"));
  try {
    // Output cell dimensions: tall enough for the tallest winner +
    // wide enough for the widest, with 20% horizontal gutter applied
    // symmetrically (so the assembler's source clip check passes).
    // The strip is also padded vertically to a ~3:1 aspect ratio so
    // the downstream assembler's aspect-ratio check stays clean — the
    // assembler's vertical trim step removes the padding for free.
    const maxH = Math.max(...winners.map((w) => w.bucket.bbox.h));
    const maxW = Math.max(...winners.map((w) => w.bucket.bbox.w));
    const gutterX = Math.ceil(maxW * 0.2);
    const cellW = maxW + 2 * gutterX;
    const stripW = cellW * results.length;
    const cellH = Math.max(maxH, Math.ceil(stripW / 3));
    const cellPaths = [];
    for (const r of results) {
      const w = r.winner;
      const b = w.bucket.bbox;
      const cellPath = path.join(tmpDir, `cell-${r.band}.png`);
      const cmd = spawnSync(
        "magick",
        [
          w.attemptPath,
          "-crop", `${b.w}x${b.h}+${b.x}+${b.y}`, "+repage",
          "-background", "none",
          "-gravity", "south",
          "-extent", `${cellW}x${cellH}`,
          cellPath,
        ],
        { encoding: "utf8" },
      );
      if (cmd.status !== 0) throw new Error(`crop band ${r.band} failed: ${cmd.stderr}`);
      cellPaths.push(cellPath);
    }
    const composite = spawnSync(
      "magick",
      [...cellPaths, "+append", "-define", "png:color-type=6", outPath],
      { encoding: "utf8" },
    );
    if (composite.status !== 0) throw new Error(`compose strip failed: ${composite.stderr}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// Build a labelled grid showing every candidate per global cell (rows),
// per attempt (columns). The winner is highlighted with a green
// border; rejected picks (per --rejections) get a red border. Used by
// Phase 2: an AI agent reviews this one image and returns rejections.
async function buildContactSheet({ resultsA, resultsB, rejections, outPath }) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pick-poses-contact-"));
  try {
    const thumbW = 120;
    const thumbH = 120;
    const rows = [...resultsA, ...resultsB];
    const tilePaths = [];
    for (const r of rows) {
      for (const cs of r.allCandidates) {
        const tilePath = path.join(tmpDir, `c${r.globalCell}-a${cs.attemptIdx}.png`);
        let borderColor = "gray";
        const winnerForRow = r.winner;
        if (cs === winnerForRow) borderColor = "lime";
        if (rejections.rejectedCells.has(r.globalCell)) borderColor = "red";
        if (rejections.rejectedPicks.has(`${r.globalCell}-${cs.attemptIdx}`)) borderColor = "red";
        // Grid encodes meaning: row index = globalCell, column index =
        // attemptIdx. Winner = green border, rejected pick = red.
        // (Skipping text annotations — macOS magick lacks a default
        // freetype font and we want zero env setup.)
        if (!cs.bucket) {
          const c = spawnSync(
            "magick",
            [
              "-size", `${thumbW}x${thumbH}`, "xc:#222",
              "-bordercolor", borderColor, "-border", "3",
              tilePath,
            ],
            { encoding: "utf8" },
          );
          if (c.status !== 0) throw new Error(`contact tile ${r.globalCell}-${cs.attemptIdx} failed: ${c.stderr}`);
        } else {
          const b = cs.bucket.bbox;
          const c = spawnSync(
            "magick",
            [
              cs.attemptPath,
              "-crop", `${b.w}x${b.h}+${b.x}+${b.y}`, "+repage",
              "-background", "#222", "-alpha", "remove",
              "-resize", `${thumbW}x${thumbH}`,
              "-gravity", "south", "-extent", `${thumbW}x${thumbH}`,
              "-bordercolor", borderColor, "-border", "3",
              tilePath,
            ],
            { encoding: "utf8" },
          );
          if (c.status !== 0) throw new Error(`contact tile ${r.globalCell}-${cs.attemptIdx} failed: ${c.stderr}`);
        }
        tilePaths.push(tilePath);
      }
    }
    // Build the grid manually with `+append` (horizontal concat per row)
    // then `-append` (vertical concat of rows). Avoids `magick montage`
    // which insists on rendering filename labels via freetype, often
    // missing on stock macOS magick installs.
    const cols = Math.max(...rows.map((r) => r.allCandidates.length));
    const rowImages = [];
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const rowTiles = tilePaths.slice(rowIdx * cols, (rowIdx + 1) * cols);
      const rowPath = path.join(tmpDir, `row-${rowIdx}.png`);
      const rowR = spawnSync(
        "magick",
        [...rowTiles, "+append", "-background", "#111", rowPath],
        { encoding: "utf8" },
      );
      if (rowR.status !== 0) throw new Error(`contact sheet row ${rowIdx} failed: ${rowR.stderr}`);
      rowImages.push(rowPath);
    }
    const stack = spawnSync(
      "magick",
      [...rowImages, "-append", "-background", "#111", outPath],
      { encoding: "utf8" },
    );
    if (stack.status !== 0) throw new Error(`contact sheet stack failed: ${stack.stderr}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function buildReport({ resultsA, resultsB, rejectionsRaw }) {
  const fmtCandidates = (list) => list.map((cs) => ({
    attempt: cs.attemptIdx,
    score: cs.score === -Infinity ? null : Number(cs.score.toFixed(3)),
    bbox: cs.bucket?.bbox ?? null,
    reason: cs.reason ?? undefined,
  }));
  const fmtRow = (r) => ({
    globalCell: r.globalCell,
    band: r.band,
    winnerAttempt: r.winner?.attemptIdx ?? null,
    winnerScore: r.winner && r.winner.score !== -Infinity ? Number(r.winner.score.toFixed(3)) : null,
    medianHW: r.medianHW,
    candidates: fmtCandidates(r.allCandidates),
  });
  return {
    rejections: rejectionsRaw,
    stripA: resultsA.map(fmtRow),
    stripB: resultsB.map(fmtRow),
  };
}

async function main() {
  const flags = parseArgs(process.argv);
  if (!flags["strip-a"] || !flags["strip-b"] || (!flags.out && !flags["cells-out"])) {
    process.stderr.write(
      "Usage: pick-poses --strip-a=p1.png,p2.png --strip-b=q1.png,q2.png\n" +
      "                  (--cells-out=<dir> | --out=<dir>)\n" +
      "                  [--cell-size=WxH] [--cells-per-strip=6] [--contact-sheet=<path>] [--report=<path>] [--rejections=<json>]\n",
    );
    process.exit(2);
  }
  const stripACandidates = flags["strip-a"].split(",").map((s) => s.trim()).filter(Boolean);
  const stripBCandidates = flags["strip-b"].split(",").map((s) => s.trim()).filter(Boolean);
  const cellsPerStrip = Number(flags["cells-per-strip"] || 6);
  const cellSizeStr = flags["cell-size"] || "96x96";
  const cellSizeMatch = cellSizeStr.match(/^(\d+)x(\d+)$/);
  if (!cellSizeMatch) {
    process.stderr.write(`invalid --cell-size: ${cellSizeStr} (expected WxH)\n`);
    process.exit(2);
  }
  const cellW = Number(cellSizeMatch[1]);
  const cellH = Number(cellSizeMatch[2]);
  const cellMode = (flags["cell-mode"] || "heuristic").toLowerCase();
  if (cellMode !== "heuristic" && cellMode !== "deterministic") {
    process.stderr.write(`invalid --cell-mode: ${cellMode} (expected heuristic|deterministic)\n`);
    process.exit(2);
  }

  let rejectionsRaw = { rejections: [] };
  if (flags.rejections) {
    rejectionsRaw = JSON.parse(await readFile(flags.rejections, "utf8"));
  }
  const rejections = parseRejections(rejectionsRaw);

  const resultsA = await processStripGroup({
    candidatePaths: stripACandidates,
    cellsPerStrip,
    cellOffset: 0,
    rejections,
    cellMode,
  });
  const resultsB = await processStripGroup({
    candidatePaths: stripBCandidates,
    cellsPerStrip,
    cellOffset: cellsPerStrip,
    rejections,
    cellMode,
  });

  // Cross-strip shared height scale: the MEDIAN pose height across both
  // strips reaches 92% of cell height; shorter poses (e.g. death-lying)
  // scale proportionally smaller, taller poses get per-cell shrink-fit
  // in writeCellPng. Median (not max) so a single broken cell with a
  // bbox.h spanning the entire strip (contour-detection failure — stray
  // pixels at the strip's top/bottom extending the bbox vertically)
  // cannot poison the scale anchor for every other cell. Fireshaper
  // 2026-05-20: one such broken cell with h=724 (full strip) made every
  // other pose scale to ~12% — produced 35px-tall standing wizards in a
  // 96px cell. Median + 2× outlier filter blocks that class entirely.
  const allValidWinners = [...resultsA, ...resultsB]
    .map((r) => r.winner)
    .filter((w) => w && w.bucket);
  if (allValidWinners.length === 0) {
    throw new Error("no valid winners across both strip groups — every band came up empty");
  }
  const sharedTargetH = Math.max(1, Math.floor(cellH * 0.92));
  const sortedAll = allValidWinners.map((w) => w.bucket.bbox.h).sort((a, b) => a - b);
  const medianAll = sortedAll[Math.floor(sortedAll.length / 2)];
  // Outlier filter: bbox.h > 2× median is almost certainly a contour-
  // detection failure (genuine pose variance maxes out around 4×
  // standing-vs-lying). Such cells are still rendered (writeCellPng
  // below) — only their bbox is excluded from the scale-anchor pool.
  const anchorPool = allValidWinners.filter((w) => w.bucket.bbox.h <= medianAll * 2);
  const excludedOutliers = allValidWinners.length - anchorPool.length;
  const anchorHeights = anchorPool.map((w) => w.bucket.bbox.h).sort((a, b) => a - b);
  const anchorMedianH = anchorHeights[Math.floor(anchorHeights.length / 2)] || 1;
  const sharedScale = sharedTargetH / anchorMedianH;
  if (excludedOutliers > 0) {
    // stdout (matches the per-cell width-fit [INFO] below at line ~617).
    // assets.mjs forwards pick-poses stdout but drops stderr on success
    // — a stderr write here gets eaten silently when invoked via the
    // assembler.
    process.stdout.write(
      `[INFO] pick-poses excluded ${excludedOutliers} winner(s) with bbox.h > 2× median (${medianAll}) ` +
      `from the scale-anchor pool — they're still rendered (per-cell shrink-fit) but did not influence sharedScale\n`,
    );
  }

  if (flags["cells-out"]) {
    await mkdir(flags["cells-out"], { recursive: true });
    let widthFitted = 0;
    for (const r of [...resultsA, ...resultsB]) {
      if (!r.winner || !r.winner.bucket) {
        throw new Error(`band ${r.globalCell}: no winner — all attempts produced empty buckets for this cell`);
      }
      const cellPath = path.join(flags["cells-out"], `cell-${r.globalCell}.png`);
      const w = r.winner;
      const scaledWBefore = w.bucket.bbox.w * sharedScale;
      const { finalW, finalH } = await writeCellPng(w, sharedScale, cellW, cellH, cellPath);
      if (scaledWBefore > cellW - 4) widthFitted += 1;
      // Annotate the winner with the actual rendered dimensions for the report.
      w.renderedW = finalW;
      w.renderedH = finalH;
    }
    process.stdout.write(`pick-poses: wrote 12 cell PNGs (${cellW}x${cellH}) to ${flags["cells-out"]}\n`);
    if (widthFitted > 0) {
      process.stdout.write(
        `[INFO] ${widthFitted} cell(s) were per-cell width-fit (source pose wider than the cell at shared scale; ` +
        `that cell shrunk in aspect to fit while others stayed at full shared scale)\n`,
      );
    }
  }

  if (flags.out) {
    await mkdir(flags.out, { recursive: true });
    const outA = path.join(flags.out, "strip-A-best.png");
    const outB = path.join(flags.out, "strip-B-best.png");
    await buildSyntheticStrip(resultsA, outA);
    await buildSyntheticStrip(resultsB, outB);
    process.stdout.write(`pick-poses: wrote ${outA}\n`);
    process.stdout.write(`pick-poses: wrote ${outB}\n`);
  }

  if (flags["contact-sheet"]) {
    await mkdir(path.dirname(flags["contact-sheet"]), { recursive: true });
    await buildContactSheet({ resultsA, resultsB, rejections, outPath: flags["contact-sheet"] });
  }
  if (flags.report) {
    await mkdir(path.dirname(flags.report), { recursive: true });
    await writeFile(flags.report, JSON.stringify(buildReport({ resultsA, resultsB, rejectionsRaw }), null, 2));
  }

  if (flags["contact-sheet"]) process.stdout.write(`pick-poses: wrote ${flags["contact-sheet"]}\n`);
  if (flags.report) process.stdout.write(`pick-poses: wrote ${flags.report}\n`);

  const edgeTouching = [...resultsA, ...resultsB].filter(
    (r) => r.winner && r.winner.reason === "touches-band-edge",
  );
  if (edgeTouching.length > 0) {
    process.stdout.write(
      `\n[INFO] ${edgeTouching.length} cell(s) had edge-touching source poses; ` +
      `picked the best available and the synthetic strip adds 20% gutter ` +
      `(no regen needed): ${edgeTouching.map((r) => r.globalCell).join(", ")}\n`,
    );
  }
}

main().catch((err) => {
  process.stderr.write(`pick-poses failed: ${err.message}\n`);
  process.exit(1);
});
