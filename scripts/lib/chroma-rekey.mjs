// General chroma RE-KEY from a RAW (un-keyed) strip.
//
// The agent's `remove_chroma_key.py` was eating the soft fur edges of dark
// creatures (the keyed strip showed see-through holes + chewed outlines).
// This is a CONSERVATIVE replacement done with ImageMagick on the raw strip:
//   1. a fuzz-bounded key that removes the background WITHOUT biting into the
//      anti-aliased subject edge (default fuzz is deliberately modest), then
//   2. an ADAPTIVE despill that removes the colored rim the key leaves
//      behind — clamping whichever channels are HIGH in the key color toward
//      the average of the LOW channels (green → clamp G to (R+B)/2,
//      blue → clamp B to (R+G)/2, magenta → clamp R and B to G).
//
// The key COLOR comes from the unit's manifest chroma (green/magenta/blue) —
// nothing is hardcoded to a single creature, so it generalizes across the
// pack. `fuzzPct` is a named, overridable parameter (not an inline magic
// number); the default is the value validated on the dark-fur case.

import { spawnSync } from "node:child_process";

// Chroma NAME → solid key hex. Mirrors CHROMA_PROFILES.<name>.chroma in
// seed-sprite-template.mjs (the three keys the picker chooses among).
export const CHROMA_HEX = Object.freeze({
  green: "#00ff00",
  magenta: "#ff00ff",
  blue: "#0000ff",
});

// Default key fuzz. Modest on purpose: a larger radius starts erasing the
// subject's soft edge (the original eaten-edge failure). Tunable per unit.
export const DEFAULT_REKEY_FUZZ_PCT = 18;

// Resolve a chroma NAME or hex string to a "#rrggbb" hex (lowercase).
export function resolveKeyHex(chroma) {
  if (typeof chroma !== "string" || !chroma) return null;
  const named = CHROMA_HEX[chroma.toLowerCase()];
  if (named) return named;
  const m = /^#?([0-9a-f]{6})$/i.exec(chroma.trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

// Build the adaptive despill `-channel/-fx` args for a pure key color: for
// each channel that is HIGH (>=128) in the key, clamp it (in-channel `u`) to
// the average of the LOW (<128) channels. Returns [] for a non-pure key
// (no clean high/low split) so the caller just skips despill.
export function buildDespillArgs(keyHex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(keyHex ?? "");
  if (!m) return [];
  const channels = [["R", "r"], ["G", "g"], ["B", "b"]];
  const vals = [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  const low = channels.filter((_, i) => vals[i] < 128).map((c) => c[1]);
  const high = channels.filter((_, i) => vals[i] >= 128);
  if (low.length === 0 || high.length === 0) return [];
  const lowAvg = low.length === 1 ? low[0] : `(${low.join("+")})/${low.length}.0`;
  const args = [];
  for (const [C] of high) {
    args.push("-channel", C, "-fx", `min(u,${lowAvg})`);
  }
  args.push("+channel");
  return args;
}

// Default hue-dominance margin (in 0..1). A pixel is killed when the key's
// HIGH channel(s) beat EVERY low channel by at least this much. Lowered from
// 0.12 → 0.06 (≈15/255): the AI REDRAWS the cell-guide dashes in a DARK
// desaturated green (measured `srgb(12,31,12)`, g−r≈0.075), so a 0.12 margin
// sailed right past them. 0.06 catches the dark guides while neutral fur
// (g ≤ r, e.g. `srgb(23,19,19)`) and orange embers (r-dominant) stay well
// clear. Green-chroma is only ever assigned to NON-green creatures (green
// subjects use magenta), so dark fur is never green-lopsided. Verified
// visually per strip — the death strip (darkest fur) is the adversarial case.
export const DEFAULT_HUE_KILL_MARGIN = 0.06;

// Build a hue-DOMINANCE alpha kill for a pure key color: set alpha to 0
// wherever the key's HIGH channel(s) exceed EVERY low channel by `margin`,
// catching ALL shades of the key hue (bright background AND dark guide lines)
// that the distance `-fuzz` key misses. For GREEN keys it also kills the
// anti-aliased TEAL fringe (r≈0, g & b both elevated) where a dark subject
// blends into the green background — the dominance AND-clause misses that
// because g is not > the raised b. The teal term is gated to r<0.06 so yellow
// subject fur (r high, b low) is never caught. Returns [] for a non-pure key.
export function buildHueKillArgs(keyHex, margin = DEFAULT_HUE_KILL_MARGIN) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(keyHex ?? "");
  if (!m) return [];
  const ch = [["r", parseInt(m[1], 16)], ["g", parseInt(m[2], 16)], ["b", parseInt(m[3], 16)]];
  const high = ch.filter((c) => c[1] >= 128).map((c) => c[0]);
  const low = ch.filter((c) => c[1] < 128).map((c) => c[0]);
  if (high.length === 0 || low.length === 0) return [];
  const dom = [];
  for (const h of high) for (const l of low) dom.push(`${h}>${l}+${margin}`);
  const clauses = [`(${dom.join(" && ")})`];
  if (high.length === 1 && high[0] === "g") {
    clauses.push("(r<0.06 && g>r+0.10 && b>r+0.06)");
  }
  return ["-channel", "A", "-fx", `(${clauses.join(" || ")})?0:a`, "+channel"];
}

// Full magick argument vector: conservative key + hue-dominance kill (for
// dark guide lines the distance key misses) + adaptive despill.
export function buildRekeyArgs(rawPath, outPath, { keyHex, fuzzPct = DEFAULT_REKEY_FUZZ_PCT } = {}) {
  return [
    rawPath,
    "-fuzz", `${fuzzPct}%`,
    "-transparent", keyHex,
    ...buildHueKillArgs(keyHex),
    ...buildDespillArgs(keyHex),
    outPath,
  ];
}

// Detect the actual background/key color by sampling the raw's top-left
// corner (always pure chroma — outside any cell safe zone). This is the
// GROUND TRUTH: the manifest/sidecar chroma can be stale or wrong vs what
// the strip was actually generated on (e.g. auroral_hound's sidecar said
// "green" while the raw was magenta). Returns "#rrggbb" or null.
export function detectKeyHex(rawPath) {
  const r = spawnSync("magick", [rawPath, "-crop", "30x30+0+0", "+repage", "-resize", "1x1", "txt:"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const m = /#([0-9a-f]{6})/i.exec(r.stdout ?? "");
  return m ? `#${m[1].toLowerCase()}` : null;
}

// Run the re-key. The key color is taken from the RAW itself (auto-detected
// background) so it can't be fooled by a stale manifest chroma; the `chroma`
// name/hex (if given) is only a fallback when detection fails.
export function rekeyStrip(rawPath, outPath, { chroma, fuzzPct = DEFAULT_REKEY_FUZZ_PCT } = {}) {
  const detected = detectKeyHex(rawPath);
  const keyHex = detected ?? resolveKeyHex(chroma);
  if (!keyHex) return { ok: false, reason: `could not detect key color and no valid chroma fallback (${chroma})` };
  const r = spawnSync("magick", buildRekeyArgs(rawPath, outPath, { keyHex, fuzzPct }), { encoding: "utf8" });
  return { ok: r.status === 0, keyHex, fuzzPct, detected: Boolean(detected), stderr: r.stderr ?? "" };
}
