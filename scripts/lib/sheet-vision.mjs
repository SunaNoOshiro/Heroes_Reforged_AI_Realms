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

// (No I/O imports — evalSheetWithCodex moved to scripts/lib/evaluator/codex.mjs;
//  this module now contains only the pure prompt/heuristic helpers + a
//  thin re-export shim for backward compat.)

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
  // BODY-SIZE check (primary signal). The metric is the body DIAGONAL
  // √(w²+h²) AFTER eroding thin extensions (wings, tails, sword blades,
  // extended limbs). The diagonal is the most POSE-INVARIANT size signal
  // (empirically the lowest cross-pose spread for both quadrupeds and
  // winged bipeds): a crouch lowers height but widens, a rear raises
  // height but narrows — the diagonal absorbs both, so the same animal
  // reads as the same size in every pose.
  //
  // Because the metric is pose-invariant, the bounds are TIGHT for every
  // phase (2026-05-28). Previously body-HEIGHT forced very loose death
  // bounds (a lying-flat pose collapses height ~4:1), which let large
  // outliers like a rearing hit-recoil through. With the diagonal those
  // bounds are safe to tighten, so the flow auto-corrects size outliers
  // in every phase instead of only idle.
  //
  // A cell is flagged small-body-h or large-body-h when
  // cell_body_diagonal / group.medianBodyDiag lands outside [lo, hi].
  bodyHeightBoundsByPhase: {
    idle:       { lo: 0.90, hi: 1.12 },
    locomotion: { lo: 0.85, hi: 1.18 },
    combat:     { lo: 0.84, hi: 1.20 },
    // Death (recoil → falling → lying): orientation changes but the
    // body's longest axis stays ~constant, so these should match too.
    // Slightly looser top bound for a rearing recoil opener.
    death:      { lo: 0.82, hi: 1.20 },
    // Anything not in the table (legacy / non-standard groups) gets a
    // moderate default. The single "sheet" bucket used by legacy test
    // fixtures also lands here.
    default:    { lo: 0.85, hi: 1.18 },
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
  // SIZE OWNERSHIP (2026-06-01): peer-relative size is owned by the
  // assembler's deterministic torso-mass normalization (assets.mjs
  // perceivedBodyMeasure / calibratedBodyMeasure). When flagSize is
  // false (the default) computeSheetBaselines does NOT emit
  // small/large-body-h or small/large-area outliers, so neither the
  // vision prompt nor the heuristic produces peer-size `rescale` actions
  // that fight the assembler and oscillate on aspect-mismatched poses
  // (wide lying-death vs tall rear-up). Cell-overflow (a HARD physical
  // constraint — the silhouette must fit the cell) is ALWAYS flagged
  // regardless of this switch.
  flagSize: false,
};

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
  const enriched = cells.map((c) => {
    const m = measureByIndex.get(c.index);
    return { cell: c, measurement: m, bbox: m?.bbox ?? null, bodyBbox: m?.bodyBbox ?? null, group: c.group ?? "sheet" };
  });
  // PERCEIVED SIZE = body diagonal blended with eroded torso MASS — the
  // SAME anchor the assembler uses (assets.mjs perceivedBodyMeasure), so
  // the QC judges size the way the assembler set it instead of by bbox
  // alone (which lets a dynamic, lower-mass pose pass while a viewer sees
  // it as small, and would otherwise flag the assembler's mass-corrected
  // frames as "too big" and shrink them — fighting the scaler).
  const sortNum = (a, b) => a - b;
  const med = (arr) => { if (!arr.length) return 0; const s = [...arr].sort(sortNum); const mid = Math.floor(s.length / 2); return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2; };
  const diagOf = (b) => (b && b.w > 0 && b.h > 0) ? Math.hypot(b.w, b.h) : 0;
  const massDiamOf = (m) => (Number.isFinite(m?.bodyMassPx) && m.bodyMassPx > 0) ? 2 * Math.sqrt(m.bodyMassPx / Math.PI) : 0;
  // Anchor PURELY on torso MASS (mirror of assets.mjs perceivedBodyMeasure):
  // ignore the wing/tail-polluted diagonal, size by the eroded torso, and
  // clamp relative to the MEDIAN TORSO (not the per-cell diagonal) so a
  // foreshortened pose isn't ballooned.
  const sheetMassRatio = med(
    enriched.map((e) => ({ d: diagOf(e.bodyBbox), md: massDiamOf(e.measurement) }))
      .filter((x) => x.d > 0 && x.md > 0).map((x) => x.md / x.d),
  );
  const medianMassDiam = med(enriched.map((e) => massDiamOf(e.measurement)).filter((x) => x > 0));
  for (const e of enriched) {
    const d = diagOf(e.bodyBbox);
    const md = massDiamOf(e.measurement);
    e.perceived = (md > 0 && sheetMassRatio > 0 && medianMassDiam > 0)
      ? Math.min(medianMassDiam * 1.30, Math.max(medianMassDiam * 0.78, md)) / sheetMassRatio
      : d;
  }
  // Group cells. Missing group → single "sheet" bucket.
  const byGroup = new Map();
  for (const e of enriched) {
    if (!byGroup.has(e.group)) byGroup.set(e.group, []);
    byGroup.get(e.group).push(e);
  }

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
    // PERCEIVED SIZE (body diagonal blended with torso mass) is the
    // primary "creature size" signal — pose-invariant AND mass-aware, so a
    // dynamic/foreshortened pose isn't read as the same size just because
    // its bbox matches. MUST mirror assets.mjs perceivedBodyMeasure.
    const bodyDiags = usableBody.map((it) => it.perceived).filter((v) => v > 0).sort((a, b) => a - b);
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
      // Primary character-scale signal (pose-invariant body diagonal).
      medianBodyDiag: bodyDiags.length > 0 ? medianOf(bodyDiags) : null,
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
  const out = enriched.map(({ cell, measurement, bbox, bodyBbox, group, perceived }) => {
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
      // PRIMARY size check: PERCEIVED SIZE (body diagonal blended with
      // torso mass), so a dynamic/foreshortened pose with the same bbox
      // but less mass is correctly flagged as small. Phase-aware bounds:
      // idle is tight (3 standing poses should match), death is looser.
      const bodyDiagAvailable = Boolean(g && g.medianBodyDiag && perceived > 0);
      if (bodyDiagAvailable) {
        const r = perceived / g.medianBodyDiag;
        deltaBodyH = Number((r - 1).toFixed(3));
        const bounds = boundsFor(group);
        // Peer-relative size is the assembler's job (see flagSize note in
        // DEFAULT_BASELINE_OPTIONS). deltaBodyH is still reported for
        // diagnostics; the outlier push is gated so the rescale loop
        // can't second-guess the torso-mass normalization and oscillate.
        if (opts.flagSize) {
          if (r < bounds.lo) reasons.push("small-body-h");
          else if (r > bounds.hi) reasons.push("large-body-h");
        }
      }
      // FALLBACK check: silhouette AREA — ONLY when body-max couldn't be
      // measured (a too-thin/wispy pose erodes to nothing). When body-max
      // IS available it is the sole size signal: a flat/lying or crouched
      // pose legitimately has a small silhouette area (compact, not a
      // small creature) and must NOT be flagged — flagging it here is what
      // ballooned the lying death frame on upscale (2026-05-28).
      const cellArea = measurement?.area;
      if (opts.flagSize && !bodyDiagAvailable && g && g.medianArea && Number.isFinite(cellArea) && cellArea > 0) {
        const r = cellArea / g.medianArea;
        if (r < opts.smallAreaRatio) reasons.push("small-area");
        else if (r > opts.largeAreaRatio) reasons.push("large-area");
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
      perceived: perceived || null,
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
      ? `median body-bbox ${g.medianBodyW.toFixed(0)}×${g.medianBodyH.toFixed(0)} (median body-size=${g.medianBodyDiag != null ? g.medianBodyDiag.toFixed(0) : "n/a"})`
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
    // SIZE signal = body's LONGEST axis (pose-invariant). Height alone is
    // pose-dependent (a lying/crouched pose is flat → low height but the
    // SAME creature), so reporting height-ratio made the model inflate
    // flat death poses. Report max-axis ("body-size") instead.
    const cellPerceived = b?.perceived ?? null;
    const bodyMaxRatio = cellPerceived != null && g?.medianBodyDiag
      ? `body-size=${cellPerceived.toFixed(0)} (${(cellPerceived / g.medianBodyDiag * 100).toFixed(0)}% of ${c.group} median body-size)`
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
      `    body bbox (post-erode, weapons/extensions removed): ${bodyBox}   ${bodyMaxRatio}   body aspect: ${bodyAspect}`,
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
    "    - Cell 11 (lying): fully on ground. The body is HORIZONTAL, so it",
    "      is naturally LOW (small body-height) and WIDE (large body-",
    "      width). Its SIZE is the body-width (the longest axis) — do NOT",
    "      treat a lying pose as 'too small' because its height is low and",
    "      do NOT upscale it; that balloons it far past its peers. Only",
    "      `rescale` it DOWN if it overflows the cell.",
    "",
    "Action rules:",
    "  • SIZE is NOT your job. Cell size is owned deterministically by the",
    "    assembler's torso-mass normalization; do NOT emit any size action.",
    "    The `body-size` numbers above are FYI only. If a frame merely looks",
    "    a touch bigger/smaller, LEAVE it — the assembler already equalized",
    "    it. Only when a frame's POSE itself is wrong (not its scale) use",
    "    `regen`. Any cell-overflow is shrunk deterministically for you.",
    "  • `flip` — facing disagrees with group peers. Use this when the",
    "    measurements look fine but the IMAGE shows the silhouette",
    "    pointing the wrong way. Measurements can't detect facing.",
    "  • `override` — special padding / hard target_fill if rescale",
    "    alone cannot fix the issue. ALSO sets per-frame VERTICAL anchoring",
    "    via `airborne` (boolean). Judge EACH frame's GROUND CONTACT from",
    "    the image. TWO signals matter: (1) FOOT CONTACT — is a foot/leg",
    "    planted FLAT on the ground bearing weight? and, for WINGED",
    "    creatures, (2) WING POSTURE — are the wings in an ACTIVE flight",
    "    beat (spread / mid-downstroke / raised for lift), not folded?",
    "      - GROUNDED (DEFAULT — do NOT emit airborne): a foot/leg is",
    "        planted FLAT on the ground bearing weight. This INCLUDES all",
    "        LOCOMOTION / movement (walk, run, trot, prowl — the creature",
    "        moves on its LEGS, even a winged bird flapping as it runs),",
    "        idle (perched / standing), and the lying death pose. A",
    "        raised or flapping wing does NOT by itself lift a frame whose",
    "        foot is planted FLAT on the ground.",
    "      - AIRBORNE (emit `airborne: true`; lifted only MODESTLY, like a",
    "        hop/takeoff, so the phase reads as rising off the ground and",
    "        settling again) when the body is off the ground with NO foot",
    "        planted flat. ANY of these qualifies: (a) feet tucked /",
    "        dangling, body fully aloft — a bird in sustained flight, a",
    "        wolf at the apex of a leap; (b) a WINGED creature with wings",
    "        in an active flight beat (spread / mid-downstroke / raised)",
    "        and no foot planted flat — a diving / swooping / lunging",
    "        STRIKE; (c) the feet are OBSCURED by an effect (flame, dust,",
    "        motes, energy) with no visible ground line — do NOT assume a",
    "        hidden planted foot; if the wings are active, read it as",
    "        AIRBORNE. Talons thrust FORWARD at a target are STRIKING, not",
    "        standing: a forward talon-reach is NOT a planted foot.",
    "      - This flow has NO dedicated landing phase (the phases are",
    "        idle / locomotion / combat / death). Do NOT downgrade a",
    "        winged combat strike to grounded by calling it a 'landing'.",
    "    Tie-breaker: a foot UNAMBIGUOUSLY planted flat → GROUNDED.",
    "    Otherwise, a winged creature with active wings → AIRBORNE; a",
    "    wingless creature when still genuinely unsure → GROUNDED.",
    '    Shape: `{ type: "override", cell: <int>, airborne: <bool>, reason }`.',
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
    "  • Any cell listed as an outlier above OVERFLOWS its cell; the",
    "    assembler shrinks it deterministically — you need not act on it.",
    "    Focus on facing, ground-contact, and wrong-pose.",
    "  • Non-outlier (ok) cells DO NOT need actions. List them in",
    "    `ok_cells` so the QC loop can verify coverage.",
    "  • Do NOT emit size/`rescale` actions — cell size is deterministic.",
    "    Prefer `regen` when the visible problem is the POSE (anatomy /",
    "    animation flow).",
    "",
    "Respond with ONE JSON object — NOTHING ELSE — of this exact shape:",
    "    {",
    '      "actions": [',
    '        { "type": "flip",     "cell": <int>, "reason": "…" },',
    '        { "type": "override",  "cell": <int>, "airborne": <bool>, "reason": "…" },',
    '        { "type": "regen",    "cell": <int>, "reason": "…" }',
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
    "Respond with ONE JSON object. NO commentary. NO markdown fences. The first character of your response MUST be `{`. Emit only `flip` / `override(airborne)` / `regen` — never a size/`rescale` action (cell size is deterministic).",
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
        if (typeof a.airborne === "boolean") out.airborne = a.airborne;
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
    // PERCEIVED size (diagonal blended with mass) — same metric the
    // baseline flags on and the assembler scales on.
    const cellPerceived = b.perceived || 0;
    if (!bypassDamping && g?.medianBodyDiag && cellPerceived > 0
        && (b.outlierReasons.includes("small-body-h") || b.outlierReasons.includes("large-body-h"))) {
      factorBodyH = g.medianBodyDiag / cellPerceived;
      reasonParts.push(`body-size=${cellPerceived.toFixed(0)} is ${(cellPerceived / g.medianBodyDiag * 100).toFixed(0)}% of ${b.group} median body-size ${g.medianBodyDiag.toFixed(0)} (scale factor median/cell=${factorBodyH.toFixed(3)})`);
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

// Legacy single-backend export. As of 2026-05-28 the codex
// invocation lives in scripts/lib/evaluator/codex.mjs and is one of
// several CLI-only backends behind scripts/lib/evaluator/index.mjs
// (claude / codex / gemini / opencode / heuristic). This export is
// a thin shim so any caller importing { evalSheetWithCodex } from
// this module keeps working — new code should call `evaluateImage`
// from the dispatcher directly so it picks up the --evaluator-agent
// routing.
export async function evalSheetWithCodex({ promptText, sheetPath, codexBin, sandbox, bypassApprovals, timeoutSeconds }) {
  const { evaluateImage } = await import("./evaluator/codex.mjs");
  return evaluateImage({ promptText, imagePath: sheetPath, codexBin, sandbox, bypassApprovals, timeoutSeconds });
}

