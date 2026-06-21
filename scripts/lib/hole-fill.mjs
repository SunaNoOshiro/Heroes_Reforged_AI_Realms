// Interior-hole repair for chroma-keyed sprite strips.
//
// The chroma-key step can punch transparent holes INTO a creature when its
// body colours drift within the key's fuzz radius — e.g. the auroral hound's
// teal/azure aurora streaks vs a GREEN key produce a see-through "transparent
// head/face". A morphological Close only fills ~1-2 px holes and rounds off
// the silhouette outline; it cannot repair a muzzle-sized hole.
//
// This module finds TRUE interior holes — transparent pixels fully ENCLOSED
// by body, i.e. NOT reachable from the image border — and refills them:
// alpha → opaque, RGB inpainted from the surrounding body by iterative
// neighbour averaging (grassfire). Leg gaps and concavities that open to the
// border are EXTERIOR background and are left untouched, so the silhouette is
// preserved. This is chroma-agnostic and creature-agnostic: it repairs the
// casualty regardless of which key colour produced it, which is the only
// robust extraction fix for multi-hue creatures where no single chroma is
// collision-free.
//
// The pixel math is a pure function over an RGBA byte buffer so it is
// deterministic and unit-testable with no magick dependency; `repairImageHoles`
// shells to magick only to decode/encode the PNG.

import { spawnSync } from "node:child_process";

// alpha >= this counts as body (matches the assembler's 50% alpha threshold).
export const DEFAULT_ALPHA_OPAQUE = 128;
// A connected interior hole larger than this fraction of the body pixel count
// is treated as a genuine enclosed gap (e.g. a coiled tail's negative space),
// NOT a key casualty, and is left transparent. Key casualties are small
// relative to the body; real gaps are large.
export const DEFAULT_MAX_HOLE_AREA_FRAC = 0.12;
// Safety cap on grassfire inpaint passes (a hole of radius r fills in ~r
// passes; 256 covers any hole we would ever fill on a 4 K strip).
const MAX_FILL_PASSES = 256;

// computeExteriorMask — flood-fill transparent pixels reachable from the
// border (4-connected). Returns Uint8Array (1 = exterior background).
function computeExteriorMask(alpha, width, height, alphaOpaque) {
  const n = width * height;
  const exterior = new Uint8Array(n);
  const stack = [];
  const isTransparent = (idx) => alpha[idx] < alphaOpaque;
  const push = (idx) => {
    if (isTransparent(idx) && !exterior[idx]) {
      exterior[idx] = 1;
      stack.push(idx);
    }
  };
  for (let x = 0; x < width; x += 1) {
    push(x);
    push((height - 1) * width + x);
  }
  for (let y = 0; y < height; y += 1) {
    push(y * width);
    push(y * width + (width - 1));
  }
  while (stack.length > 0) {
    const idx = stack.pop();
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) push(idx - 1);
    if (x < width - 1) push(idx + 1);
    if (y > 0) push(idx - width);
    if (y < height - 1) push(idx + width);
  }
  return exterior;
}

// computeHoleMask — interior holes = transparent pixels NOT in the exterior
// set, EXCLUDING connected components larger than maxHoleAreaFrac × bodyPx
// (those are real enclosed gaps, not casualties). Returns
// { holes: Uint8Array (1 = fill me), bodyPx, holePx, skippedRegions }.
export function computeHoleMask(alpha, width, height, options = {}) {
  const alphaOpaque = Number.isFinite(options.alphaOpaque) ? options.alphaOpaque : DEFAULT_ALPHA_OPAQUE;
  const maxHoleAreaFrac = Number.isFinite(options.maxHoleAreaFrac) ? options.maxHoleAreaFrac : DEFAULT_MAX_HOLE_AREA_FRAC;
  const n = width * height;
  const isTransparent = (idx) => alpha[idx] < alphaOpaque;
  let bodyPx = 0;
  for (let idx = 0; idx < n; idx += 1) {
    if (!isTransparent(idx)) bodyPx += 1;
  }
  const exterior = computeExteriorMask(alpha, width, height, alphaOpaque);
  // Candidate interior-hole pixels.
  const candidate = new Uint8Array(n);
  for (let idx = 0; idx < n; idx += 1) {
    if (isTransparent(idx) && !exterior[idx]) candidate[idx] = 1;
  }
  // Label connected hole components (4-connected) so we can drop oversized
  // ones. visited reuses the candidate buffer's truthiness.
  const holes = new Uint8Array(n);
  const maxHoleArea = maxHoleAreaFrac > 0 && bodyPx > 0 ? maxHoleAreaFrac * bodyPx : Infinity;
  const labelStack = [];
  const seen = new Uint8Array(n);
  let holePx = 0;
  let skippedRegions = 0;
  for (let start = 0; start < n; start += 1) {
    if (!candidate[start] || seen[start]) continue;
    // BFS this component.
    labelStack.length = 0;
    labelStack.push(start);
    seen[start] = 1;
    const component = [start];
    while (labelStack.length > 0) {
      const idx = labelStack.pop();
      const x = idx % width;
      const y = (idx - x) / width;
      const visit = (nb) => {
        if (candidate[nb] && !seen[nb]) {
          seen[nb] = 1;
          labelStack.push(nb);
          component.push(nb);
        }
      };
      if (x > 0) visit(idx - 1);
      if (x < width - 1) visit(idx + 1);
      if (y > 0) visit(idx - width);
      if (y < height - 1) visit(idx + width);
    }
    if (component.length > maxHoleArea) {
      skippedRegions += 1;
      continue;
    }
    for (const idx of component) {
      holes[idx] = 1;
      holePx += 1;
    }
  }
  return { holes, bodyPx, holePx, skippedRegions };
}

// fillInteriorHolesRGBA — pure function. Given an RGBA byte buffer, fill
// interior holes in place on a COPY and return it. Hole alpha → 255; hole RGB
// is grassfire-inpainted from neighbouring body pixels (each pass, an unfilled
// hole pixel adjacent to ≥1 body/filled pixel takes the mean RGB of those
// neighbours). Returns { bytes, bodyPx, holePx, skippedRegions, passes }.
export function fillInteriorHolesRGBA(srcBytes, width, height, options = {}) {
  const n = width * height;
  if (srcBytes.length < n * 4) {
    throw new Error(`fillInteriorHolesRGBA: buffer too small (${srcBytes.length} < ${n * 4})`);
  }
  const alphaOpaque = Number.isFinite(options.alphaOpaque) ? options.alphaOpaque : DEFAULT_ALPHA_OPAQUE;
  const bytes = Uint8Array.from(srcBytes);
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) alpha[i] = bytes[i * 4 + 3];
  const { holes, bodyPx, holePx, skippedRegions } = computeHoleMask(alpha, width, height, options);
  if (holePx === 0) {
    return { bytes, bodyPx, holePx, skippedRegions, passes: 0 };
  }
  // "filled" tracks pixels that already have a usable colour: body pixels plus
  // hole pixels inpainted in a prior pass. Grassfire inward from the rim.
  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) filled[i] = alpha[i] >= alphaOpaque ? 1 : 0;
  let remaining = holePx;
  let passes = 0;
  while (remaining > 0 && passes < MAX_FILL_PASSES) {
    passes += 1;
    const newlyFilled = [];
    for (let idx = 0; idx < n; idx += 1) {
      if (!holes[idx] || filled[idx]) continue;
      const x = idx % width;
      const y = (idx - x) / width;
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      const sample = (nb) => {
        if (filled[nb]) {
          r += bytes[nb * 4];
          g += bytes[nb * 4 + 1];
          b += bytes[nb * 4 + 2];
          count += 1;
        }
      };
      if (x > 0) sample(idx - 1);
      if (x < width - 1) sample(idx + 1);
      if (y > 0) sample(idx - width);
      if (y < height - 1) sample(idx + width);
      if (count > 0) {
        bytes[idx * 4] = Math.round(r / count);
        bytes[idx * 4 + 1] = Math.round(g / count);
        bytes[idx * 4 + 2] = Math.round(b / count);
        bytes[idx * 4 + 3] = 255;
        newlyFilled.push(idx);
      }
    }
    if (newlyFilled.length === 0) break; // no rim progress — avoid infinite loop
    for (const idx of newlyFilled) filled[idx] = 1;
    remaining -= newlyFilled.length;
  }
  return { bytes, bodyPx, holePx, skippedRegions, passes };
}

// ---------- I/O wrapper ----------

function identify(inPng) {
  const r = spawnSync("magick", ["identify", "-format", "%w %h", inPng], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const [w, h] = r.stdout.trim().split(/\s+/).map(Number);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
}

// repairImageHoles — decode inPng → fill interior holes → encode to outPng.
// Returns { ok, holePx, bodyPx, skippedRegions, passes, reason }. ok=false
// (with a reason) when magick is unavailable or decode/encode fails — callers
// treat that as a no-op (presentation fallback), never a hard failure.
export function repairImageHoles(inPng, outPng, options = {}) {
  const dims = identify(inPng);
  if (!dims) return { ok: false, reason: "identify-failed" };
  const dump = spawnSync("magick", [inPng, "-depth", "8", "RGBA:-"], {
    encoding: "buffer",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (dump.status !== 0) return { ok: false, reason: "decode-failed" };
  const expected = dims.w * dims.h * 4;
  if (dump.stdout.length < expected) return { ok: false, reason: "short-buffer" };
  let result;
  try {
    result = fillInteriorHolesRGBA(dump.stdout, dims.w, dims.h, options);
  } catch (e) {
    return { ok: false, reason: `fill-crashed: ${e.message}` };
  }
  const enc = spawnSync(
    "magick",
    ["-depth", "8", "-size", `${dims.w}x${dims.h}`, "RGBA:-", outPng],
    { input: Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength) },
  );
  if (enc.status !== 0) return { ok: false, reason: "encode-failed" };
  return {
    ok: true,
    holePx: result.holePx,
    bodyPx: result.bodyPx,
    skippedRegions: result.skippedRegions,
    passes: result.passes,
  };
}
