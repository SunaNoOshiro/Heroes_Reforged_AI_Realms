// Claude evaluator backend. Spawns `claude -p <prompt>` in print/non-
// interactive mode and lets Claude's built-in Read tool load the image
// from the embedded path. Default model is opus-4-7 (max-quality vision);
// override with --evaluator-model=sonnet|haiku for cheaper iteration.
//
// Result shape (compatible with codex.mjs evaluateImage):
//   { ok: true,  rawText, capability: "image", agent: "claude", model }
//   { ok: false, reason, exitStatus, stderrTail, capability: "image", agent: "claude", model }

import { spawnSync } from "node:child_process";

const MODEL_ALIASES = {
  opus: "claude-opus-4-7",
  "opus-4-7": "claude-opus-4-7",
  sonnet: "claude-sonnet-4-6",
  "sonnet-4-6": "claude-sonnet-4-6",
  haiku: "claude-haiku-4-5",
  "haiku-4-5": "claude-haiku-4-5",
};

export const DEFAULT_MODEL = "claude-opus-4-7";

function resolveModel(model) {
  if (!model) return DEFAULT_MODEL;
  return MODEL_ALIASES[model] ?? model;
}

export async function probeAvailable({ claudeBin = "claude" } = {}) {
  const probe = spawnSync(claudeBin, ["--version"], {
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

function extractResultText(stdout) {
  // claude -p --output-format json wraps the result in:
  //   { "type": "result", "subtype": "success", "result": "<assistant text>", ... }
  // For robustness we accept either: a top-level { result } object, the
  // last-line JSON envelope, or raw assistant text. Tolerate either.
  if (!stdout || stdout.trim().length === 0) return "";
  try {
    const parsed = JSON.parse(stdout);
    if (typeof parsed?.result === "string") return parsed.result;
    if (typeof parsed?.message?.content === "string") return parsed.message.content;
  } catch {
    // fall through to last-line / raw text
  }
  const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
  try {
    const parsedLast = JSON.parse(lastLine);
    if (typeof parsedLast?.result === "string") return parsedLast.result;
  } catch {
    // fall through
  }
  return stdout;
}

export async function evaluateImage({
  promptText,
  imagePath,
  claudeBin = "claude",
  model = null,
  timeoutSeconds = 240,
}) {
  if (!promptText) throw new Error("claude.evaluateImage: promptText is required");
  if (!imagePath) throw new Error("claude.evaluateImage: imagePath is required");
  const resolvedModel = resolveModel(model);

  // The image path is embedded so Claude's Read tool can load it. The
  // explicit instruction prevents Claude from asking the user for the
  // image.
  const wrappedPrompt = `${promptText}

The image to evaluate is at: ${imagePath}
Read that image with the Read tool, then return your JSON response.`;

  const args = [
    "-p", wrappedPrompt,
    "--output-format", "json",
    "--allowed-tools", "Read",
    "--model", resolvedModel,
  ];

  const r = spawnSync(claudeBin, args, {
    encoding: "utf8",
    timeout: timeoutSeconds * 1000,
    maxBuffer: 32 * 1024 * 1024, // 32 MB — claude --output-format json can be large
  });

  const baseFail = { capability: "image", agent: "claude", model: resolvedModel };
  if (r.error && r.error.code === "ETIMEDOUT") {
    return { ok: false, reason: `claude -p timed out after ${timeoutSeconds}s`, exitStatus: null, stderrTail: tailText(r.stderr), ...baseFail };
  }
  if (r.error) {
    return { ok: false, reason: `claude spawn error: ${r.error.message}`, exitStatus: null, stderrTail: tailText(r.stderr), ...baseFail };
  }
  if (r.status !== 0) {
    return { ok: false, reason: `claude -p exited ${r.status}`, exitStatus: r.status, stderrTail: tailText(r.stderr), ...baseFail };
  }
  const rawText = extractResultText(r.stdout);
  if (!rawText || rawText.trim().length === 0) {
    return { ok: false, reason: "claude returned empty result", exitStatus: r.status, stderrTail: tailText(r.stderr), ...baseFail };
  }
  return { ok: true, rawText, capability: "image", agent: "claude", model: resolvedModel };
}
