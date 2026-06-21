// Unit tests for scripts/lib/evaluator/* — the dispatch layer + the
// heuristic backend. We don't exercise the codex / claude subprocess
// backends here (those need real CLIs); the dispatcher's fallback
// behavior is verified by setting CODEX_BIN/CLAUDE_BIN to absolute
// paths that don't exist and asserting the chain falls back to
// heuristic with a logged downgrade reason.

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import {
  evaluateImage,
  resolveDefaultAgent,
  resolveEvaluatorWithFallback,
  KNOWN_AGENTS,
  DEFAULT_AGENT,
  _resetProbeCache,
} from "../lib/evaluator/index.mjs";
import { evaluateImage as heuristicEvaluate } from "../lib/evaluator/heuristic.mjs";

describe("evaluator/index.mjs — dispatch + resolution", () => {
  beforeEach(() => {
    _resetProbeCache();
  });

  test("DEFAULT_AGENT is claude", () => {
    assert.equal(DEFAULT_AGENT, "claude");
  });

  test("KNOWN_AGENTS covers the five CLI-based backends", () => {
    assert.deepEqual([...KNOWN_AGENTS].sort(), ["claude", "codex", "gemini", "heuristic", "opencode"].sort());
  });

  test("resolveDefaultAgent honors explicit", () => {
    assert.equal(resolveDefaultAgent({ explicit: "codex" }), "codex");
    assert.equal(resolveDefaultAgent({ explicit: "heuristic" }), "heuristic");
  });

  test("resolveDefaultAgent falls back to env var", () => {
    assert.equal(
      resolveDefaultAgent({ explicit: null, env: { EVALUATOR_AGENT: "codex" } }),
      "codex",
    );
  });

  test("resolveDefaultAgent ignores unknown explicit + env", () => {
    assert.equal(
      resolveDefaultAgent({ explicit: "nonexistent", env: { EVALUATOR_AGENT: "alsobad" } }),
      "claude",
    );
  });

  test("resolveDefaultAgent default is claude", () => {
    assert.equal(resolveDefaultAgent({ explicit: null, env: {} }), "claude");
  });

  test("resolveEvaluatorWithFallback returns heuristic when all CLI bins unavailable", async () => {
    const r = await resolveEvaluatorWithFallback("claude", {
      codexBin: "/nonexistent/codex-bin",
      claudeBin: "/nonexistent/claude-bin",
      geminiBin: "/nonexistent/gemini-bin",
      opencodeBin: "/nonexistent/opencode-bin",
    });
    assert.equal(r.agent, "heuristic");
    assert.equal(r.downgradedFrom, "claude");
    assert.ok(typeof r.reason === "string" && r.reason.length > 0);
  });

  test("resolveEvaluatorWithFallback keeps heuristic when requested", async () => {
    const r = await resolveEvaluatorWithFallback("heuristic", {});
    assert.equal(r.agent, "heuristic");
    assert.equal(r.downgradedFrom, null);
  });
});

describe("evaluator/heuristic.mjs — deterministic backend", () => {
  test("requires heuristicInputs", async () => {
    const r = await heuristicEvaluate({});
    assert.equal(r.ok, false);
    assert.ok(/heuristicInputs/.test(r.reason));
    assert.equal(r.agent, "heuristic");
  });

  test("requires measurements array inside heuristicInputs", async () => {
    const r = await heuristicEvaluate({ heuristicInputs: { measurements: null } });
    assert.equal(r.ok, false);
    assert.ok(/measurements/.test(r.reason));
  });

  test("produces an action envelope round-trippable through parseSheetEvalResponse", async () => {
    // Synthetic measurements: 3 cells in one group, one obviously
    // oversized (forces a `rescale` action from heuristicSheetActions).
    const cells = [
      { index: 0, group: "idle", intent: "idle-A" },
      { index: 1, group: "idle", intent: "idle-B" },
      { index: 2, group: "idle", intent: "neutral" },
    ];
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 60, h: 60, x: 0, y: 0 }, area: 3600, bodyBbox: { w: 50, h: 60, x: 0, y: 0 } },
      { index: 1, row: 0, col: 1, bbox: { w: 62, h: 62, x: 0, y: 0 }, area: 3800, bodyBbox: { w: 52, h: 62, x: 0, y: 0 } },
      { index: 2, row: 0, col: 2, bbox: { w: 90, h: 90, x: 0, y: 0 }, area: 8000, bodyBbox: { w: 85, h: 90, x: 0, y: 0 } },
    ];
    const r = await heuristicEvaluate({
      heuristicInputs: {
        measurements,
        cells,
        sheetDims: { w: 288, h: 96, cellW: 96, cellH: 96 },
        options: { cellH: 96 },
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.agent, "heuristic");
    assert.equal(r.capability, "heuristic");
    const parsed = JSON.parse(r.rawText);
    assert.ok(Array.isArray(parsed.actions));
    assert.equal(parsed.notes, "heuristic backend (deterministic; no LLM)");
  });
});

describe("evaluator/index.mjs — evaluateImage end-to-end (heuristic)", () => {
  beforeEach(() => {
    _resetProbeCache();
  });

  test("end-to-end dispatch into heuristic backend", async () => {
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 60, h: 60, x: 0, y: 0 }, area: 3600, bodyBbox: { w: 50, h: 60, x: 0, y: 0 } },
      { index: 1, row: 0, col: 1, bbox: { w: 62, h: 62, x: 0, y: 0 }, area: 3800, bodyBbox: { w: 52, h: 62, x: 0, y: 0 } },
      { index: 2, row: 0, col: 2, bbox: { w: 64, h: 64, x: 0, y: 0 }, area: 4000, bodyBbox: { w: 54, h: 64, x: 0, y: 0 } },
    ];
    const r = await evaluateImage({
      agent: "heuristic",
      promptText: "ignored by heuristic backend",
      imagePath: "/dev/null",   // heuristic backend doesn't read the image
      heuristicInputs: {
        measurements,
        cells: [
          { index: 0, group: "idle", intent: "idle-A" },
          { index: 1, group: "idle", intent: "idle-B" },
          { index: 2, group: "idle", intent: "neutral" },
        ],
        sheetDims: { w: 288, h: 96, cellW: 96, cellH: 96 },
        options: { cellH: 96 },
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.agent, "heuristic");
    assert.equal(r.downgradedFrom, null);
  });

  test("falls back to heuristic when all CLI bins missing", async () => {
    let resolvedAgent = null;
    let downgradeReason = null;
    const measurements = [
      { index: 0, row: 0, col: 0, bbox: { w: 60, h: 60, x: 0, y: 0 }, area: 3600, bodyBbox: { w: 50, h: 60, x: 0, y: 0 } },
    ];
    const r = await evaluateImage({
      agent: "claude",
      claudeBin: "/nonexistent/claude-bin",
      codexBin: "/nonexistent/codex-bin",
      geminiBin: "/nonexistent/gemini-bin",
      opencodeBin: "/nonexistent/opencode-bin",
      promptText: "test",
      imagePath: "/dev/null",
      heuristicInputs: {
        measurements,
        cells: [{ index: 0, group: "idle", intent: "idle-A" }],
        sheetDims: { w: 96, h: 96, cellW: 96, cellH: 96 },
        options: { cellH: 96 },
      },
      onAgentResolved: ({ chosen, downgradedFrom, reason }) => {
        resolvedAgent = chosen;
        downgradeReason = reason;
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.agent, "heuristic");
    assert.equal(resolvedAgent, "heuristic");
    assert.ok(typeof downgradeReason === "string" && downgradeReason.length > 0);
  });
});
