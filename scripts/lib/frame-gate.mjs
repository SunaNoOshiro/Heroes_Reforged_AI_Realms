// Deterministic pre-assembly FRAME GATE.
//
// Runs right after chroma-key + declean on each raw 3-pose group strip,
// BEFORE assembly and BEFORE any vision/LLM call. It computes "main
// points" (keypoints) from each cell's alpha silhouette and decides — by
// pure pixel arithmetic — whether the group has a STRUCTURAL defect that
// assembly/rescale cannot fix and that today is caught only by the vision
// model post-assembly:
//
//   - MISSING / faint frame      (the model drew 2 distinct poses, not 3,
//                                  or one frame faded out)
//   - DUPLICATE adjacent frames  (no animation progression — "passing
//                                  reads as another mid-stride")
//   - SCALE_OUTLIER              (one pose drawn much bigger/smaller —
//                                  "contact frame body-size 129%")
//   - phase-motion defects       (frozen legs, weak contact, death not
//                                  progressively collapsing)
//   - facing disagreement        (→ flip; cheap post-process, non-blocking)
//
// Operating on raw alpha byte buffers (the same representation as
// animation-eval.mjs) keeps every function pure and unit-testable with
// hand-crafted buffers and no magick subprocess. The CLI wrapper
// (`assets gate-group`) feeds real strip pixels in.
//
// All thresholds are RATIOS relative to the group's own median, so the
// gate is resolution- and species-independent (a 2× HiQ strip and a 1×
// strip reach the same verdict; ash_hound's pixel counts never leak into
// a constant). `bodyPlan` (quadruped | biped | flyer) only gates which
// phase-motion checks run — e.g. a flyer has no leg band, so leg-band
// alternation is skipped for it.

import {
  DEFAULT_ALPHA_THRESHOLD,
  detectFacing,
  detectWalkAlternation,
  detectAttackProgression,
} from "./animation-eval.mjs";

// ── Thresholds (named so a future calibration pass can tune them in one
//    place; see docs/planning — these are starting values validated
//    against the ash_hound .tmp strips). ───────────────────────────────

// A cell is MISSING/faint when its mass is below this fraction of the
// group's non-zero median mass. 0.30 = "less than a third of a real
// frame's silhouette" — catches blank cells and faded-out frames while
// tolerating a compact crouch/lying pose (which is ~0.5–0.7× median).
export const MASS_FLOOR_FRAC = 0.30;

// A cell whose mass is outside [lo, hi] × median is a generation scale
// error (one pose drawn at the wrong size), distinct from a post-assembly
// cell-overflow. Feeds regen, not rescale.
export const SCALE_LO = 0.55;
export const SCALE_HI = 1.8;

// Adjacent frames are DUPLICATE (no progression) only when ALL THREE
// agree they are the same pose — requiring all three avoids false
// positives on genuinely-subtle frames (which differ on at least one
// signal even if another is high).
export const DUP_IOU = 0.92;            // silhouette intersection-over-union
export const DUP_CENTROID_FRAC = 0.04;  // centroid shift, normalized to cell dims
export const DUP_PROFILE_COS = 0.985;   // cosine sim of the 8-band vertical mass profile

// Idle frames SHOULD be similar; only flag them when they are essentially
// pixel-identical (the model copied one pose into all three cells).
export const IDLE_IDENTICAL_IOU = 0.999;

// Number of vertical bands in the mass profile (cheap shape signature).
export const PROFILE_BANDS = 8;

// Locomotion "passing is the lowest point": the passing frame (middle)
// should not sit clearly HIGHER than both strides. Only flag when its
// body center is higher (smaller y) than both neighbours by this fraction
// of cell height — a lenient guard, since the DUPLICATE check already
// catches a passing frame that is just a copy of a stride.
export const PASSING_LOWNESS_MARGIN = 0.05;

// Death must collapse progressively (recoil → falling → lying): the body
// sinks (top edge moves down) and flattens (aspect widens). Small reversals
// are tolerated; only a reversal beyond this fraction is a defect.
export const DEATH_MONOTONIC_TOL = 0.06;

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Compute the deterministic "main points" of a single cell from its alpha
// byte buffer (length = w*h, row-major). Returns mass (opaque-pixel
// count), centroid, bbox, top/bottom extent, an 8-band normalized vertical
// mass profile, bottom-30% leg-band mass, and the left/right mass split.
// Single O(w*h) pass, no subprocess.
export function computeFrameKeypoints(buffer, w, h, threshold = DEFAULT_ALPHA_THRESHOLD) {
  let mass = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let leftMass = 0;
  let rightMass = 0;
  let legBandMass = 0;
  const profile = new Array(PROFILE_BANDS).fill(0);
  const legBandStart = Math.floor(h * 0.7);
  const halfX = w / 2;
  for (let y = 0; y < h; y += 1) {
    const band = Math.min(PROFILE_BANDS - 1, Math.floor((y / h) * PROFILE_BANDS));
    const rowBase = y * w;
    for (let x = 0; x < w; x += 1) {
      if (buffer[rowBase + x] <= threshold) continue;
      mass += 1;
      sumX += x;
      sumY += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x < halfX) leftMass += 1; else rightMass += 1;
      if (y >= legBandStart) legBandMass += 1;
      profile[band] += 1;
    }
  }
  if (mass === 0) {
    return {
      mass: 0, centroid: null, bbox: null, top: null, bottom: null,
      profile: profile.map(() => 0), legBandMass: 0, leftMass: 0, rightMass: 0,
    };
  }
  // Normalize the profile into a distribution so cosine similarity
  // compares SHAPE, not magnitude.
  const profileNorm = profile.map((v) => v / mass);
  return {
    mass,
    centroid: { x: sumX / mass, y: sumY / mass },
    bbox: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
    top: minY,
    bottom: maxY,
    profile: profileNorm,
    legBandMass,
    leftMass,
    rightMass,
  };
}

// Intersection-over-union of two cells' binary silhouettes (same dims).
export function silhouetteIoU(a, b, threshold = DEFAULT_ALPHA_THRESHOLD) {
  let inter = 0;
  let uni = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const ia = a[i] > threshold;
    const ib = b[i] > threshold;
    if (ia && ib) inter += 1;
    if (ia || ib) uni += 1;
  }
  return uni === 0 ? 1 : inter / uni;
}

// Cosine similarity of two equal-length non-negative vectors.
export function cosineSim(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return na === 0 && nb === 0 ? 1 : 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// Normalized centroid distance between two cells (fraction of cell dims).
function centroidDelta(ka, kb, w, h) {
  if (!ka.centroid || !kb.centroid) return Infinity;
  const dx = (ka.centroid.x - kb.centroid.x) / w;
  const dy = (ka.centroid.y - kb.centroid.y) / h;
  return Math.hypot(dx, dy);
}

// Decide whether two adjacent frames are a near-duplicate (no animation
// progression). `idle` loosens this to "essentially pixel-identical"
// because idle frames are SUPPOSED to be similar.
function isDuplicatePair(ka, kb, bufA, bufB, w, h, idle, threshold) {
  if (ka.mass === 0 || kb.mass === 0) return null;
  const iou = silhouetteIoU(bufA, bufB, threshold);
  if (idle) {
    return iou >= IDLE_IDENTICAL_IOU
      ? { iou, centroid: 0, profileCos: 1, identical: true }
      : null;
  }
  const cd = centroidDelta(ka, kb, w, h);
  const pc = cosineSim(ka.profile, kb.profile);
  return (iou > DUP_IOU && cd < DUP_CENTROID_FRAC && pc > DUP_PROFILE_COS)
    ? { iou, centroid: cd, profileCos: pc, identical: false }
    : null;
}

const pct = (n) => `${(n * 100).toFixed(0)}%`;

// Evaluate a single animation group (3 cells) and return per-cell
// keypoints + a list of findings. `blocking` is true when any finding
// is a structural defect that assembly cannot fix (MISSING / DUPLICATE /
// SCALE_OUTLIER / phase-motion) — the driver uses it to trigger a
// targeted regen for this group before proceeding to assembly. Facing
// disagreements are reported as `flip` findings but are NOT blocking
// (the flip-cell post-process handles them deterministically).
export function gateGroup({
  groupName,
  bodyPlan = "quadruped",
  cellAlphaBuffers,
  cellW,
  cellH,
  threshold = DEFAULT_ALPHA_THRESHOLD,
}) {
  if (!Array.isArray(cellAlphaBuffers) || cellAlphaBuffers.length === 0) {
    throw new Error("gateGroup: cellAlphaBuffers must be a non-empty array");
  }
  const keypoints = cellAlphaBuffers.map((buf) => computeFrameKeypoints(buf, cellW, cellH, threshold));
  const masses = keypoints.map((k) => k.mass);
  const nonZero = masses.filter((m) => m > 0);
  const refMass = median(nonZero); // group reference (robust to one blank cell)
  const findings = [];

  // (a) MISSING / faint — mass far below the group reference, or empty.
  keypoints.forEach((k, i) => {
    if (k.mass === 0 || (refMass > 0 && k.mass < MASS_FLOOR_FRAC * refMass)) {
      findings.push({
        type: "MISSING",
        cells: [i],
        reason: refMass > 0
          ? `cell ${i} mass ${k.mass}px is ${pct(k.mass / refMass)} of the group median (${refMass}px) — frame is blank or faded; redraw it`
          : `cell ${i} is blank — redraw it`,
      });
    }
  });

  // (c) SCALE_OUTLIER — one pose drawn much bigger/smaller at the source.
  if (refMass > 0) {
    keypoints.forEach((k, i) => {
      if (k.mass === 0) return; // already MISSING
      const r = k.mass / refMass;
      if (r < SCALE_LO || r > SCALE_HI) {
        findings.push({
          type: "SCALE_OUTLIER",
          cells: [i],
          reason: `cell ${i} mass is ${pct(r)} of the group median — drawn at the wrong scale; redraw it to match the other frames`,
        });
      }
    });
  }

  // (b) DUPLICATE adjacent frames — no animation progression.
  const idle = groupName === "idle";
  for (let i = 1; i < keypoints.length; i += 1) {
    const dup = isDuplicatePair(
      keypoints[i - 1], keypoints[i],
      cellAlphaBuffers[i - 1], cellAlphaBuffers[i],
      cellW, cellH, idle, threshold,
    );
    if (dup) {
      findings.push({
        type: "DUPLICATE",
        cells: [i - 1, i],
        reason: idle
          ? `cells ${i - 1} and ${i} are pixel-identical (IoU ${dup.iou.toFixed(3)}) — idle frames must differ subtly (weight shift / breath / head turn)`
          : `cell ${i} is a near-duplicate of cell ${i - 1} (IoU ${dup.iou.toFixed(2)}, centroidΔ ${dup.centroid.toFixed(3)}, profile ${dup.profileCos.toFixed(3)}) — draw a DISTINCT pose that advances the motion`,
      });
    }
  }

  // (d) phase-specific motion sanity.
  const facingMajority = majorityFacing(cellAlphaBuffers, cellW, cellH, threshold);
  if (groupName === "locomotion" && bodyPlan !== "flyer" && keypoints.length === 3) {
    const walk = detectWalkAlternation(cellAlphaBuffers, cellW, cellH);
    for (const f of walk.frozen) {
      findings.push({
        type: "FROZEN_LEGS",
        cells: f.pair,
        reason: `locomotion legs barely move between cells ${f.pair[0]} and ${f.pair[1]} (${pct(f.ratio)} of the leg band changed, < ${pct(walk.threshold)}) — draw clearly alternating strides`,
      });
    }
    // passing (middle) must not sit clearly higher than both strides.
    const [a, p, b] = keypoints;
    if (a.centroid && p.centroid && b.centroid) {
      const higherThanBoth =
        (a.centroid.y - p.centroid.y) / cellH > PASSING_LOWNESS_MARGIN &&
        (b.centroid.y - p.centroid.y) / cellH > PASSING_LOWNESS_MARGIN;
      if (higherThanBoth) {
        findings.push({
          type: "PASSING_NOT_LOWEST",
          cells: [1],
          reason: "cell 1 (passing) sits HIGHER than both strides — the passing pose should be the lowest point of the gait, body slightly lower with limbs gathered",
        });
      }
    }
  }

  if (groupName === "combat" && keypoints.length === 3) {
    const atk = detectAttackProgression(cellAlphaBuffers, cellW, cellH, facingMajority ?? "right");
    if (atk.valid === false) {
      findings.push({
        type: "WEAK_CONTACT",
        cells: [1],
        reason: `combat contact (cell 1) is not the reach peak (reach windup/contact/recover = ${atk.reach.join("/")}) — the strike-landing frame must extend furthest forward`,
      });
    }
  }

  if (groupName === "death" && keypoints.length === 3) {
    findings.push(...deathProgressionFindings(keypoints, cellH));
  }

  // facing → flip (non-blocking).
  if (facingMajority) {
    cellAlphaBuffers.forEach((buf, i) => {
      const f = detectFacing(buf, cellW, cellH, threshold);
      if ((f.facing === "left" || f.facing === "right") && f.facing !== facingMajority) {
        findings.push({
          type: "FLIP",
          cells: [i],
          reason: `cell ${i} faces ${f.facing}; group majority faces ${facingMajority}`,
        });
      }
    });
  }

  const blocking = findings.some((f) => f.type !== "FLIP");
  return { groupName, bodyPlan, perCell: keypoints, findings, blocking };
}

function majorityFacing(buffers, w, h, threshold) {
  const counts = { left: 0, right: 0 };
  for (const buf of buffers) {
    const f = detectFacing(buf, w, h, threshold);
    if (f.facing === "left" || f.facing === "right") counts[f.facing] += 1;
  }
  if (counts.left === 0 && counts.right === 0) return null;
  return counts.left >= counts.right ? "left" : "right";
}

// Death collapse must be progressive: the body sinks (top edge moves DOWN,
// i.e. top-y is non-decreasing) and flattens (aspect w/h non-decreasing)
// from recoil → falling → lying. A reversal beyond DEATH_MONOTONIC_TOL is
// a broken sequence (e.g. a "lying" frame standing taller than "falling").
function deathProgressionFindings(keypoints, cellH) {
  const out = [];
  const usable = keypoints.every((k) => k.bbox);
  if (!usable) return out; // MISSING already covers blank death frames
  const tops = keypoints.map((k) => k.top);
  const aspects = keypoints.map((k) => k.bbox.w / k.bbox.h);
  // top-y should be non-decreasing (body sinks toward the ground).
  for (let i = 1; i < tops.length; i += 1) {
    if ((tops[i - 1] - tops[i]) / cellH > DEATH_MONOTONIC_TOL) {
      out.push({
        type: "DEATH_NOT_PROGRESSIVE",
        cells: [i],
        reason: `death cell ${i} rises back UP (top edge moved up vs cell ${i - 1}) — each frame must be lower/more collapsed than the previous`,
      });
      break;
    }
  }
  // aspect should be non-decreasing (silhouette widens/flattens).
  for (let i = 1; i < aspects.length; i += 1) {
    if (aspects[i] + DEATH_MONOTONIC_TOL < aspects[i - 1]) {
      out.push({
        type: "DEATH_NOT_PROGRESSIVE",
        cells: [i],
        reason: `death cell ${i} is narrower/taller than cell ${i - 1} — the collapse should flatten (widen) toward the lying pose`,
      });
      break;
    }
  }
  return out;
}
