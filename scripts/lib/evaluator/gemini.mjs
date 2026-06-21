// Gemini evaluator backend. Spawns Google's `gemini` CLI in print/
// non-interactive mode and lets the CLI handle image attachments via
// the @-path syntax in the prompt. CLI-only — no direct API calls.
//
// Reference: https://github.com/google-gemini/gemini-cli
//
// Result shape (compatible with codex/claude evaluateImage):
//   { ok: true,  rawText, capability: "image", agent: "gemini", model }
//   { ok: false, reason, exitStatus, stderrTail, capability: "image", agent: "gemini", model }
//
// Default model is `gemini-2.5-pro` (max-quality vision). Override with
// --evaluator-model=flash|pro|... for cheaper iteration.

import { spawnSync } from "node:child_process";

const MODEL_ALIASES = {
  pro: "gemini-2.5-pro",
  "2.5-pro": "gemini-2.5-pro",
  flash: "gemini-2.5-flash",
  "2.5-flash": "gemini-2.5-flash",
  "flash-lite": "gemini-2.5-flash-lite",
};

export const DEFAULT_MODEL = "gemini-2.5-pro";

function resolveModel(model) {
  if (!model) return DEFAULT_MODEL;
  return MODEL_ALIASES[model] ?? model;
}

export async function probeAvailable({ geminiBin = "gemini" } = {}) {
  const probe = spawnSync(geminiBin, ["--version"], {
    encoding: "utf8",
    timeout: 5 * 1000,
  });
  return probe.status === 0;
}

function tailText(s, maxBytes = 4096) {
  if (typeof s !== "string") return "";
  if (s.length <= maxBytes) return s;
  return `…[truncated]…\n${s.slice(-maxBytes)}`;
}

export async function evaluateImage({
  promptText,
  imagePath,
  geminiBin = "gemini",
  model = null,
  timeoutSeconds = 240,
}) {
  if (!promptText) throw new Error("gemini.evaluateImage: promptText is required");
  if (!imagePath) throw new Error("gemini.evaluateImage: imagePath is required");
  const resolvedModel = resolveModel(model);

  // Gemini CLI accepts `@<path>` references inside the prompt body to
  // attach files — the CLI reads the file and includes it as a
  // multimodal part. Embed the image path that way so the CLI handles
  // the upload uniformly across image / audio / pdf inputs.
  const wrappedPrompt = `${promptText}

Evaluate the image attached below and return your JSON response.

@${imagePath}`;

  const args = [
    "-p", wrappedPrompt,
    "--model", resolvedModel,
  ];

  const r = spawnSync(geminiBin, args, {
    encoding: "utf8",
    timeout: timeoutSeconds * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });

  const baseFail = { capability: "image", agent: "gemini", model: resolvedModel };
  if (r.error && r.error.code === "ETIMEDOUT") {
    return { ok: false, reason: `gemini -p timed out after ${timeoutSeconds}s`, exitStatus: null, stderrTail: tailText(r.stderr), ...baseFail };
  }
  if (r.error) {
    return { ok: false, reason: `gemini spawn error: ${r.error.message}`, exitStatus: null, stderrTail: tailText(r.stderr), ...baseFail };
  }
  if (r.status !== 0) {
    return { ok: false, reason: `gemini -p exited ${r.status}`, exitStatus: r.status, stderrTail: tailText(r.stderr), ...baseFail };
  }
  const rawText = (r.stdout ?? "").trim();
  if (!rawText) {
    return { ok: false, reason: "gemini returned empty output", exitStatus: r.status, stderrTail: tailText(r.stderr), ...baseFail };
  }
  return { ok: true, rawText, capability: "image", agent: "gemini", model: resolvedModel };
}
