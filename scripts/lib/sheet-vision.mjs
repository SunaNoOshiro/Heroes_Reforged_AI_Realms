// Vision-LLM sheet evaluator. Builds a prompt for Codex describing an
// already-assembled sprite sheet, spawns `codex exec` with the sheet
// image, parses the response into a list of QC actions consumable by
// the QC loop's applyAction handler.
//
// Pure helpers (buildSheetEvalPrompt, parseSheetEvalResponse,
// heuristicSheetActions, computeSheetBaselines) are exported separately
// from the I/O wrapper (evalSheetWithCodex) so the prompt-build,
// response-parse, and fallback paths can be unit-tested without
// spawning a Codex session.
//
// Action shape mirrors the existing QC-loop applyAction contract plus
// one new type:
//   { type: "flip",     cell: <int>,    reason }
//   { type: "rescale",  cell: <int>,    relative_size: <number>, reason }
//   { type: "override", cell: <int>,    target_fill?, padding_px?, direction?, reason }
//
// `rescale` is the action the vision model produces when a cell's
// visible body size diverges from its row peers. relative_size is the
// multiplier on the cell's CURRENT effective target_fill (so 0.55 means
// "make this cell 55% of its current visible size"); the QC loop's
// rescale handler reads the current effective target_fill from the
// manifest, multiplies, clamps to (0, 1.5], writes the new value.

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { repoRoot } from "./repo-utils.mjs";

// `regen` joins the action set on 2026-05-26 so the vision LLM can
// flag cells whose POSE — not just size — is wrong for the animation
// phase. A wrong-pose cell (e.g. locomotion passing pose that doesn't
// fit the stride sequence) can't be fixed by target_fill rescale; it
// needs a fresh image_gen call inside a codex session. The driver
// surfaces `regen` actions as STUCK log lines for the operator instead
// of trying to apply them in-process.
export const KNOWN_SHEET_ACTION_TYPES = new Set(["flip", "rescale", "override", "regen"]);

// Default outlier-detection bounds used by both the prompt builder
// (highlighting outliers to the vision LLM) and the deterministic
// heuristic (generating rescale actions). Centralized so the two stay
// in lockstep.
//
// 2026-05-26 rewrite: the per-group heuristic now uses SILHOUETTE AREA
// (opaque-pixel count) as the primary character-scale signal — bbox
// W/H is kept ONLY for cell-overflow detection. Anatomy mismatches
// are reported (aspect ratio + variance) to the LLM but NOT flagged
// as outliers by the heuristic (anatomy judgement is the LLM's job).
const DEFAULT_BASELINE_OPTIONS = {
  // AREA-based size check (secondary signal). Silhouette area is one
  // character-scale proxy, but extended sword tips / bowstrings inflate
  // area without changing the perceived character size — so it over-
  // fires by itself. Kept for catastrophic cases (cell area < 65% of
  // group median = wolf was rendered tiny).
  //
  // smallAreaRatio: cell flagged if area < this × group median area.
  // largeAreaRatio: cell flagged if area > this × group median area.
  // 0.65 / 1.50 allows ±35-50 % pose variance in silhouette area
  // within a phase.
  smallAreaRatio: 0.65,
  largeAreaRatio: 1.50,
  // BODY-HEIGHT-based size check (primary signal). bodyBbox.h is the
  // bbox AFTER eroding thin extensions (sword blades, extended limbs).
  // It's the closest geometric proxy to "perceived character height"
  // and is what humans notice when comparing cells in a row.
  //
  // Phase-aware bounds: idle is tight (all 3 standing poses should
  // look similar). locomotion / combat are looser (passing pose is
  // naturally lower; strike pose lower than windup/recover). death is
  // very loose (progressive collapse → lying flat).
  //
  // A cell is flagged small-body-h or large-body-h when
  // cell.bodyBbox.h / group.medianBodyH lands outside [lo, hi] for
  // that phase.
  bodyHeightBoundsByPhase: {
    idle:       { lo: 0.90, hi: 1.12 },
    locomotion: { lo: 0.78, hi: 1.30 },
    combat:     { lo: 0.70, hi: 1.40 },
    // Death has the widest legitimate variance: standing recoil →
    // falling → lying flat is a 4:1 body-h ratio on a side-on creature
    // (lying flat compresses body-h to ~25-35% of standing). Tight
    // bounds here false-fire on legitimate progressive collapse, so
    // we keep it loose and let the LLM's animation-flow pass judge
    // whether the collapse looks right.
    death:      { lo: 0.25, hi: 1.70 },
    // Anything not in the table (legacy / non-standard groups) gets a
    // moderate default. The single "sheet" bucket used by legacy test
    // fixtures also lands here.
    default:    { lo: 0.80, hi: 1.25 },
  },
  // HARD constraint: a cell is flagged "overflow" if the bbox extends
  // past this fraction of the cell dim on either axis. Overflowing
  // cells get a forced shrink that bypasses damping (the cell must
  // physically fit — slicing at cell boundaries clips silhouettes).
  overflowRatio: 0.92,
  // Clamp range for the heuristic's rescale factor.
  minRescale: 0.3,
  maxRescale: 1.8,
  // Damping factor on the recommended rescale (newFactor = 1 +
  // dampingFactor × (rawFactor - 1)). 1.0 = no damping. 0.6 means a
  // 1.5× recommendation lands as 1.3× — converges over rounds without
  // overshooting on a single application. Overflow shrinks bypass
  // damping (hard constraint).
  dampingFactor: 0.6,
  // Tiny bbox heights are chroma-key residue / anti-aliasing artifacts
  // (not a real pose). Skip them entirely. Default: max(8, 10% of cellH).
  minMeaningfulHeight: null,
};

// Cache path for the codex CLI's image-input capability probe. Cache
// content is a small JSON: { capability, codexVersion, probedAt }.
// Including the codex version means a codex upgrade naturally
// invalidates the cache.
const CODEX_VISION_CAP_CACHE = path.join(repoRoot, ".tmp", ".codex-vision-cap");

// Compute per-group baseline medians + per-cell outlier flags from the
// post-assembly bbox measurements. This is the SINGLE source of truth
// for "is this cell out of line with its peers" — both the prompt
// builder and the deterministic heuristic call it so they reach the
// same verdict on what counts as an outlier.
//
// Inputs:
//   cells:        painted_cells template entries (need at least .index and .group).
//                 When .group is missing, all cells fall into a single "sheet" group
//                 (legacy behaviour for ad-hoc test fixtures).
//   measurements: per-cell bbox measurements (post-assembly).
//   sheetDims:    optional { cellW, cellH } — required to detect cell-overflow.
//   options:      override the defaults in DEFAULT_BASELINE_OPTIONS.
//
// Output:
//   {
//     groups: {
//       <groupName>: { cells: [idx,…], medianW, medianH, count }
//     },
//     cells: [
//       {
//         index, group, bbox: {w,h,x,y}|null,
//         deltaW, deltaH,            // signed % deviation from group median
//         overflowW, overflowH,      // bool: bbox.w/cellW > overflowRatio
//         outlier: boolean,
//         outlierReasons: [string]   // ["small-area","large-area","overflow-w","overflow-h"]
//       },
//       …
//     ],
//     options
//   }
//
// "Median" is the literal median over the group's cells (for 3-per-group
// it's the middle value — naturally outlier-robust). Cells with no
// bbox (or below minMeaningfulHeight) are excluded from the median
// calculation but still listed in cells[] for completeness.
export function computeSheetBaselines({ cells, measurements, sheetDims, options = {} }) {
  if (!Array.isArray(cells)) throw new Error("computeSheetBaselines: cells must be an array");
  if (!Array.isArray(measurements)) throw new Error("computeSheetBaselines: measurements must be an array");
  const opts = { ...DEFAULT_BASELINE_OPTIONS, ...options };
  const cellH = sheetDims?.cellH ?? null;
  const cellW = sheetDims?.cellW ?? null;
  const minH = opts.minMeaningfulHeight ?? (cellH ? Math.max(8, Math.floor(cellH * 0.10)) : 8);

  const measureByIndex = new Map(measurements.map((m) => [m.index, m]));
  // Group cells. Missing group → single "sheet" bucket.
  const byGroup = new Map();
  const enriched = cells.map((c) => {
    const m = measureByIndex.get(c.index);
    const bbox = m?.bbox ?? null;
    const bodyBbox = m?.bodyBbox ?? null;
    const groupKey = c.group ?? "sheet";
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, []);
    byGroup.get(groupKey).push({ cell: c, measurement: m, bbox, bodyBbox });
    return { cell: c, measurement: m, bbox, bodyBbox, group: groupKey };
  });

  // Per-group medians from cells with a usable bbox.
  const groups = {};
  for (const [groupKey, items] of byGroup.entries()) {
    const usable = items.filter((it) => it.bbox && it.bbox.h >= minH);
    const ws = usable.map((it) => it.bbox.w).sort((a, b) => a - b);
    const hs = usable.map((it) => it.bbox.h).sort((a, b) => a - b);
    const medianOf = (arr) => {
      if (arr.length === 0) return null;
      const mid = Math.floor(arr.length / 2);
      return arr.length % 2 === 0 ? (arr[mid - 1] + arr[mid]) / 2 : arr[mid];
    };
    const aspects = usable.map((it) => it.bbox.w / it.bbox.h).sort((a, b) => a - b);
    // Silhouette area = opaque pixel count. Used for catastrophic
    // small-wolf detection (area < 65% of group median = AI rendered
    // the character much too small).
    const areas = usable
      .filter((it) => Number.isFinite(it.measurement?.area) && it.measurement.area > 0)
      .map((it) => it.measurement.area)
      .sort((a, b) => a - b);
    // BODY-CORE bbox: trim AFTER erosion (peels off thin extensions
    // like extended swords/bows). bodyBbox.h is the primary "perceived
    // character height" signal — what humans actually notice when
    // comparing cells in a row.
    const usableBody = items.filter((it) => it.bodyBbox && it.bodyBbox.h >= Math.max(4, Math.floor(minH / 2)));
    const bodyHs = usableBody.map((it) => it.bodyBbox.h).sort((a, b) => a - b);
    const bodyWs = usableBody.map((it) => it.bodyBbox.w).sort((a, b) => a - b);
    // Coefficient of variation on aspects — reported to LLM, not used
    // by heuristic (anatomy judgement is the LLM's job).
    const aspectMean = aspects.length > 0 ? aspects.reduce((s, v) => s + v, 0) / aspects.length : 0;
    const aspectVariance = aspectMean > 0 && aspects.length > 1
      ? Math.sqrt(aspects.reduce((s, v) => s + (v - aspectMean) ** 2, 0) / aspects.length) / aspectMean
      : 0;
    groups[groupKey] = {
      cells: items.map((it) => it.cell.index),
      medianW: medianOf(ws),
      medianH: medianOf(hs),
      maxW: ws.length > 0 ? ws[ws.length - 1] : null,
      maxH: hs.length > 0 ? hs[hs.length - 1] : null,
      // Aspect-ratio median (w/h) — the anatomy anchor. Cells whose
      // aspect deviates from this AND whose group has low aspect
      // variance get flagged as anatomy mismatches.
      medianAspect: medianOf(aspects),
      aspectVariance,
      // AREA stats: median (target for rescale) + max.
      medianArea: areas.length > 0 ? medianOf(areas) : null,
      maxArea: areas.length > 0 ? areas[areas.length - 1] : null,
      // BODY-EXTENT stats: primary character-scale signal. medianBodyH
      // is the target for height-based rescale.
      medianBodyH: bodyHs.length > 0 ? medianOf(bodyHs) : null,
      medianBodyW: bodyWs.length > 0 ? medianOf(bodyWs) : null,
      bodyCount: usableBody.length,
      count: usable.length,
    };
  }

  // Phase-aware body-height bounds. The .default entry catches any
  // group not explicitly listed (legacy ad-hoc fixtures land here).
  const phaseBounds = opts.bodyHeightBoundsByPhase ?? {};
  const defaultBounds = phaseBounds.default ?? { lo: 0.80, hi: 1.25 };
  const boundsFor = (groupKey) => phaseBounds[groupKey] ?? defaultBounds;

  // Annotate each cell with deltas + outlier reasons.
  const out = enriched.map(({ cell, measurement, bbox, bodyBbox, group }) => {
    const g = groups[group];
    const reasons = [];
    let deltaW = null;
    let deltaH = null;
    let deltaBodyH = null;
    let overflowW = false;
    let overflowH = false;
    // Cells with a tiny bbox (likely chroma residue / antialiasing
    // noise, not a real pose) are skipped for outlier flagging.
    // Computing a 70× rescale on a 1-pixel residue would just amplify
    // noise. The cell is still listed for completeness, with no
    // outlier reasons.
    const tooSmallToFlag = bbox ? bbox.h < minH : true;
    if (bbox && !tooSmallToFlag) {
      // PRIMARY size check: BODY-HEIGHT (bodyBbox.h, post-erosion).
      // Tracks "perceived character height" without being thrown off
      // by extended sword/bow tips or limb extensions. Phase-aware
      // bounds: idle is tight (3 standing poses should match), death
      // is loose (progressive collapse).
      if (g && g.medianBodyH && bodyBbox && bodyBbox.h > 0) {
        const r = bodyBbox.h / g.medianBodyH;
        deltaBodyH = Number((r - 1).toFixed(3));
        const bounds = boundsFor(group);
        if (r < bounds.lo) reasons.push("small-body-h");
        else if (r > bounds.hi) reasons.push("large-body-h");
      }
      // SECONDARY check: silhouette AREA. Catches catastrophic small-
      // wolf renders (cell area < 65% of group median) that body-h
      // might miss when the AI compressed both width and height
      // proportionally.
      const cellArea = measurement?.area;
      if (g && g.medianArea && Number.isFinite(cellArea) && cellArea > 0) {
        const r = cellArea / g.medianArea;
        if (r < opts.smallAreaRatio && !reasons.includes("small-body-h")) reasons.push("small-area");
        else if (r > opts.largeAreaRatio && !reasons.includes("large-body-h")) reasons.push("large-area");
      }
      // Bbox W/H deltas are KEPT for diagnostic + cell-overflow checks,
      // but no longer the primary size signal. The old smallRatio /
      // largeRatio / peerMinRatio paths are removed — they conflated
      // pose shape with character scale and caused the
      // oscillation / over-flagging the area check now fixes.
      if (g && g.medianW) {
        deltaW = Number((bbox.w / g.medianW - 1).toFixed(3));
      }
      if (g && g.medianH) {
        deltaH = Number((bbox.h / g.medianH - 1).toFixed(3));
      }
      // Cell-overflow (HARD constraint): the silhouette must fit inside
      // the cell physically (or --responsive-cell grows the cell to
      // accommodate). Triggers a forced shrink that bypasses damping.
      if (cellW && bbox.w / cellW > opts.overflowRatio) {
        overflowW = true;
        if (!reasons.includes("overflow-w")) reasons.push("overflow-w");
      }
      if (cellH && bbox.h / cellH > opts.overflowRatio) {
        overflowH = true;
        if (!reasons.includes("overflow-h")) reasons.push("overflow-h");
      }
      // Aspect-ratio is REPORTED (deltaAspect for debug + LLM prompt
      // input) but NOT used as a heuristic outlier signal. Anatomy
      // judgement ("does this cell's body proportion match peers?")
      // requires visual judgement — the LLM does this in the prompt
      // with phase-specific guidance.
    }
    return {
      index: cell.index,
      group,
      row: measurement?.row ?? null,
      col: measurement?.col ?? null,
      bbox: bbox ? { ...bbox } : null,
      bodyBbox: bodyBbox ? { ...bodyBbox } : null,
      deltaW,
      deltaH,
      deltaBodyH,
      overflowW,
      overflowH,
      outlier: reasons.length > 0,
      outlierReasons: reasons,
    };
  });

  return { groups, cells: out, options: opts };
}

// Build the strict-JSON prompt sent to Codex for sheet evaluation.
// `cells` is the painted_cells template (each item has index, group,
// intent, ai_pose_directive). `measurements` is the matching per-cell
// post-assembly bbox array (each item has index, bbox: {w, h}, row,
// col). `sheetPath` is the absolute path to the assembled sheet PNG.
// `sheetDims` is { w, h, cellW, cellH }.
//
// The prompt now embeds pre-computed per-group baseline medians + per-
// cell delta percentages + outlier flags so the vision LLM is not
// asked to do precise visual size estimation (it's bad at it). The
// numbers ARE the ground truth; the LLM's job is to confirm facing
// + return the recommended action per outlier.
//
// The returned string is the EXACT prompt body — caller passes it to
// `codex exec` as stdin.
export function buildSheetEvalPrompt({ assetId, cells, measurements, sheetPath, sheetDims, role, baselineOptions = {} }) {
  if (!assetId) throw new Error("buildSheetEvalPrompt: assetId is required");
  if (!Array.isArray(cells) || cells.length === 0) {
    throw new Error("buildSheetEvalPrompt: cells must be a non-empty array");
  }
  if (!Array.isArray(measurements)) {
    throw new Error("buildSheetEvalPrompt: measurements must be an array");
  }
  if (!sheetPath) throw new Error("buildSheetEvalPrompt: sheetPath is required");
  if (!sheetDims?.w || !sheetDims?.h || !sheetDims?.cellW || !sheetDims?.cellH) {
    throw new Error("buildSheetEvalPrompt: sheetDims must include w, h, cellW, cellH");
  }
  const baseline = computeSheetBaselines({ cells, measurements, sheetDims, options: baselineOptions });
  const measureByIndex = new Map(measurements.map((m) => [m.index, m]));
  const baselineByIndex = new Map(baseline.cells.map((b) => [b.index, b]));

  const fmtPct = (n) => {
    if (n == null) return "n/a";
    const v = (n * 100);
    const s = v >= 0 ? "+" : "";
    return `${s}${v.toFixed(0)}%`;
  };

  // Group baselines block — INCLUDES median body-bbox (primary
  // character-scale signal: bbox AFTER eroding thin extensions),
  // median full bbox (for aspect comparison), median area, median
  // aspect.
  const groupLines = Object.entries(baseline.groups).map(([key, g]) => {
    const cellsList = g.cells.join(",");
    const median = (g.medianW != null && g.medianH != null)
      ? `${g.medianW.toFixed(0)}×${g.medianH.toFixed(0)}`
      : "(insufficient data)";
    const body = (g.medianBodyW != null && g.medianBodyH != null)
      ? `median body-bbox ${g.medianBodyW.toFixed(0)}×${g.medianBodyH.toFixed(0)}`
      : "median body-bbox n/a";
    const area = g.medianArea != null ? `median area ${g.medianArea.toFixed(0)}px` : "median area n/a";
    const aspect = g.medianAspect != null ? `median aspect ${g.medianAspect.toFixed(2)}` : "median aspect n/a";
    return `  ${key.padEnd(11)} cells=[${cellsList}]   median bbox = ${median}   ${body}   ${area}   ${aspect}   (over ${g.count} cells)`;
  }).join("\n");

  const cellLines = cells.map((c) => {
    const m = measureByIndex.get(c.index);
    const b = baselineByIndex.get(c.index);
    const bbox = m?.bbox ? `${m.bbox.w}×${m.bbox.h}` : "?";
    const bodyBox = m?.bodyBbox ? `${m.bodyBbox.w}×${m.bodyBbox.h}` : "?";
    const rowCol = m ? `row=${m.row} col=${m.col}` : "row=? col=?";
    const area = m?.area != null ? `${m.area}px` : "n/a";
    const g = baseline.groups[c.group];
    const areaRatio = m?.area && g?.medianArea ? `(${(m.area / g.medianArea * 100).toFixed(0)}% of ${c.group} median)` : "";
    const bodyHRatio = m?.bodyBbox && g?.medianBodyH
      ? `(${(m.bodyBbox.h / g.medianBodyH * 100).toFixed(0)}% of ${c.group} median body-h)`
      : "";
    const aspect = m?.bbox && m.bbox.h > 0 ? (m.bbox.w / m.bbox.h).toFixed(2) : "?";
    const aspectVs = g?.medianAspect ? `(group median ${g.medianAspect.toFixed(2)})` : "";
    const bodyAspect = m?.bodyBbox && m.bodyBbox.h > 0 ? (m.bodyBbox.w / m.bodyBbox.h).toFixed(2) : "?";
    const overflowParts = [];
    if (b?.overflowW) overflowParts.push(`w ${m.bbox.w}/${sheetDims.cellW}px (${(m.bbox.w / sheetDims.cellW * 100).toFixed(0)}% of cell)`);
    if (b?.overflowH) overflowParts.push(`h ${m.bbox.h}/${sheetDims.cellH}px (${(m.bbox.h / sheetDims.cellH * 100).toFixed(0)}% of cell)`);
    const overflow = overflowParts.length ? overflowParts.join(", ") : "none";
    const outlierTag = b?.outlier
      ? `**OUTLIER** (${b.outlierReasons.join(", ")})`
      : "ok";
    return [
      `  cell ${c.index} (${c.group}, ${rowCol}):`,
      `    full bbox: ${bbox}   aspect: ${aspect} ${aspectVs}   area: ${area} ${areaRatio}`,
      `    body bbox (post-erode, weapons/extensions removed): ${bodyBox} ${bodyHRatio}   body aspect: ${bodyAspect}`,
      `    overflow: ${overflow}   |   ${outlierTag}`,
      `    intent: ${c.intent ?? "(none)"}`,
      `    directive: ${(c.ai_pose_directive ?? "").slice(0, 220)}`,
    ].join("\n");
  }).join("\n");

  const outlierIds = baseline.cells.filter((b) => b.outlier).map((b) => b.index);
  const outlierSummary = outlierIds.length === 0
    ? "(no outliers — sheet may be acceptable; double-check facing only)"
    : `Cells flagged as outliers (you MUST address each): ${outlierIds.join(", ")}.`;

  return [
    "<task>",
    `Evaluate the assembled 2D sprite sheet (creature: ${assetId}) for animation-flow correctness + cell-size consistency.`,
    "",
    "Inputs you receive:",
    "  • The sheet image, attached to this prompt.",
    "  • Per-cell MEASUREMENTS, computed deterministically — these are",
    "    ground truth, don't second-guess them visually:",
    "      - full bbox W×H = silhouette extent including extended weapons/limbs",
    "      - body bbox W×H = bbox AFTER eroding thin extensions",
    "        (sword blades, bowstrings, arrow tips). This is the closest",
    "        geometric proxy to 'perceived character height/width'.",
    "      - silhouette AREA = opaque-pixel count (secondary scale signal)",
    "      - aspect = full-bbox.w / full-bbox.h",
    "      - body aspect = body-bbox.w / body-bbox.h",
    "  • Per-GROUP baselines: median body-bbox (PRIMARY scale anchor),",
    "    median full bbox, median area, median aspect.",
    "  • Pre-computed OUTLIER flags — every flagged cell needs an action.",
    "    `small-body-h` / `large-body-h` are the primary character-scale",
    "    flags (body height vs group median, phase-aware bounds).",
    "",
    "Key principle for size judgement: HUMAN PERCEPTION of 'character",
    "size' tracks BODY HEIGHT, not the full silhouette extent. A wolf",
    "with a sword extended sideways has a wider full bbox but the same",
    "perceived size as the same wolf standing neutrally. ALWAYS",
    "prioritize the BODY bbox (post-erode) over the full bbox when",
    "judging whether cells look like the 'same character at the same",
    "scale.' Body-h consistency across cells in a row is what readers",
    "actually notice.",
    "",
    outlierSummary,
    "",
    "Per-phase ANIMATION FLOW expectations (use the IMAGE to judge):",
    "  • idle (cells 0,1,2): 3 close-but-distinct standing poses.",
    "    All 3 silhouettes should sit at similar visible size + facing.",
    "  • locomotion (cells 3,4,5): stride A → passing → stride B.",
    "    - Cell 3 + 5 are mirror strides (same body length, same height).",
    "    - Cell 4 (passing) is the LOWEST point of the gait cycle — body",
    "      slightly lower than 3/5, limbs at their closest passing point.",
    "    - Cell 4 must still match cells 3 + 5 in OVERALL body length and",
    "      anatomy. If cell 4 reads as a different action (lying down,",
    "      cringing, body twisted) — that's a WRONG-POSE issue, not a",
    "      size issue. Recommend `regen` for cell 4.",
    "  • combat (cells 6,7,8): windup → CONTACT → recover.",
    "    - Cell 6 (windup): body coiled, weapon/striker drawn fully back.",
    "    - Cell 7 (CONTACT): the strike-landing pose — body weight fully",
    "      transferred forward, striker contacting the target. This MUST",
    "      read as the most extended/prominent of the 3 frames. If cell 7",
    "      reads SMALLER than cells 6 + 8, the AI drew a weak strike",
    "      pose; the rescale tool cannot make the pose anatomically right.",
    "      Recommend `regen` for cell 7 (or `rescale` only if the body",
    "      is correct but proportionally shrunk).",
    "    - Cell 8 (recover): follow-through, slight off-balance.",
    "  • death (cells 9,10,11): hit-recoil → falling → lying. PROGRESSIVE.",
    "    - Cell 9 (hit recoil): twisted body, still on feet.",
    "    - Cell 10 (falling): mid-collapse, partly down.",
    "    - Cell 11 (lying): fully on ground. WIDER bbox is expected, but",
    "      MUST stay inside the cell (the assembler slices at cell",
    "      boundaries). If cell 11 overflows, recommend `rescale` to fit.",
    "",
    "Action rules:",
    "  • `rescale` — fix character-scale outliers. `relative_size` is the",
    "    multiplier applied to the cell's current target_fill. The",
    "    assembler's per-cell normalization scales every dim uniformly,",
    "    so multiplying target_fill by F multiplies bodyBbox.h by F.",
    "    Pick the factor as:",
    "      - for `small-body-h`: factor = group_median_body_h / current_body_h.",
    "        This is the PRIMARY scale fix. Robust because body-h drops",
    "        the sword/bow tip noise. Use it whenever a cell looks shorter",
    "        than its peers but otherwise correct anatomy.",
    "      - for `large-body-h`: factor = group_median_body_h / current_body_h",
    "        (< 1; shrink toward the median).",
    "      - for `small-area` / `large-area` (without body-h flag):",
    "        factor ≈ sqrt(group_median_area / current_area). Catastrophic-",
    "        only — area outliers without body-h outliers are rare and",
    "        usually a sign of pose shape change rather than scale change.",
    "      - for `overflow-w` or `overflow-h`: factor ≈ 0.85 × cell_dim /",
    "        current_bbox (cell must NOT extend past 92% of its dim).",
    "  • `flip` — facing disagrees with group peers. Use this when the",
    "    measurements look fine but the IMAGE shows the silhouette",
    "    pointing the wrong way. Measurements can't detect facing.",
    "  • `override` — special padding / hard target_fill if rescale",
    "    alone cannot fix the issue.",
    "  • `regen` — the cell's CHARACTER PROPORTIONS or POSE are wrong.",
    "    Rescale can't fix this — only a fresh image_gen call can. Use",
    "    `regen` when:",
    "      - the wolf's body proportions look DIFFERENT from peers (head",
    "        too big/small, legs too short/long, torso the wrong shape).",
    "        This is the most important regen trigger.",
    "      - the cell's pose doesn't match its phase-flow neighbors",
    "        (locomotion passing not between strides, combat contact",
    "        weak/shrunken, death step not progressively collapsing)",
    "      - extra/missing limbs, wrong species, wrong orientation,",
    "        severe identity drift",
    "    `regen` action shape: `{ type: \"regen\", cell: <int>, reason: \"…\" }`.",
    "    The driver surfaces `regen` as a STUCK log line + auto-spawns",
    "    codex --only-group=<phase> if autoRegen is enabled.",
    "",
    "Constraints:",
    "  • Address EVERY outlier cell listed above. A flagged cell whose",
    "    pose-directive plausibly justifies the deviation (e.g. lying",
    "    death pose IS wider) STILL needs an action so the silhouette",
    "    fits inside the cell — return a `rescale` toward the cell-dim",
    "    boundary, with the justification in `reason`.",
    "  • Non-outlier (ok) cells DO NOT need actions. List them in",
    "    `ok_cells` so the QC loop can verify coverage.",
    "  • Pick `relative_size` in [0.3, 1.8]. Values outside this range",
    "    signal a bad source pose — emit `regen` instead.",
    "  • Prefer `regen` over an extreme `rescale` when the visible problem",
    "    is the POSE (anatomy / animation flow) rather than the SIZE.",
    "",
    "Respond with ONE JSON object — NOTHING ELSE — of this exact shape:",
    "    {",
    '      "actions": [',
    '        { "type": "rescale", "cell": <int>, "relative_size": <number>, "reason": "…" },',
    '        { "type": "flip",    "cell": <int>, "reason": "…" },',
    '        { "type": "override", "cell": <int>, "target_fill"?: <number>, "padding_px"?: <int>, "direction"?: "left"|"right", "reason": "…" },',
    '        { "type": "regen",   "cell": <int>, "reason": "…" }',
    "      ],",
    '      "ok_cells": [<int>, …],',
    '      "notes": "free-text — discarded after logging"',
    "    }",
    "</task>",
    "",
    "<sheet>",
    `  path: ${sheetPath}`,
    `  full dimensions: ${sheetDims.w}×${sheetDims.h} px`,
    `  cell dimensions: ${sheetDims.cellW}×${sheetDims.cellH} px`,
    `  role: ${role ?? "(unknown)"}`,
    "</sheet>",
    "",
    "<group_baselines>",
    groupLines || "  (no group medians available)",
    "</group_baselines>",
    "",
    "<cells>",
    cellLines,
    "</cells>",
    "",
    "<output_constraints>",
    "Respond with ONE JSON object. NO commentary. NO markdown fences. The first character of your response MUST be `{`. `relative_size` must be a positive number in [0.3, 1.8]. Emit one action per OUTLIER cell at minimum.",
    "</output_constraints>",
  ].join("\n");
}

// Parse the codex response text into a list of QC actions. Tolerates
// markdown fences / preamble. Returns { actions, ok_cells, notes } or
// throws on hard failure (no JSON block, unparseable JSON, missing
// actions array).
export function parseSheetEvalResponse(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("parseSheetEvalResponse: empty response");
  }
  const m = text.match(/\{[\s\S]*"actions"[\s\S]*\}/);
  if (!m) {
    throw new Error("parseSheetEvalResponse: no JSON {actions:…} block found");
  }
  let parsed;
  try {
    parsed = JSON.parse(m[0]);
  } catch (e) {
    throw new Error(`parseSheetEvalResponse: JSON.parse failed: ${e.message}`);
  }
  if (!Array.isArray(parsed.actions)) {
    throw new Error('parseSheetEvalResponse: missing "actions" array');
  }
  const filtered = parsed.actions
    .filter((a) => a && typeof a.type === "string" && KNOWN_SHEET_ACTION_TYPES.has(a.type))
    .map((a) => {
      const out = { type: a.type, cell: Number.parseInt(a.cell, 10), reason: a.reason ?? "" };
      if (a.type === "rescale") {
        const rs = Number(a.relative_size);
        if (!(rs > 0)) {
          // Malformed rescale — drop silently; we never want to act on
          // an action whose payload doesn't validate.
          return null;
        }
        out.relative_size = rs;
      }
      if (a.type === "override") {
        if (a.target_fill !== undefined) out.target_fill = Number(a.target_fill);
        if (a.padding_px !== undefined) out.padding_px = Number.parseInt(a.padding_px, 10);
        if (a.direction !== undefined) out.direction = a.direction;
      }
      return Number.isInteger(out.cell) && out.cell >= 0 ? out : null;
    })
    .filter(Boolean);
  return {
    actions: filtered,
    ok_cells: Array.isArray(parsed.ok_cells) ? parsed.ok_cells.filter((n) => Number.isInteger(n)) : [],
    notes: typeof parsed.notes === "string" ? parsed.notes : "",
  };
}

// Deterministic per-cell-bbox heuristic used as a fallback when the
// vision LLM doesn't return a usable response (timeout, codex error,
// missing image input support). Operates purely on the per-cell
// measurements we already produce in eval-sheet.
//
// Modes:
//   1. PER-GROUP (preferred): if `cells` with `group` annotations are
//      passed, the heuristic computes a baseline median PER GROUP
//      (idle / locomotion / combat / death) and flags cells whose
//      bbox.h OR bbox.w deviates from their group's median by more
//      than smallRatio / largeRatio. Also flags cells whose bbox
//      extends past overflowRatio of cellW or cellH.
//   2. LEGACY SHEET-WIDE: if `cells` is missing, falls back to the
//      old single-median-over-all-cells behavior so existing tests /
//      callers keep working. This mode catches edge-saturated cells
//      (bbox.h ≥ saturationRatio × cellH OR bbox.y ≤ 1) and
//      proportional outliers vs the sheet median.
//
// The per-group mode catches the failure modes the legacy heuristic
// missed: cells that are TOO SMALL but not saturated, and cells that
// OVERFLOW horizontally (a lying-down pose 123px wide in a 128px cell).
//
// Direction / facing issues can't be caught heuristically — those
// stay vision-only.
export function heuristicSheetActions({ measurements, cells = null, sheetDims = null, options = {} }) {
  if (cells && Array.isArray(cells) && cells.length > 0) {
    return heuristicSheetActionsPerGroup({ measurements, cells, sheetDims, options });
  }
  return heuristicSheetActionsLegacy({ measurements, options });
}

function measurementByIndex(measurements, index) {
  return measurements.find((m) => m.index === index) ?? null;
}

function heuristicSheetActionsPerGroup({ measurements, cells, sheetDims, options }) {
  const baseline = computeSheetBaselines({ cells, measurements, sheetDims, options });
  const opts = baseline.options;
  const cellH = sheetDims?.cellH ?? null;
  const cellW = sheetDims?.cellW ?? null;
  const actions = [];
  for (const b of baseline.cells) {
    if (!b.outlier || !b.bbox) continue;
    const g = baseline.groups[b.group];
    let factorW = null;
    let factorH = null;
    let reasonParts = [];
    // Overflow handlers — these are hard constraints (the cell
    // physically exceeds its bounds), so they bypass the damping
    // factor below. The cell MUST shrink to fit; convergence over
    // multiple rounds isn't acceptable when frames slice each other.
    let bypassDamping = false;
    // Overflow handlers — hard constraints, bypass damping.
    if (b.overflowW && cellW) {
      const targetW = cellW * 0.85;
      factorW = targetW / b.bbox.w;
      reasonParts.push(`bbox.w=${b.bbox.w} exceeds ${(opts.overflowRatio * 100).toFixed(0)}% of cellW=${cellW}; shrink to fit`);
      bypassDamping = true;
    }
    if (b.overflowH && cellH) {
      const targetH = cellH * 0.85;
      factorH = targetH / b.bbox.h;
      reasonParts.push(`bbox.h=${b.bbox.h} exceeds ${(opts.overflowRatio * 100).toFixed(0)}% of cellH=${cellH}; shrink to fit`);
      bypassDamping = true;
    }
    // PRIMARY rescale: BODY-HEIGHT factor. bodyBbox.h ≈ perceived
    // character height. To bring this cell's body-h to the group
    // median: factor = median_body_h / cell_body_h. Direct, robust,
    // and what humans actually perceive as "is the wolf the same
    // size as its peers?" The assembler's target_fill drives max-
    // axis-fit, which scales every dim of the silhouette uniformly —
    // so multiplying target_fill by this factor scales body-h by the
    // factor too. (See codex-asset-generation-loop.md §5.6 rescale
    // semantics.)
    let factorBodyH = null;
    const cellBodyBbox = measurementByIndex(measurements, b.index)?.bodyBbox;
    if (!bypassDamping && g?.medianBodyH && cellBodyBbox?.h > 0
        && (b.outlierReasons.includes("small-body-h") || b.outlierReasons.includes("large-body-h"))) {
      factorBodyH = g.medianBodyH / cellBodyBbox.h;
      reasonParts.push(`bodyBbox.h=${cellBodyBbox.h} is ${(cellBodyBbox.h / g.medianBodyH * 100).toFixed(0)}% of ${b.group} median body-h ${g.medianBodyH} (scale factor median/cell=${factorBodyH.toFixed(3)})`);
    }
    // SECONDARY rescale: AREA-based. Catches catastrophic small-wolf
    // renders body-h would miss when both width and height are
    // proportionally compressed. To bring cell area to group median:
    // scale = sqrt(median / area).
    let factorArea = null;
    const cellArea = measurementByIndex(measurements, b.index)?.area;
    if (!bypassDamping && factorBodyH == null && g?.medianArea && Number.isFinite(cellArea) && cellArea > 0
        && (b.outlierReasons.includes("small-area") || b.outlierReasons.includes("large-area"))) {
      factorArea = Math.sqrt(g.medianArea / cellArea);
      reasonParts.push(`area=${cellArea} is ${(cellArea / g.medianArea * 100).toFixed(0)}% of ${b.group} median area ${g.medianArea} (scale factor sqrt(median/area)=${factorArea.toFixed(3)})`);
    }
    // Pick the most-corrective factor. Overflow factors (W, H) take
    // precedence; body-h next; area last (catastrophic-only).
    let factor = null;
    if (factorW != null && factorH != null) {
      factor = Math.abs(factorW - 1) > Math.abs(factorH - 1) ? factorW : factorH;
    } else if (factorW != null || factorH != null) {
      factor = factorW ?? factorH;
    } else if (factorBodyH != null) {
      factor = factorBodyH;
    } else if (factorArea != null) {
      factor = factorArea;
    }
    if (factor == null) continue;
    // Damping: target_fill rescales scale BOTH axes uniformly. A cell
    // that's off on ONLY the h axis (e.g. locomotion passing pose
    // 88×37 vs median 88×47) ends up overshooting on the w axis after
    // a full-power rescale. Damping the correction toward 1.0
    // (factor → 1 + damping × (factor − 1)) converges over multiple
    // sheet-QC rounds instead of oscillating.
    if (!bypassDamping && opts.dampingFactor !== 1) {
      factor = 1 + opts.dampingFactor * (factor - 1);
    }
    factor = Math.max(opts.minRescale, Math.min(opts.maxRescale, factor));
    actions.push({
      type: "rescale",
      cell: b.index,
      relative_size: Number(factor.toFixed(3)),
      reason: `heuristic (${b.group} group): ${reasonParts.join("; ")}${bypassDamping ? " [overflow — no damping]" : ` [damped ${opts.dampingFactor}×]`}`,
    });
  }
  return {
    actions,
    baselines: baseline.groups,
    outlierIndices: baseline.cells.filter((b) => b.outlier).map((b) => b.index),
    mode: "per-group",
  };
}

// LEGACY sheet-wide heuristic. Preserved verbatim for callers that
// don't pass per-cell group annotations (existing tests, ad-hoc
// fixtures). Same semantics as before this file was rewritten.
function heuristicSheetActionsLegacy({ measurements, options }) {
  const cellH = options.cellH ?? null;
  const saturationRatio = options.saturationRatio ?? 0.95;
  const upperRatio = options.upperRatio ?? 1.30;
  const lowerRatio = options.lowerRatio ?? 0.65;
  const minRescale = options.minRescale ?? 0.5;
  const maxRescale = options.maxRescale ?? 1.4;
  const defaultBodyRatio = options.defaultBodyRatio ?? 0.55;
  const minMeaningfulHeight = options.minMeaningfulHeight ?? (cellH ? Math.max(8, Math.floor(cellH * 0.10)) : 8);
  const valid = measurements.filter((m) => m.bbox && m.bbox.h >= minMeaningfulHeight);
  if (valid.length === 0) {
    return { actions: [], reason: "no measurable cells", median: null, saturated: [], ratioBounds: { lower: lowerRatio, upper: upperRatio }, mode: "legacy-sheet" };
  }
  const sortedH = valid.map((m) => m.bbox.h).slice().sort((a, b) => a - b);
  const medianAll = sortedH.length % 2 === 0
    ? (sortedH[sortedH.length / 2 - 1] + sortedH[sortedH.length / 2]) / 2
    : sortedH[(sortedH.length - 1) / 2];
  const isSaturated = (m) => {
    if (!m.bbox) return false;
    if (cellH && m.bbox.h >= cellH * saturationRatio) return true;
    if (m.bbox.y != null && m.bbox.y <= 1 && m.bbox.h > 1) return true;
    return false;
  };
  const saturated = valid.filter(isSaturated);
  const nonSaturated = valid.filter((m) => !isSaturated(m));
  let baselineMedian;
  let baselineSource;
  if (nonSaturated.length > 0) {
    const hs = nonSaturated.map((m) => m.bbox.h).slice().sort((a, b) => a - b);
    baselineMedian = hs.length % 2 === 0
      ? (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2
      : hs[(hs.length - 1) / 2];
    baselineSource = "non-saturated cells";
  } else if (cellH) {
    baselineMedian = Math.max(1, cellH * defaultBodyRatio);
    baselineSource = `all cells saturated; fallback to ${(defaultBodyRatio * 100).toFixed(0)}% of cellH`;
  } else {
    baselineMedian = medianAll * defaultBodyRatio;
    baselineSource = "all cells saturated, no cellH; using fraction of median-all";
  }
  const actions = [];
  for (const m of valid) {
    const ratio = m.bbox.h / baselineMedian;
    if (saturated.includes(m)) {
      const factor = Math.max(minRescale, baselineMedian / m.bbox.h);
      actions.push({
        type: "rescale",
        cell: m.index,
        relative_size: Number(factor.toFixed(3)),
        reason: `heuristic: cell bbox.h=${m.bbox.h} is SATURATED (touching cell edge); shrinking to match baseline median ${baselineMedian.toFixed(0)} (from ${baselineSource})`,
      });
      continue;
    }
    if (ratio > upperRatio) {
      const factor = Math.max(minRescale, 1 / ratio);
      actions.push({
        type: "rescale",
        cell: m.index,
        relative_size: Number(factor.toFixed(3)),
        reason: `heuristic: cell bbox.h=${m.bbox.h} is ${(ratio * 100).toFixed(0)}% of baseline median (${baselineMedian.toFixed(0)}); shrinking to bring it in line with peers`,
      });
    } else if (ratio < lowerRatio) {
      const factor = Math.min(maxRescale, 1 / ratio);
      actions.push({
        type: "rescale",
        cell: m.index,
        relative_size: Number(factor.toFixed(3)),
        reason: `heuristic: cell bbox.h=${m.bbox.h} is ${(ratio * 100).toFixed(0)}% of baseline median (${baselineMedian.toFixed(0)}); enlarging to bring it in line with peers`,
      });
    }
  }
  return {
    actions,
    median: baselineMedian,
    medianAll,
    baselineSource,
    saturated: saturated.map((m) => m.index),
    ratioBounds: { lower: lowerRatio, upper: upperRatio },
    mode: "legacy-sheet",
  };
}

// Build a per-phase animation-flow review prompt. The LLM receives a
// 3-cell strip (extracted from the assembled sheet) showing the
// animation phase as a sequence, plus the intended pose directive
// per cell, and judges whether the 3 frames read as a smooth,
// coherent animation. Returns the same action shapes as the
// geometric eval (rescale | flip | override | regen) but the LLM is
// focused on FLOW (does cell N transition naturally to cell N+1?)
// rather than per-cell static measurements.
//
// This catches what the geometric heuristic CANNOT see:
//   - Wrong pose for the phase (locomotion middle frame standing still)
//   - Identity drift between frames (cell 4 wolf vs cell 5 different wolf)
//   - Anatomy errors in a single frame that other heuristics miss
//   - Frames that break the visual sequence even when sized OK
//
// Inputs:
//   assetId:        e.g. "unit:ash_hound:sprite"
//   phaseName:      "idle" | "locomotion" | "combat" | "death"
//   cellIndices:    [N, N+1, N+2] — global cell indices in the sheet
//   cellDirectives: [{ intent, ai_pose_directive }, …] per cell
//   stripPath:      path to the 3-cell strip image extracted from the sheet
//
// Returns the prompt string. Caller passes it to evalSheetWithCodex
// with the strip image as the attached image input.
export function buildAnimationFlowPrompt({ assetId, phaseName, cellIndices, cellDirectives, stripPath }) {
  if (!assetId) throw new Error("buildAnimationFlowPrompt: assetId is required");
  if (!phaseName) throw new Error("buildAnimationFlowPrompt: phaseName is required");
  if (!Array.isArray(cellIndices) || cellIndices.length !== 3) {
    throw new Error("buildAnimationFlowPrompt: cellIndices must be 3 indices");
  }
  if (!Array.isArray(cellDirectives) || cellDirectives.length !== 3) {
    throw new Error("buildAnimationFlowPrompt: cellDirectives must be 3 entries");
  }
  if (!stripPath) throw new Error("buildAnimationFlowPrompt: stripPath is required");

  const phaseRules = {
    idle: [
      "Idle animation: 3 close-but-distinct standing poses.",
      "  - All 3 silhouettes at similar size and facing.",
      "  - Subtle differences only — weight shift, breath, slight head turn.",
      "  - All 3 frames should LOOP cleanly (last frame back to first).",
    ],
    locomotion: [
      "Locomotion animation: stride A → passing → stride B.",
      "  - Frame 1 + 3 are mirror strides (same body length, same height).",
      "  - Frame 2 (passing) is the LOWEST point — body slightly lower, limbs at",
      "    their closest passing point. Body proportions must MATCH frames 1+3.",
      "  - If frame 2 reads as a different action (lying, twisted, anatomically",
      "    wrong) the sequence breaks. Recommend `regen` for frame 2.",
    ],
    combat: [
      "Combat animation: windup → CONTACT → recover.",
      "  - Frame 1 (windup): body coiled, striker drawn back.",
      "  - Frame 2 (CONTACT): the peak — fully extended, striking the target.",
      "    Must read as the most prominent / most extended of the 3.",
      "  - Frame 3 (recover): follow-through, slight off-balance.",
      "  - If frame 2 reads SMALLER or LESS prominent than frames 1+3, the strike",
      "    looks weak. Recommend `regen` for frame 2 (or `rescale` if body is",
      "    correct but proportionally shrunk).",
    ],
    death: [
      "Death animation: hit-recoil → falling → lying. PROGRESSIVE collapse.",
      "  - Frame 1 (hit-recoil): twisted body, still on feet.",
      "  - Frame 2 (falling): mid-collapse, partly down.",
      "  - Frame 3 (lying): fully on ground. Naturally wider, naturally flatter.",
      "  - Each frame must be 'more dead' than the previous (lower / more",
      "    collapsed). Discontinuities (frame 2 standing taller than frame 1,",
      "    frame 3 standing up) break the sequence — recommend `regen`.",
      "  - Frame 1 should have body PROPORTIONS similar to frames 2+3 even if",
      "    the silhouette is narrower. If frame 1 looks like a different animal",
      "    or a different pose family than 2+3, recommend `regen` for frame 1.",
    ],
  };

  const rules = phaseRules[phaseName] ?? [
    `Animation phase "${phaseName}": 3 sequential frames must form a coherent motion.`,
  ];

  const cellDescriptors = cellIndices.map((globalIdx, i) => {
    const d = cellDirectives[i];
    return [
      `Frame ${i + 1} (global cell ${globalIdx}):`,
      `  intent: ${d?.intent ?? "(none)"}`,
      `  directive: ${(d?.ai_pose_directive ?? "").slice(0, 220)}`,
    ].join("\n");
  }).join("\n");

  return [
    "<task>",
    `Review the attached image: a 3-frame ANIMATION SEQUENCE for the ${phaseName} phase of ${assetId}.`,
    "The image shows the 3 frames side-by-side, EXACTLY as they appear in the",
    "final sprite sheet. Treat them as a single animated sequence (frame 1 →",
    "frame 2 → frame 3, then back to frame 1 for idle, or stop for death).",
    "",
    `Phase rules for ${phaseName}:`,
    ...rules.map((r) => `  ${r}`),
    "",
    "Per-frame intent + directive:",
    cellDescriptors,
    "",
    "Your job:",
    "  1. For each frame, score animation-flow continuity 0–10",
    "     (10 = flows perfectly into the next frame, 0 = breaks the sequence).",
    "  2. For each frame scoring ≤ 5, recommend an action:",
    "       • `regen`   — the POSE itself is wrong (anatomy, action, identity).",
    "                     The LLM cannot fix this; only a fresh image_gen call",
    "                     can. Use this when no amount of scaling/flipping fixes",
    "                     the issue.",
    "       • `rescale` — the pose is RIGHT but visibly too small/big vs peers.",
    "                     relative_size is the multiplier on the cell's current",
    "                     target_fill, range [0.3, 1.8].",
    "       • `flip`    — facing is wrong (sequence would have the character",
    "                     suddenly facing the other way).",
    "  3. Prefer `regen` over an extreme `rescale` when the issue is POSE quality.",
    "",
    "Respond with ONE JSON object — NOTHING ELSE — of this exact shape:",
    "    {",
    '      "frame_scores": { "1": <0-10>, "2": <0-10>, "3": <0-10> },',
    '      "actions": [',
    '        { "type": "regen",   "cell": <global_int>, "reason": "…" },',
    '        { "type": "rescale", "cell": <global_int>, "relative_size": <number>, "reason": "…" },',
    '        { "type": "flip",    "cell": <global_int>, "reason": "…" }',
    "      ],",
    '      "notes": "free-text — discarded after logging"',
    "    }",
    "",
    `IMPORTANT: cell indices in \`actions\` are GLOBAL sheet indices (${cellIndices.join(", ")}), NOT frame numbers.`,
    "</task>",
    "",
    "<strip>",
    `  path: ${stripPath}`,
    `  phase: ${phaseName}`,
    `  frames: cells ${cellIndices.join(", ")} from the assembled sheet`,
    "</strip>",
    "",
    "<output_constraints>",
    "Respond with ONE JSON object. First character MUST be `{`. NO markdown fences. NO commentary.",
    "</output_constraints>",
  ].join("\n");
}

// Parse the animation-flow LLM response. Same shape as the geometric
// eval but with an extra `frame_scores` field (continuity 0-10 per
// frame). Returns the same { actions, ok_cells, notes } shape plus
// frame_scores (so the driver can log per-frame scores for debugging).
export function parseAnimationFlowResponse(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("parseAnimationFlowResponse: empty response");
  }
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) {
    throw new Error("parseAnimationFlowResponse: no JSON block found");
  }
  let parsed;
  try {
    parsed = JSON.parse(m[0]);
  } catch (e) {
    throw new Error(`parseAnimationFlowResponse: JSON.parse failed: ${e.message}`);
  }
  if (!Array.isArray(parsed.actions)) {
    throw new Error('parseAnimationFlowResponse: missing "actions" array');
  }
  const filtered = parsed.actions
    .filter((a) => a && typeof a.type === "string" && KNOWN_SHEET_ACTION_TYPES.has(a.type))
    .map((a) => {
      const out = { type: a.type, cell: Number.parseInt(a.cell, 10), reason: a.reason ?? "" };
      if (a.type === "rescale") {
        const rs = Number(a.relative_size);
        if (!(rs > 0)) return null;
        out.relative_size = rs;
      }
      return Number.isInteger(out.cell) && out.cell >= 0 ? out : null;
    })
    .filter(Boolean);
  return {
    actions: filtered,
    frame_scores: parsed.frame_scores && typeof parsed.frame_scores === "object" ? parsed.frame_scores : {},
    notes: typeof parsed.notes === "string" ? parsed.notes : "",
  };
}

// Probe codex's image-input capability ONCE per (codex binary version),
// cache the result. Returns "image" if `codex exec --image=<png>` is
// supported, "base64" otherwise. The cache stores the codex version
// alongside the capability so upgrading the codex binary naturally
// invalidates the cache.
async function detectCodexVisionCapability({ codexBin }) {
  const binPath = codexBin || "codex";
  // Read codex --version FIRST so we can compare against the cache.
  const versionProbe = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: 10 * 1000,
  });
  const codexVersion = versionProbe.status === 0
    ? (versionProbe.stdout || versionProbe.stderr || "").trim().slice(0, 200)
    : "(unknown)";

  // Cache hit when version matches.
  try {
    const cached = JSON.parse(await fs.readFile(CODEX_VISION_CAP_CACHE, "utf8"));
    if ((cached.capability === "image" || cached.capability === "base64")
        && cached.codexVersion === codexVersion) {
      return cached.capability;
    }
  } catch {
    // cache miss / parse error / version mismatch — fall through to re-probe
  }

  // Probe: ask `codex exec --help` and grep stdout + stderr for an
  // image input flag. Match `-i,` short form OR any `--image|--attach|
  // --vision` long form. Some codex versions print to stderr.
  const probe = spawnSync(binPath, ["exec", "--help"], {
    encoding: "utf8",
    timeout: 10 * 1000,
  });
  const combined = `${probe.stdout || ""}\n${probe.stderr || ""}`;
  const capability = (probe.status === 0 && /(^|\s)-i,?\s|--image\b|--attach\b|--vision\b/i.test(combined))
    ? "image"
    : "base64";

  try {
    await fs.mkdir(path.dirname(CODEX_VISION_CAP_CACHE), { recursive: true });
    await fs.writeFile(
      CODEX_VISION_CAP_CACHE,
      `${JSON.stringify({ capability, codexVersion, probedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // best-effort cache; if write fails, just re-probe next time
  }
  return capability;
}

// Spawn codex exec with the prompt (and image as input).
//
// Returns a STRUCTURED RESULT (not just text) so callers can
// distinguish:
//   - { ok: true,  rawText, capability }                    success
//   - { ok: false, reason, exitStatus, stderrTail, capability } timeout / spawn error / non-zero exit
//
// `sandbox` defaults to "read-only" — the eval is read-only by design
// (we don't want codex writing files; the action JSON gets applied via
// our existing CLI). `bypassApprovals` mirrors the codex driver flag.
export async function evalSheetWithCodex({
  promptText,
  sheetPath,
  codexBin = "codex",
  sandbox = "read-only",
  bypassApprovals = false,
  timeoutSeconds = 240,
}) {
  if (!promptText) throw new Error("evalSheetWithCodex: promptText is required");
  if (!sheetPath) throw new Error("evalSheetWithCodex: sheetPath is required");
  const capability = await detectCodexVisionCapability({ codexBin });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sheet-vision-"));
  const lastMessagePath = path.join(tmpDir, "last.txt");
  try {
    const args = [
      "exec",
      "--cd", repoRoot,
      "--ephemeral",
      "--json",
      "-s", sandbox,
      "-o", lastMessagePath,
      "--skip-git-repo-check",
    ];
    if (bypassApprovals) args.push("--dangerously-bypass-approvals-and-sandbox");
    if (capability === "image") {
      // codex 0.129.0 uses `-i / --image <FILE>...`.
      args.push("-i", sheetPath);
    }
    args.push("-");
    let input = promptText;
    if (capability === "base64") {
      // Fallback: embed the PNG as a base64 data URL inside the prompt.
      // Slow + lossy; only used when the codex binary doesn't support
      // a proper image attachment.
      const png = await fs.readFile(sheetPath);
      const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
      input = `${promptText}\n\n<sheet_image_base64_data_url>\n${dataUrl}\n</sheet_image_base64_data_url>\n`;
    }
    const r = spawnSync(codexBin, args, {
      encoding: "utf8",
      input,
      timeout: timeoutSeconds * 1000,
    });
    if (r.error && r.error.code === "ETIMEDOUT") {
      return { ok: false, reason: `codex exec timed out after ${timeoutSeconds}s`, exitStatus: null, stderrTail: tailText(r.stderr), capability };
    }
    if (r.status !== 0) {
      return {
        ok: false,
        reason: `codex exec exited ${r.status}`,
        exitStatus: r.status,
        stderrTail: tailText(r.stderr),
        capability,
      };
    }
    let rawText;
    try {
      rawText = await fs.readFile(lastMessagePath, "utf8");
    } catch (e) {
      return { ok: false, reason: `failed to read last-message: ${e.message}`, exitStatus: r.status, stderrTail: tailText(r.stderr), capability };
    }
    if (!rawText || rawText.trim().length === 0) {
      return { ok: false, reason: "codex returned empty last-message", exitStatus: r.status, stderrTail: tailText(r.stderr), capability };
    }
    return { ok: true, rawText, capability };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function tailText(s, maxBytes = 4096) {
  if (typeof s !== "string") return "";
  if (s.length <= maxBytes) return s;
  return `…[truncated]…\n${s.slice(-maxBytes)}`;
}
