// Dynamic chroma selection. Pure module — no I/O except for the
// magick-shell call inside countCollisionPixels.
//
// Pipeline:
//   1. extractHexColorsFromPrompt — pull body/accessory/weapon hexes
//      from the assets:prompt output's Palette / signature_detail /
//      weapons / hair_eyes blocks.
//   2. pickChromaProfile — maximin distance over candidate profiles.
//      Tie-break to the manifest-preferred profile within tieEpsilon.
//   3. countCollisionPixels — empirical fuzz-opaque count on the
//      generated reference's alpha PNG. Tells us how many CHARACTER
//      pixels would be erased by remove_chroma_key for a given chroma.
//   4. empiricalRecheck — returns { safe, suggested } based on the
//      collision math.

import { spawnSync } from "node:child_process";

// Mirrors CHROMA_PROFILES in seed-sprite-template.mjs (single source of
// truth for chroma hex). Re-exported here as a stable input to the
// picker so test fixtures can override.
export const DEFAULT_PROFILES = {
  green:   { chroma: "#00ff00" },
  magenta: { chroma: "#ff00ff" },
  blue:    { chroma: "#0000ff" },
};

// Default thresholds — tuned for Emberwild + Auroral palette analysis.
// See plan: /Users/.../plans/implement-all-sugested-fixes-shimmering-mitten.md
//
// SAFE_THRESHOLD=200: the deterministic pre-pick skips the empirical
// re-check ONLY when even the CLOSEST body color is ≥ 200 RGB from the
// chosen chroma. 200 chosen because: a unit palette declares e.g. teal
// #00ffaa (170 RGB from green) but the AI paints iridescent
// HIGHLIGHTS around teal that drift toward #00ff80 (~127 RGB from
// green) — still inside the chroma-key fuzz. 200 RGB on the declared
// palette gives ~80 RGB of margin for AI-introduced highlights to drift.
export const DEFAULT_SAFE_THRESHOLD = 200;
export const DEFAULT_TIE_EPSILON = 15;        // tie-break tolerance vs manifest preference
export const DEFAULT_COLLISION_TOLERANCE = 80; // matches fuzz radius used by remove_chroma_key.py --despill
export const DEFAULT_MAX_COLLISION_PX = 500;
export const DEFAULT_MAX_COLLISION_FRACTION = 0.02;
// RAW-mode background exclusion (2026-05-30). When the recheck runs on
// the RAW (pre-key) reference — the only image where over-extraction
// casualties are still visible — "body" is defined by EXCLUDING the
// solid chroma fill instead of reading the (not-yet-computed) alpha. A
// pixel within this RGB radius of the fill color is treated as pure
// background. 32 swallows the flat fill + its tight anti-alias noise
// while leaving genuine fur that merely DRIFTS toward the chroma (the
// ~40-80 RGB highlights the key would erase) counted as a casualty.
export const DEFAULT_BG_EXCLUDE_RADIUS = 32;
// Relative-improvement swap trigger (2026-05-30). The absolute fraction
// gate (≥2% of body) misses the common "transparent head" case where
// green eats ~1.3% of an iridescent pelt — real holes, but under the
// floor. If the current chroma erases a non-trivial count (> maxPx) AND
// a different chroma would erase at most this FRACTION of that, swap:
// an 8× safer option is worth taking even below the absolute floor.
export const DEFAULT_REL_IMPROVEMENT_FACTOR = 0.5;

// ---------- HEX EXTRACTION ----------

// Pulls every #rrggbb in the prompt text. Only the Palette /
// signature_detail / weapons / hair_eyes blocks contain hexes (the
// chroma profile line is the only other place but our pickChromaProfile
// caller passes manifestPreferred separately so we don't need to filter
// it here). Deduped, normalized to lowercase.
export function extractHexColorsFromPrompt(promptText) {
  if (typeof promptText !== "string") return [];
  const matches = promptText.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
  const seen = new Set();
  const out = [];
  for (const raw of matches) {
    const norm = raw.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

// ---------- PROFILE PICKING ----------

function parseHex(hex) {
  if (typeof hex !== "string") return null;
  const h = hex.startsWith("#") ? hex.slice(1) : hex;
  if (h.length !== 6) return null;
  const r = Number.parseInt(h.slice(0, 2), 16);
  const g = Number.parseInt(h.slice(2, 4), 16);
  const b = Number.parseInt(h.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  return { r, g, b };
}

export function rgbDistance(hexA, hexB) {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  if (!a || !b) return Number.POSITIVE_INFINITY;
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// pickChromaProfile — maximin distance over candidate profiles.
// Inputs:
//   unitHexes        : string[]  (hex colors found on the subject)
//   candidateProfiles: { name: { chroma: hex, ... } }  (defaults to CHROMA_PROFILES)
//   manifestPreferred: string | null   (the manifest's current _chroma)
//   safeThreshold    : number   (min-distance ≥ this → safe without empirical re-check)
//   tieEpsilon       : number   (within this many RGB units of the winner, prefer manifest)
// Output:
//   { chosen, scores: { name: minDistance }, safeWithoutEmpirical, reason }
export function pickChromaProfile({
  unitHexes,
  candidateProfiles = DEFAULT_PROFILES,
  manifestPreferred = null,
  safeThreshold = DEFAULT_SAFE_THRESHOLD,
  tieEpsilon = DEFAULT_TIE_EPSILON,
} = {}) {
  if (!Array.isArray(unitHexes)) {
    throw new Error("pickChromaProfile: unitHexes must be an array of hex strings");
  }
  const scores = {};
  for (const [name, profile] of Object.entries(candidateProfiles)) {
    if (!profile?.chroma) continue;
    if (unitHexes.length === 0) {
      scores[name] = Number.POSITIVE_INFINITY;
      continue;
    }
    let minDist = Number.POSITIVE_INFINITY;
    let closestHex = null;
    for (const hex of unitHexes) {
      const d = rgbDistance(profile.chroma, hex);
      if (d < minDist) {
        minDist = d;
        closestHex = hex;
      }
    }
    scores[name] = { minDistance: minDist, closestHex };
  }

  // Maximin: profile with the largest "min distance to any body color".
  const sorted = Object.entries(scores)
    .map(([name, s]) => ({ name, minDistance: typeof s === "object" ? s.minDistance : s, closestHex: typeof s === "object" ? s.closestHex : null }))
    .sort((a, b) => b.minDistance - a.minDistance);

  if (sorted.length === 0) {
    return { chosen: manifestPreferred ?? "green", scores, safeWithoutEmpirical: false, reason: "no candidate profiles supplied" };
  }
  const winner = sorted[0];
  let chosen = winner.name;
  let reason;
  // Tie-break: if manifestPreferred is within tieEpsilon of the winner's
  // score, prefer it (keeps the manifest stable when it's already good).
  if (manifestPreferred && manifestPreferred !== winner.name) {
    const preferred = sorted.find((x) => x.name === manifestPreferred);
    if (preferred && winner.minDistance - preferred.minDistance <= tieEpsilon) {
      chosen = manifestPreferred;
      reason = `manifest preference (${manifestPreferred} min-dist ${preferred.minDistance.toFixed(1)}) within tieEpsilon=${tieEpsilon} of winner (${winner.name} min-dist ${winner.minDistance.toFixed(1)})`;
    }
  }
  if (!reason) {
    if (winner.closestHex) {
      reason = `maximin pick: ${winner.name} (chroma ${candidateProfiles[winner.name].chroma}) is min-dist ${winner.minDistance.toFixed(1)} from closest body color ${winner.closestHex}`;
    } else {
      reason = `maximin pick: ${winner.name} (chroma ${candidateProfiles[winner.name].chroma})`;
    }
  }
  const chosenScore = sorted.find((x) => x.name === chosen)?.minDistance ?? 0;
  return {
    chosen,
    scores: Object.fromEntries(sorted.map(({ name, minDistance, closestHex }) => [name, { minDistance, closestHex }])),
    safeWithoutEmpirical: chosenScore >= safeThreshold,
    reason,
  };
}

// ---------- EMPIRICAL COLLISION ----------

// countCollisionPixels — dumps the image as raw RGBA via `magick stream`
// and counts BODY pixels whose color is within Euclidean RGB `tolerance`
// of `chromaHex` (i.e. pixels the chroma-key WOULD erase). Pure-JS scan
// keeps the math reliable (no fragile multi-stage magick chain) and
// avoids fuzz-percentage-vs-RGB conversion ambiguity.
//
// Two modes of defining "body":
//   • ALPHA mode (default, backgroundHex omitted): the image is already
//     chroma-keyed, so body = opaque pixels (alpha ≥ 50%). NOTE: this
//     CANNOT see over-extraction casualties — they were already erased
//     to transparent — so it always reports the keyed result as clean.
//   • RAW mode (backgroundHex provided): the image still has its solid
//     chroma fill, so body = pixels NOT within backgroundExcludeRadius
//     of that fill. This is the ONLY way to measure casualties on the
//     PRE-key image, where the alpha cutout hasn't yet hidden them.
//
// Returns: { collisionPx, bodyPx, fraction }
//   collisionPx — character pixels that chroma-key WOULD erase
//   bodyPx      — total body pixels (opaque, or non-background in RAW)
//   fraction    — collisionPx / bodyPx, or 0 when bodyPx === 0
//
// Returns null if magick isn't on PATH or the stream dump fails.
export function countCollisionPixels({
  alphaPng,
  chromaHex,
  tolerance = DEFAULT_COLLISION_TOLERANCE,
  backgroundHex = null,
  backgroundExcludeRadius = DEFAULT_BG_EXCLUDE_RADIUS,
}) {
  const rgba = dumpRgbaBytes(alphaPng);
  if (!rgba) return null;
  const target = parseHex(chromaHex);
  if (!target) return null;
  const bg = backgroundHex ? parseHex(backgroundHex) : null;
  const bytes = rgba.bytes;
  let bodyPx = 0;
  let collisionPx = 0;
  const tolSq = tolerance * tolerance;
  const bgExclSq = backgroundExcludeRadius * backgroundExcludeRadius;
  for (let i = 0; i < bytes.length; i += 4) {
    if (bg) {
      // RAW mode: skip the solid chroma fill; everything else is body.
      const bdr = bytes[i] - bg.r;
      const bdg = bytes[i + 1] - bg.g;
      const bdb = bytes[i + 2] - bg.b;
      if (bdr * bdr + bdg * bdg + bdb * bdb <= bgExclSq) continue;
    } else if (bytes[i + 3] < 128) {
      // ALPHA mode: sub-50% alpha = not body.
      continue;
    }
    bodyPx += 1;
    const dr = bytes[i] - target.r;
    const dg = bytes[i + 1] - target.g;
    const db = bytes[i + 2] - target.b;
    if (dr * dr + dg * dg + db * db <= tolSq) collisionPx += 1;
  }
  return {
    collisionPx,
    bodyPx,
    fraction: bodyPx > 0 ? collisionPx / bodyPx : 0,
  };
}

function dumpRgbaBytes(alphaPng) {
  const r = spawnSync("magick", [alphaPng, "-depth", "8", "RGBA:-"], {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024, // 256 MB — 1024x1024 RGBA is 4 MB, well within
  });
  if (r.status !== 0) return null;
  return { bytes: r.stdout };
}

// empiricalRecheck — given a generated reference's alpha PNG and the
// CURRENT chroma profile, decide whether to swap.
//
// Returns:
//   { safe, suggested, scoreboard }
//     safe       — true if currentChroma collision is below the limit
//     suggested  — string profile name to swap to, or null
//                  (only set when current is unsafe AND a strictly-safer
//                  alternative exists)
//     scoreboard — { [profileName]: { collisionPx, bodyPx, fraction } | null }
export function empiricalRecheck({
  alphaPng,
  profiles = DEFAULT_PROFILES,
  currentChroma,
  tolerance = DEFAULT_COLLISION_TOLERANCE,
  maxCollisionPx = DEFAULT_MAX_COLLISION_PX,
  maxCollisionFraction = DEFAULT_MAX_COLLISION_FRACTION,
  backgroundHex = null,
  backgroundExcludeRadius = DEFAULT_BG_EXCLUDE_RADIUS,
  relImprovementFactor = DEFAULT_REL_IMPROVEMENT_FACTOR,
} = {}) {
  if (!currentChroma) {
    throw new Error("empiricalRecheck: currentChroma is required");
  }
  const scoreboard = {};
  for (const [name, profile] of Object.entries(profiles)) {
    if (!profile?.chroma) {
      scoreboard[name] = null;
      continue;
    }
    scoreboard[name] = countCollisionPixels({
      alphaPng,
      chromaHex: profile.chroma,
      tolerance,
      backgroundHex,
      backgroundExcludeRadius,
    });
  }
  const currentScore = scoreboard[currentChroma];
  if (!currentScore) {
    // measurement failed — be conservative: report unsafe with no suggestion.
    return { safe: false, suggested: null, scoreboard, reason: "current-chroma measurement failed" };
  }
  // Pick the strictly-safer profile with the FEWEST collision pixels —
  // computed first because the relative-improvement gate needs it.
  let bestName = null;
  let bestScore = currentScore;
  for (const [name, score] of Object.entries(scoreboard)) {
    if (!score || name === currentChroma) continue;
    if (score.collisionPx < bestScore.collisionPx) {
      bestName = name;
      bestScore = score;
    }
  }
  // Two ways the current chroma is unsafe:
  //   absolute — erases a large FRACTION of the body (the obvious case).
  //   relative — erases a non-trivial COUNT and a different chroma would
  //     erase ≤ relImprovementFactor of that. Originally meant to catch
  //     the "transparent head" case where green eats ~1.3% of an
  //     iridescent pelt (under the 2% floor) while another chroma eats
  //     fewer. SET relImprovementFactor <= 0 TO DISABLE IT: the gate is
  //     fooled by chroma BLEED — an alternative measured on the current
  //     chroma's bled image reads ~0 px (its own bleed is absent), so
  //     `0 <= current * factor` holds for ANY non-negative factor unless
  //     we short-circuit on factor <= 0. The driver disables it (relying
  //     on the assembler's interior-hole fill for sub-2% casualties); a
  //     positive factor restores the original strictly-safer-alternative
  //     behaviour for callers that want it.
  const absoluteUnsafe = currentScore.collisionPx > maxCollisionPx
    && currentScore.fraction > maxCollisionFraction;
  const relativeUnsafe = relImprovementFactor > 0
    && currentScore.collisionPx > maxCollisionPx
    && bestName !== null
    && bestScore.collisionPx <= currentScore.collisionPx * relImprovementFactor;
  if (!absoluteUnsafe && !relativeUnsafe) {
    return { safe: true, suggested: null, scoreboard, reason: `current chroma ${currentChroma} safe (collision=${currentScore.collisionPx}px frac=${currentScore.fraction.toFixed(4)})` };
  }
  const gate = absoluteUnsafe ? "absolute" : "relative";
  return {
    safe: false,
    suggested: bestName,
    scoreboard,
    reason: bestName
      ? `current ${currentChroma} unsafe [${gate}] (collision=${currentScore.collisionPx}px frac=${currentScore.fraction.toFixed(4)}); suggested ${bestName} (collision=${bestScore.collisionPx}px frac=${bestScore.fraction.toFixed(4)})`
      : `current ${currentChroma} unsafe but no safer alternative found`,
  };
}
