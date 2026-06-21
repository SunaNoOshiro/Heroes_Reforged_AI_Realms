// Evaluator dispatcher. Single entry point for all vision-LLM eval
// calls (sheet-QC, animation-flow, chroma re-check). Routes to one of:
//   - claude    (default; max-quality vision via `claude -p`)
//   - codex     (OpenAI Codex CLI — `codex exec`)
//   - gemini    (Google Gemini CLI — `gemini -p`)
//   - opencode  (stub; reserved for the OpenCode CLI when integrated)
//   - heuristic (deterministic; no LLM — wraps heuristicSheetActions)
//
// **CLI-only**: every backend spawns a CLI subprocess. Direct HTTP API
// calls are forbidden by `.agents/skills/asset-gen-loop/SKILL.md` § 6.A.
// New backends added here must wrap a CLI.
//
// Selection precedence (highest → lowest):
//   1. explicit `agent` parameter
//   2. EVALUATOR_AGENT env var
//   3. DEFAULT_AGENT constant ("claude")
//
// If the requested agent's CLI isn't installed, resolveEvaluatorWithFallback
// downgrades to the next backend in the fallback chain
// (e.g. claude → codex → heuristic) and returns the downgrade reason so
// callers can log it once.

import * as codexBackend from "./codex.mjs";
import * as claudeBackend from "./claude.mjs";
import * as geminiBackend from "./gemini.mjs";
import * as opencodeBackend from "./opencode.mjs";
import * as heuristicBackend from "./heuristic.mjs";

export const KNOWN_AGENTS = ["claude", "codex", "gemini", "opencode", "heuristic"];
export const DEFAULT_AGENT = "claude";

const BACKENDS = {
  claude: claudeBackend,
  codex: codexBackend,
  gemini: geminiBackend,
  opencode: opencodeBackend,
  heuristic: heuristicBackend,
};

const FALLBACK_CHAIN = {
  claude: ["codex", "gemini", "heuristic"],
  codex: ["claude", "gemini", "heuristic"],
  gemini: ["claude", "codex", "heuristic"],
  opencode: ["claude", "codex", "gemini", "heuristic"],
  heuristic: [],
};

// Per-process probe cache so the CLI --version probe doesn't fire on every call.
const PROBE_CACHE = new Map();

async function isAgentAvailable(agent, opts) {
  if (PROBE_CACHE.has(agent)) return PROBE_CACHE.get(agent);
  const backend = BACKENDS[agent];
  if (!backend?.probeAvailable) {
    PROBE_CACHE.set(agent, false);
    return false;
  }
  const ok = await backend.probeAvailable(opts);
  PROBE_CACHE.set(agent, !!ok);
  return !!ok;
}

export function resolveDefaultAgent({ explicit = null, env = process.env } = {}) {
  if (explicit && KNOWN_AGENTS.includes(explicit)) return explicit;
  const fromEnv = env?.EVALUATOR_AGENT;
  if (fromEnv && KNOWN_AGENTS.includes(fromEnv)) return fromEnv;
  return DEFAULT_AGENT;
}

export async function resolveEvaluatorWithFallback(requestedAgent, opts = {}) {
  const agent = resolveDefaultAgent({ explicit: requestedAgent });
  if (await isAgentAvailable(agent, opts)) {
    return { agent, downgradedFrom: null, reason: null };
  }
  for (const candidate of FALLBACK_CHAIN[agent] ?? []) {
    if (await isAgentAvailable(candidate, opts)) {
      return {
        agent: candidate,
        downgradedFrom: agent,
        reason: `${agent} CLI not available; falling back to ${candidate}`,
      };
    }
  }
  // Heuristic is always available, so we should never reach here unless
  // the caller passes a non-empty fallback chain that excludes heuristic.
  return {
    agent: "heuristic",
    downgradedFrom: agent,
    reason: `${agent} unavailable and no fallbacks available; using heuristic`,
  };
}

// Reset the probe cache. Test helper — production code should never
// call this.
export function _resetProbeCache() {
  PROBE_CACHE.clear();
}

export async function evaluateImage({
  agent = null,
  model = null,
  promptText,
  imagePath,
  timeoutSeconds = 240,
  // codex-specific
  codexBin = "codex",
  sandbox = "read-only",
  bypassApprovals = false,
  // claude-specific
  claudeBin = "claude",
  // gemini-specific
  geminiBin = "gemini",
  // opencode-specific
  opencodeBin = "opencode",
  // heuristic-specific
  heuristicInputs = null,
  // misc
  onAgentResolved = null,
} = {}) {
  const requested = resolveDefaultAgent({ explicit: agent });
  const { agent: chosen, downgradedFrom, reason: downgradeReason } = await resolveEvaluatorWithFallback(requested, {
    codexBin,
    claudeBin,
    geminiBin,
    opencodeBin,
  });
  if (typeof onAgentResolved === "function") {
    onAgentResolved({ chosen, requested, downgradedFrom, reason: downgradeReason });
  }
  const backend = BACKENDS[chosen];
  if (!backend?.evaluateImage) {
    return {
      ok: false,
      reason: `unknown evaluator agent: ${chosen}`,
      agent: chosen,
      downgradedFrom,
    };
  }
  const result = await backend.evaluateImage({
    promptText,
    imagePath,
    timeoutSeconds,
    codexBin,
    sandbox,
    bypassApprovals,
    claudeBin,
    geminiBin,
    opencodeBin,
    model,
    heuristicInputs,
  });
  return { ...result, downgradedFrom: downgradedFrom ?? null };
}
