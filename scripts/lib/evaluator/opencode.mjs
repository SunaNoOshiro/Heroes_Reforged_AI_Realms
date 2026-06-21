// OpenCode evaluator backend — stub. Reserved slot for the `opencode`
// CLI (https://opencode.ai) once it ships and we add a CLI integration.
// Keeps the dispatcher's backend table complete so callers can pass
// --evaluator-agent=opencode without index.mjs throwing on unknown
// agent. Real implementation will mirror the claude/gemini shape
// (spawn `opencode -p "<prompt>"` with image path attached, parse JSON
// stdout).
//
// CLI-only — like every other backend in this directory, no direct
// HTTP API calls are permitted (`.agents/skills/asset-gen-loop/SKILL.md`
// § 6.A enforces "no API fallback").

import { spawnSync } from "node:child_process";

export async function probeAvailable({ opencodeBin = "opencode" } = {}) {
  const probe = spawnSync(opencodeBin, ["--version"], {
    encoding: "utf8",
    timeout: 5 * 1000,
  });
  return probe.status === 0;
}

export async function evaluateImage() {
  return {
    ok: false,
    reason: "opencode evaluator backend is not yet implemented; use --evaluator-agent=claude|codex|gemini|heuristic",
    capability: "image",
    agent: "opencode",
  };
}
