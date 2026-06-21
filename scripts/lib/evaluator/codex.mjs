// Codex evaluator backend. Lifted from sheet-vision.mjs evalSheetWithCodex
// (2026-05-28). Behavior is byte-identical to the legacy single-backend
// path; the evaluator dispatcher in ./index.mjs routes the same call
// shape across this, claude.mjs, gemini.mjs, opencode.mjs, and
// heuristic.mjs (all CLI-only — no HTTP API backends).
//
// Image input: probes codex --help once per (codex binary version),
// caches the result at .tmp/.codex-vision-cap. Uses `-i <png>` when
// supported, falls back to a base64 data URL inside the prompt.
//
// Result shape (same as legacy evalSheetWithCodex):
//   { ok: true,  rawText, capability, agent: "codex" }
//   { ok: false, reason, exitStatus, stderrTail, capability, agent: "codex" }

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { repoRoot } from "../repo-utils.mjs";

const CODEX_VISION_CAP_CACHE = path.join(repoRoot, ".tmp", ".codex-vision-cap");

export async function probeAvailable({ codexBin = "codex" } = {}) {
  const probe = spawnSync(codexBin, ["--version"], {
    encoding: "utf8",
    timeout: 5 * 1000,
  });
  return probe.status === 0;
}

async function detectVisionCapability({ codexBin }) {
  const binPath = codexBin || "codex";
  const versionProbe = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: 10 * 1000,
  });
  const codexVersion = versionProbe.status === 0
    ? (versionProbe.stdout || versionProbe.stderr || "").trim().slice(0, 200)
    : "(unknown)";

  try {
    const cached = JSON.parse(await fs.readFile(CODEX_VISION_CAP_CACHE, "utf8"));
    if ((cached.capability === "image" || cached.capability === "base64")
        && cached.codexVersion === codexVersion) {
      return cached.capability;
    }
  } catch {
    // cache miss / parse error / version mismatch — fall through to re-probe
  }

  const probe = spawnSync(binPath, ["exec", "--help"], {
    encoding: "utf8",
    timeout: 10 * 1000,
  });
  const combined = `${probe.stdout || ""}\n${probe.stderr || ""}`;
  const capability = (probe.status === 0 && /(^|\s)-i,?\s|--image\b|--attach\b|--vision\b/i.test(combined))
    ? "image"
    : "base64";

  try {
    await fs.mkdir(path.dirname(CODEX_VISION_CAP_CACHE), { recursive: true });
    await fs.writeFile(
      CODEX_VISION_CAP_CACHE,
      `${JSON.stringify({ capability, codexVersion, probedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // best-effort cache
  }
  return capability;
}

function tailText(s, maxBytes = 4096) {
  if (typeof s !== "string") return "";
  if (s.length <= maxBytes) return s;
  return `…[truncated]…\n${s.slice(-maxBytes)}`;
}

export async function evaluateImage({
  promptText,
  imagePath,
  codexBin = "codex",
  sandbox = "read-only",
  bypassApprovals = false,
  timeoutSeconds = 240,
}) {
  if (!promptText) throw new Error("codex.evaluateImage: promptText is required");
  if (!imagePath) throw new Error("codex.evaluateImage: imagePath is required");
  const capability = await detectVisionCapability({ codexBin });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "evaluator-codex-"));
  const lastMessagePath = path.join(tmpDir, "last.txt");
  try {
    const args = [
      "exec",
      "--cd", repoRoot,
      "--ephemeral",
      "--json",
      "-s", sandbox,
      "-o", lastMessagePath,
      "--skip-git-repo-check",
    ];
    if (bypassApprovals) args.push("--dangerously-bypass-approvals-and-sandbox");
    if (capability === "image") {
      args.push("-i", imagePath);
    }
    args.push("-");
    let input = promptText;
    if (capability === "base64") {
      const png = await fs.readFile(imagePath);
      const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
      input = `${promptText}\n\n<sheet_image_base64_data_url>\n${dataUrl}\n</sheet_image_base64_data_url>\n`;
    }
    const r = spawnSync(codexBin, args, {
      encoding: "utf8",
      input,
      timeout: timeoutSeconds * 1000,
    });
    if (r.error && r.error.code === "ETIMEDOUT") {
      return { ok: false, reason: `codex exec timed out after ${timeoutSeconds}s`, exitStatus: null, stderrTail: tailText(r.stderr), capability, agent: "codex" };
    }
    if (r.status !== 0) {
      return {
        ok: false,
        reason: `codex exec exited ${r.status}`,
        exitStatus: r.status,
        stderrTail: tailText(r.stderr),
        capability,
        agent: "codex",
      };
    }
    let rawText;
    try {
      rawText = await fs.readFile(lastMessagePath, "utf8");
    } catch (e) {
      return { ok: false, reason: `failed to read last-message: ${e.message}`, exitStatus: r.status, stderrTail: tailText(r.stderr), capability, agent: "codex" };
    }
    if (!rawText || rawText.trim().length === 0) {
      return { ok: false, reason: "codex returned empty last-message", exitStatus: r.status, stderrTail: tailText(r.stderr), capability, agent: "codex" };
    }
    return { ok: true, rawText, capability, agent: "codex" };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}
