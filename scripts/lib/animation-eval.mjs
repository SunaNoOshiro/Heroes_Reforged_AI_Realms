// Pure heuristics for animation-coherence evaluation. Operates on raw
// alpha-channel byte buffers (extracted via magick `gray:-` output)
// rather than file paths, so each heuristic is unit-testable with
// hand-crafted buffers and no magick subprocess.
//
// All heuristics return structured diagnostic data — never strings —
// so the QC loop and the eval-animation CLI can aggregate, emit JSON,
// and make programmatic decisions.

import { spawnSync } from "node:child_process";

// Default alpha threshold (out of 255) above which a pixel is "opaque"
// for heuristic purposes. 32 is generous enough to ignore anti-aliased
// edges + chroma-key residue, strict enough to count actual silhouette.
export const DEFAULT_ALPHA_THRESHOLD = 32;

// Extract the alpha channel of a PNG as a raw byte buffer (length = w*h).
// Caller passes `magick` path or assumes it's on PATH. Used by the CLI
// to feed pixel data into the heuristic functions.
export function extractAlphaBuffer(filePath) {
  const out = spawnSync(
    "magick",
    [filePath, "-channel", "A", "-separate", "+channel", "-depth", "8", "gray:-"],
    { encoding: "buffer", maxBuffer: 1024 * 1024 * 64 },
  );
  if (out.status !== 0) return null;
  // Caller is responsible for knowing dimensions; we just return the byte stream.
  return out.stdout;
}

// Detect facing direction by finding the topmost opaque pixel's
// x-position relative to the cell width. For most quadrupeds and
// humanoids, the HEAD reaches the highest point of the silhouette;
// its x-position therefore identifies the facing side. If topmost-x
// is in the left 40% of the cell → facing left (head is on the
// left side, looking left). > 60% → facing right. In-between is
// ambiguous (e.g. perfectly head-up pose).
export function detectFacing(alphaBuffer, w, h, threshold = DEFAULT_ALPHA_THRESHOLD) {
  let topY = -1;
  let topX = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (alphaBuffer[y * w + x] > threshold) {
        topY = y;
        topX = x;
        break;
      }
    }
    if (topY >= 0) break;
  }
  if (topX < 0) return { facing: "empty", topX: null, topY: null, ratio: null };
  const ratio = topX / w;
  let facing = "ambiguous";
  if (ratio < 0.4) facing = "left";
  else if (ratio > 0.6) facing = "right";
  return { facing, topX, topY, ratio };
}

// Walk-cycle alternation check (locomotion group only). For each pair
// of consecutive cells, compute the % of pixels in the BOTTOM 30 % of
// the cell (limb region) whose binary opacity differs between the two
// cells. If two consecutive frames have less than `threshold` (default
// 5 % of the bottom-area pixel count) differing, the limbs look frozen
// between frames. Frame-difference is a more robust signal than the
// centroid-of-mass which can stay constant even when legs move
// symmetrically (e.g. left leg forward → right leg forward keeps the
// centroid at the body center).
export function detectWalkAlternation(cellAlphaBuffers, cellW, cellH, threshold = 0.05) {
  const bottomStart = Math.floor(cellH * 0.7);
  const bottomArea = Math.max(1, cellW * (cellH - bottomStart));
  const differences = [];
  for (let i = 1; i < cellAlphaBuffers.length; i += 1) {
    const a = cellAlphaBuffers[i - 1];
    const b = cellAlphaBuffers[i];
    let diff = 0;
    for (let y = bottomStart; y < cellH; y += 1) {
      for (let x = 0; x < cellW; x += 1) {
        const va = a[y * cellW + x] > DEFAULT_ALPHA_THRESHOLD ? 1 : 0;
        const vb = b[y * cellW + x] > DEFAULT_ALPHA_THRESHOLD ? 1 : 0;
        if (va !== vb) diff += 1;
      }
    }
    differences.push({ pair: [i - 1, i], diff, ratio: diff / bottomArea });
  }
  const frozen = differences.filter((d) => d.ratio < threshold);
  return { differences, frozen, threshold };
}

// Attack-progression check (combat group only). Track the FURTHEST
// reach of the silhouette in the facing direction across the 3 cells
// (windup → contact → recover). The "contact" cell (index 1) must
// be the peak — windup and recover are both shorter. Detects strikes
// that don't extend forward, or that go backward through the sequence.
export function detectAttackProgression(cellAlphaBuffers, cellW, cellH, facing = "right") {
  const reach = [];
  for (const buf of cellAlphaBuffers) {
    let maxX = -1;
    let minX = cellW;
    for (let y = 0; y < cellH; y += 1) {
      for (let x = 0; x < cellW; x += 1) {
        if (buf[y * cellW + x] > DEFAULT_ALPHA_THRESHOLD) {
          if (x > maxX) maxX = x;
          if (x < minX) minX = x;
        }
      }
    }
    if (maxX < 0) {
      reach.push(null);
      continue;
    }
    reach.push(facing === "left" ? cellW - minX : maxX);
  }
  if (reach.length !== 3 || reach.some((r) => r == null)) {
    return { reach, valid: false, reason: "incomplete reach data" };
  }
  const [windup, contact, recover] = reach;
  const peakOk = contact >= windup && contact >= recover;
  return { reach, valid: peakOk, windup, contact, recover, peakOk };
}

// Pose anatomy variance across the cells of a group. Reports the
// spread of bbox aspect ratios and silhouette areas. Large spread on
// either axis means "these poses don't look like the same creature";
// validate-group-bbox.mjs already flags raw bbox-height spread, this
// adds aspect + area as complementary signals.
export function computeAnatomyVariance(cellBboxes, cellAreas) {
  if (cellBboxes.length === 0 || cellAreas.length === 0) {
    return { aspectSpread: 0, areaSpread: 0, aspects: [], areas: cellAreas };
  }
  // Cells may have null bboxes (empty or unreadable). Treat null as 0
  // aspect so the math doesn't crash; spread computations ignore zeros
  // via the `> 0` guards on min.
  const aspects = cellBboxes.map((b) => (b && b.h > 0 ? b.w / b.h : 0));
  const validAspects = aspects.filter((a) => a > 0);
  const validAreas = cellAreas.filter((a) => a > 0);
  const aspectMin = validAspects.length > 0 ? Math.min(...validAspects) : 0;
  const aspectMax = validAspects.length > 0 ? Math.max(...validAspects) : 0;
  const areaMin = validAreas.length > 0 ? Math.min(...validAreas) : 0;
  const areaMax = validAreas.length > 0 ? Math.max(...validAreas) : 0;
  return {
    aspects,
    areas: cellAreas,
    aspectSpread: aspectMin > 0 ? (aspectMax - aspectMin) / aspectMin : 0,
    areaSpread: areaMin > 0 ? (areaMax - areaMin) / areaMin : 0,
  };
}

// Count opaque pixels in a single cell's alpha buffer (silhouette area).
export function countOpaquePixels(buffer, threshold = DEFAULT_ALPHA_THRESHOLD) {
  let n = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] > threshold) n += 1;
  }
  return n;
}

// Slice a strip's full alpha buffer into per-cell buffers. Returns an
// array of `cells` buffers, each `cellW * cellH` bytes long.
export function sliceCellAlphas(stripBuffer, stripW, stripH, cells) {
  if (stripBuffer.length !== stripW * stripH) return null;
  const cellW = Math.floor(stripW / cells);
  const result = [];
  for (let c = 0; c < cells; c += 1) {
    const buf = Buffer.alloc(cellW * stripH);
    const xOff = c * cellW;
    for (let y = 0; y < stripH; y += 1) {
      for (let x = 0; x < cellW; x += 1) {
        buf[y * cellW + x] = stripBuffer[y * stripW + (xOff + x)];
      }
    }
    result.push(buf);
  }
  return result;
}

// Group-level evaluator. Runs the appropriate heuristics for `groupName`
// and aggregates into a single diagnostic + recommendation list.
// `facing` (optional) is the operator-pinned facing; when omitted, the
// evaluator infers per-cell facing and flags mismatches against the
// majority.
export function evaluateGroup({
  groupName,
  cellAlphaBuffers,
  cellBboxes,
  cellW,
  cellH,
  facing,
}) {
  const cells = cellAlphaBuffers.map((buf, i) => {
    const fac = detectFacing(buf, cellW, cellH);
    return {
      index: i,
      facing: fac,
      bbox: cellBboxes[i] ?? null,
      area: countOpaquePixels(buf),
    };
  });

  const flags = [];
  const recommendations = [];

  // Direction consistency: if no `facing` pinned, use the majority of
  // non-ambiguous cells as the expected direction.
  let expectedFacing = facing;
  if (!expectedFacing) {
    const counts = { left: 0, right: 0 };
    for (const c of cells) {
      if (c.facing.facing === "left" || c.facing.facing === "right") counts[c.facing.facing] += 1;
    }
    if (counts.left === 0 && counts.right === 0) expectedFacing = null;
    else expectedFacing = counts.left >= counts.right ? "left" : "right";
  }
  if (expectedFacing) {
    for (const c of cells) {
      if (c.facing.facing === expectedFacing) continue;
      if (c.facing.facing === "ambiguous" || c.facing.facing === "empty") continue;
      flags.push(`cell ${c.index}: facing=${c.facing.facing}; expected ${expectedFacing}`);
      recommendations.push({ action: "flip", target: c.index, reason: `direction mismatch (cell faces ${c.facing.facing}, group majority faces ${expectedFacing})` });
    }
  }

  // Walk-cycle alternation: locomotion group only.
  if (groupName === "locomotion") {
    const walk = detectWalkAlternation(cellAlphaBuffers, cellW, cellH);
    if (walk.frozen.length > 0) {
      for (const f of walk.frozen) {
        flags.push(`locomotion cells ${f.pair[0]}-${f.pair[1]}: limb pixels changed ${(f.ratio * 100).toFixed(1)}% < ${(walk.threshold * 100).toFixed(0)}% threshold (limbs frozen)`);
        recommendations.push({ action: "regen", target: groupName, reason: `walk cycle frozen between cells ${f.pair[0]} and ${f.pair[1]}` });
      }
    }
  }

  // Attack progression: combat group only.
  if (groupName === "combat" && cells.length === 3) {
    const atk = detectAttackProgression(cellAlphaBuffers, cellW, cellH, expectedFacing ?? "right");
    if (atk.valid === false) {
      flags.push(`combat: attack progression invalid (reach=${atk.reach.join("/")}); contact should be peak`);
      recommendations.push({ action: "regen", target: groupName, reason: "attack contact frame does not show maximum reach" });
    }
  }

  // Anatomy variance: every group.
  const variance = computeAnatomyVariance(cellBboxes, cells.map((c) => c.area));
  const anatomyFlags = [];
  if (variance.aspectSpread > 0.6) {
    anatomyFlags.push(`aspect spread ${(variance.aspectSpread * 100).toFixed(0)}% > 60%`);
  }
  if (variance.areaSpread > 0.6) {
    anatomyFlags.push(`silhouette-area spread ${(variance.areaSpread * 100).toFixed(0)}% > 60%`);
  }
  if (anatomyFlags.length > 0) {
    flags.push(`${groupName}: ${anatomyFlags.join(", ")} (poses look like different creatures)`);
    recommendations.push({ action: "regen", target: groupName, reason: `pose anatomy spread too high (${anatomyFlags.join("; ")})` });
  }

  return {
    groupName,
    expectedFacing,
    cells,
    variance,
    flags,
    recommendations,
  };
}
