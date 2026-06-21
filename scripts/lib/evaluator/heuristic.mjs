// Heuristic evaluator backend. Deterministic — no LLM, no spawn.
// Wraps the existing heuristicSheetActions in sheet-vision.mjs and
// packages the result in the same JSON envelope the codex/claude
// backends produce, so parseSheetEvalResponse round-trips uniformly.
//
// The caller passes the measurements + cells + sheetDims via
// `heuristicInputs`; promptText is accepted but ignored (the heuristic
// is fully driven by the structured measurements).
//
// Result shape:
//   { ok: true, rawText: '<json>', capability: "heuristic", agent: "heuristic" }
//   { ok: false, reason } when heuristicInputs is missing

import { heuristicSheetActions } from "../sheet-vision.mjs";

export async function probeAvailable() {
  // Heuristic backend has no external dependency — always available.
  return true;
}

export async function evaluateImage({ heuristicInputs }) {
  if (!heuristicInputs || typeof heuristicInputs !== "object") {
    return {
      ok: false,
      reason: "heuristic backend requires heuristicInputs={ measurements, cells, sheetDims, options }",
      capability: "heuristic",
      agent: "heuristic",
    };
  }
  const { measurements, cells = null, sheetDims = null, options = {} } = heuristicInputs;
  if (!Array.isArray(measurements)) {
    return {
      ok: false,
      reason: "heuristic backend requires heuristicInputs.measurements (array)",
      capability: "heuristic",
      agent: "heuristic",
    };
  }
  const result = heuristicSheetActions({ measurements, cells, sheetDims, options });
  const envelope = {
    actions: result.actions ?? [],
    ok_cells: [],
    notes: "heuristic backend (deterministic; no LLM)",
  };
  return {
    ok: true,
    rawText: JSON.stringify(envelope),
    capability: "heuristic",
    agent: "heuristic",
  };
}
