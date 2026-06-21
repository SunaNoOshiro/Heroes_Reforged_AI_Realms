// Per-unit chroma resolution sidecar. The dynamic-chroma loop writes
// `<unitWorkDir>/chroma.json` after picking (or auto-swapping) the
// safest chroma for a unit; downstream sprite / portrait / icon
// generations read this first so they all see the same resolved
// chroma without round-tripping through the manifest.
//
// Sidecar shape:
//   {
//     "chosen": "magenta",
//     "reason": "auto-swap from green: teal pelt collision",
//     "swap_count": 1,
//     "candidate_scores": { "green": {...}, "magenta": {...}, "blue": {...} },
//     "updated_at": "2026-05-28T12:34:56.789Z"
//   }
//
// Precedence (highest → lowest) when resolving the chroma to use:
//   1. sidecar  ($UNIT_WORK/chroma.json)
//   2. asset    (asset._chroma)
//   3. defaults (pack._defaults._chroma)
//   4. fallback ("green")

import fs from "node:fs/promises";
import path from "node:path";

export const SIDECAR_FILENAME = "chroma.json";

export async function readSidecar(unitWorkDirAbs) {
  if (!unitWorkDirAbs) return null;
  const p = path.join(unitWorkDirAbs, SIDECAR_FILENAME);
  try {
    const raw = await fs.readFile(p, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.chosen === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeSidecar(unitWorkDirAbs, payload) {
  if (!unitWorkDirAbs) throw new Error("writeSidecar: unitWorkDirAbs is required");
  if (!payload || typeof payload.chosen !== "string") {
    throw new Error("writeSidecar: payload.chosen (string) is required");
  }
  await fs.mkdir(unitWorkDirAbs, { recursive: true });
  const target = path.join(unitWorkDirAbs, SIDECAR_FILENAME);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  const full = {
    chosen: payload.chosen,
    reason: payload.reason ?? "",
    swap_count: typeof payload.swap_count === "number" ? payload.swap_count : 0,
    candidate_scores: payload.candidate_scores ?? null,
    // `tried` accumulates every chroma this unit has been generated with, so
    // the auto-swap loop never ping-pongs back to a colour it already
    // abandoned (see runChromaAutoSwap's oscillation guard). Omitted when the
    // caller doesn't track it, for backward compat with existing sidecars.
    ...(Array.isArray(payload.tried) ? { tried: payload.tried } : {}),
    updated_at: new Date().toISOString(),
  };
  await fs.writeFile(tmp, `${JSON.stringify(full, null, 2)}\n`, "utf8");
  await fs.rename(tmp, target);
  return full;
}

// resolveChromaForAsset — precedence-respecting lookup. Returns the
// chroma name + a `source` tag so callers can log where it came from.
//
//   asset           — flattened asset (with _chroma + _pack merged in)
//   manifest        — full manifest (for pack defaults lookup)
//   unitWorkDirAbs  — optional; when set, sidecar is consulted first
export async function resolveChromaForAsset({ asset, manifest, unitWorkDirAbs = null }) {
  if (unitWorkDirAbs) {
    const sidecar = await readSidecar(unitWorkDirAbs);
    if (sidecar?.chosen) {
      return { chroma: sidecar.chosen, source: "sidecar", sidecar };
    }
  }
  if (asset?._chroma) {
    return { chroma: asset._chroma, source: "asset", sidecar: null };
  }
  // Pack defaults lookup. The flattened-asset already has _chroma from
  // _defaults merged in (see flattenAssets in assets.mjs), but if the
  // caller passed a non-merged asset we still cover the case.
  const pack = (manifest?.packs ?? []).find((p) => p.packId === asset?._pack);
  if (pack?._defaults?._chroma) {
    return { chroma: pack._defaults._chroma, source: "defaults", sidecar: null };
  }
  return { chroma: "green", source: "fallback", sidecar: null };
}
