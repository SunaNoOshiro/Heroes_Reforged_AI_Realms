// Per-group QC loop orchestration. Runs eval-animation on a strip,
// derives actions from the diagnostic, applies them (flip-cell /
// override-cell / regen-group), re-evaluates, repeats up to
// MAX_QC_RETRIES. Returns the accepted strip path + the final
// diagnostic.
//
// `onDecide` is the LLM-judgment hook: the driver passes a callback
// that takes the diagnostic and returns a list of actions. For
// deterministic / test mode, use `autoDecide` (maps the
// eval-animation `recommendations` array directly to actions). For
// Codex-driven mode, the driver passes a callback that runs a Codex
// turn with the diagnostic prompt and parses Codex's JSON response.
//
// The loop is OFFLINE w.r.t. the existing codex driver — it operates
// on already-generated strip PNGs. Wire-up into the driver is a
// post-Codex hook (driver lets Codex generate the strips, then runs
// this loop per strip before final assembly).

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "./repo-utils.mjs";

export const DEFAULT_MAX_QC_RETRIES = 3;

const ASSETS_SCRIPT = path.join(repoRoot, "scripts", "assets.mjs");

// Run eval-animation as a subprocess and return its diagnostic JSON.
// `--no-debug-bundle` is set so per-iteration evaluation doesn't
// pollute .tmp/debug/; the loop writes its own consolidated bundle.
export function runEvalAnimation({ stripPath, groupName, cellCount = 3, facing }) {
  const args = [
    ASSETS_SCRIPT, "eval-animation", stripPath,
    `--group=${groupName}`,
    `--cells=${cellCount}`,
    "--no-debug-bundle",
    "--json",
  ];
  if (facing) args.push(`--facing=${facing}`);
  const r = spawnSync(process.execPath, args, { encoding: "utf8" });
  // Exit code can be 0 (clean) or 1 (flagged); both produce valid JSON
  // on stdout. Anything else is a real error.
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(`eval-animation failed (status ${r.status}): ${r.stderr || r.stdout}`);
  }
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new Error(`eval-animation produced unparseable JSON. Args: ${JSON.stringify(args)}. Status: ${r.status}. Stdout bytes: ${r.stdout?.length ?? 0}. Stderr: ${r.stderr?.slice(0, 400)}`);
  }
}

// Deterministic decision policy — map the heuristic `recommendations`
// directly to actions. Codex-decide replaces this with LLM judgment.
export function autoDecide(diagnostic) {
  return (diagnostic.recommendations ?? []).map((rec) => ({
    type: rec.action,         // "flip" | "regen" | "override"
    target: rec.target,       // cell index OR group name
    reason: rec.reason,
  }));
}

// Truncate stdout/stderr to a manageable size for debug logs. 8 KB is
// plenty for one CLI's actionable output.
function tailOutput(s, maxBytes = 8192) {
  if (typeof s !== "string") return "";
  if (s.length <= maxBytes) return s;
  return `…[truncated ${s.length - maxBytes} bytes prefix]…\n${s.slice(-maxBytes)}`;
}

// Apply a single action. Mutates the strip path for "flip", mutates
// the manifest for "override", and (when `opts.autoRegen` is true)
// invokes the codex driver synchronously for "regen".
//
// Returns `{ result, spawn }` where:
//   result is one of:
//     - string: a new strip path (flip / regen produced a new file)
//     - null:   the action mutated state without changing the strip path (override)
//     - { regenRequested: true }: regen was requested but auto-regen
//       is disabled; loop should exit so operator can resolve.
//   spawn is the captured spawn details (status + tails + args) or null
//   if no subprocess was invoked. Used by runQcLoop for debug bundles
//   so failed CLI calls leave an actionable trace.
async function applyAction(action, stripPath, opts) {
  const captureSpawn = (r, args) => ({
    status: r?.status ?? null,
    stdoutTail: tailOutput(r?.stdout ?? ""),
    stderrTail: tailOutput(r?.stderr ?? ""),
    args,
  });
  switch (action.type) {
    case "flip": {
      const baseName = path.basename(stripPath, path.extname(stripPath));
      const dirName = path.dirname(stripPath);
      const newStrip = path.join(dirName, `${baseName}.flip-c${action.target}.png`);
      const args = [
        ASSETS_SCRIPT, "flip-cell", stripPath,
        `--cell=${action.target}`,
        `--out=${newStrip}`,
        `--cells=${opts.cellCount ?? 3}`,
      ];
      const r = spawnSync(process.execPath, args, { encoding: "utf8" });
      const spawn = captureSpawn(r, args);
      if (r.status !== 0) {
        const err = new Error(`flip-cell failed: ${r.stderr || r.stdout}`);
        err.spawn = spawn;
        throw err;
      }
      return { result: newStrip, spawn };
    }
    case "override": {
      // The sheet-vision response uses `cell` as a top-level field
      // (cleaner shape); the legacy heuristic-driven action shape uses
      // `target.cell`. Accept BOTH.
      const cell = typeof action.target === "object"
        ? action.target.cell
        : (action.cell ?? action.target);
      const src = (action.target && typeof action.target === "object") ? action.target : action;
      const flags = [];
      if (typeof src.target_fill === "number") flags.push(`--target-fill=${src.target_fill}`);
      if (typeof src.padding_px === "number") flags.push(`--padding-px=${src.padding_px}`);
      if (src.direction) flags.push(`--direction=${src.direction}`);
      if (typeof src.airborne === "boolean") flags.push(`--airborne=${src.airborne}`);
      if (flags.length === 0) return { result: null, spawn: null };
      const args = [ASSETS_SCRIPT, "override-cell", opts.assetId, `--cell=${cell}`, ...flags];
      const r = spawnSync(process.execPath, args, { encoding: "utf8" });
      const spawn = captureSpawn(r, args);
      if (r.status !== 0) {
        const err = new Error(`override-cell failed: ${r.stderr || r.stdout}`);
        err.spawn = spawn;
        throw err;
      }
      return { result: null, spawn };
    }
    case "rescale": {
      // Sheet-vision rescale action: { type, cell, relative_size }.
      // Mapped to `override-cell --multiply-target-fill` which reads
      // the current effective target_fill (override > template >
      // default), multiplies, clamps, writes.
      const cell = typeof action.target === "object" ? action.target.cell : (action.cell ?? action.target);
      const factor = typeof action.relative_size === "number"
        ? action.relative_size
        : (action.target && typeof action.target === "object" ? action.target.relative_size : undefined);
      if (!Number.isInteger(cell) || cell < 0 || !(factor > 0)) {
        return { result: null, spawn: null };
      }
      const args = [
        ASSETS_SCRIPT, "override-cell", opts.assetId,
        `--cell=${cell}`,
        `--multiply-target-fill=${factor}`,
      ];
      const r = spawnSync(process.execPath, args, { encoding: "utf8" });
      const spawn = captureSpawn(r, args);
      if (r.status !== 0) {
        const err = new Error(`rescale (override-cell --multiply-target-fill) failed: ${r.stderr || r.stdout}`);
        err.spawn = spawn;
        throw err;
      }
      return { result: null, spawn };
    }
    case "regen": {
      if (!opts.autoRegen) {
        // Default behavior: signal regen to the loop, which exits
        // and lets the operator resolve manually.
        return { result: { regenRequested: true, group: action.target }, spawn: null };
      }
      // Auto-regen: invoke the codex driver synchronously, scoped to
      // ONE group. The driver's --only-group mode bypasses the
      // ledger-pending filter and skips its own QC loop (--skip-qc)
      // so we don't recursively QC inside a regen. After it returns,
      // the new strip is at the same path the original used — we
      // return that path and the outer loop re-evaluates.
      const args = [
        ASSETS_SCRIPT, "regen-group", opts.assetId,
        `--group=${action.target}`,
        "--apply",
        ...(opts.codexBin ? ["--codex-bin", opts.codexBin] : []),
        ...(opts.regenTimeoutSeconds ? ["--timeout", String(opts.regenTimeoutSeconds)] : []),
      ];
      const r = spawnSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "inherit", "inherit"] });
      // stdio "inherit" for stdout/stderr means r.stdout/r.stderr are
      // null here. We still capture status + args.
      const spawn = captureSpawn(r, args);
      if (r.status !== 0) {
        const err = new Error(`regen-group --apply failed for ${opts.assetId} group=${action.target} (exit ${r.status})`);
        err.spawn = spawn;
        throw err;
      }
      // The driver writes the new strip to its canonical path. Same
      // path as the input — the QC loop's next eval will read it.
      return { result: stripPath, spawn };
    }
    default:
      throw new Error(`unknown QC action type: ${action.type}`);
  }
}

export async function runQcLoop({
  stripPath,
  groupName,
  assetId,
  cellCount = 3,
  facing,
  maxRetries = DEFAULT_MAX_QC_RETRIES,
  onDecide = autoDecide,
  debugDir,
  autoRegen = false,
  codexBin,
  regenTimeoutSeconds,
}) {
  if (!stripPath) throw new Error("runQcLoop: stripPath is required");
  if (!groupName) throw new Error("runQcLoop: groupName is required");
  if (!assetId) throw new Error("runQcLoop: assetId is required");

  let currentStrip = stripPath;
  let attempt = 0;
  let lastDiagnostic = null;
  const log = [];

  if (debugDir) await fs.mkdir(debugDir, { recursive: true });

  while (attempt < maxRetries) {
    attempt += 1;
    const diagnostic = runEvalAnimation({
      stripPath: currentStrip,
      groupName,
      cellCount,
      facing,
    });
    lastDiagnostic = diagnostic;
    log.push({ attempt, kind: "eval", flags: diagnostic.flags, strip: currentStrip });

    if (debugDir) {
      await fs.writeFile(
        path.join(debugDir, `attempt-${attempt}-diag.json`),
        `${JSON.stringify(diagnostic, null, 2)}\n`,
        "utf8",
      );
      await fs.copyFile(currentStrip, path.join(debugDir, `attempt-${attempt}-strip.png`));
    }

    if (diagnostic.flags.length === 0) {
      const result = {
        accepted: true,
        attempts: attempt,
        acceptedStripPath: currentStrip,
        diagnostic,
        log,
      };
      if (debugDir) await writeLogManifest(debugDir, result);
      return result;
    }

    const actions = await onDecide(diagnostic);
    if (!actions || actions.length === 0) {
      const result = {
        accepted: false,
        attempts: attempt,
        acceptedStripPath: currentStrip,
        diagnostic,
        log,
        reason: "decision returned no actions",
      };
      if (debugDir) await writeLogManifest(debugDir, result);
      return result;
    }

    let regenRequested = false;
    const attemptActionResults = [];
    for (const action of actions) {
      let r;
      try {
        r = await applyAction(action, currentStrip, {
          assetId,
          cellCount,
          autoRegen,
          codexBin,
          regenTimeoutSeconds,
        });
      } catch (e) {
        // applyAction throws on CLI failure; record the spawn detail
        // attached to the error (if any) before re-throwing so the
        // debug bundle still captures what we tried.
        attemptActionResults.push({ action, spawn: e.spawn ?? null, error: e.message });
        log.push({ attempt, kind: "action-failed", action, error: e.message, spawn: e.spawn ?? null });
        throw e;
      }
      attemptActionResults.push({ action, spawn: r.spawn ?? null, result: r.result });
      log.push({ attempt, kind: "action", action, spawn: r.spawn ?? null });
      if (typeof r.result === "string") {
        currentStrip = r.result;
      } else if (r.result && r.result.regenRequested) {
        regenRequested = true;
      }
    }
    if (debugDir) {
      await fs.writeFile(
        path.join(debugDir, `attempt-${attempt}-action-results.json`),
        `${JSON.stringify(attemptActionResults, null, 2)}\n`,
        "utf8",
      );
    }
    if (regenRequested) {
      // autoRegen is OFF — exit so the operator manually reruns the
      // codex driver (driver records this as a partial outcome).
      const result = {
        accepted: false,
        attempts: attempt,
        acceptedStripPath: currentStrip,
        diagnostic,
        log,
        reason: "regen requested but --qc-auto-regen is OFF (operator must rerun the codex driver scoped to this group, or pass --qc-auto-regen to let the loop do it)",
      };
      if (debugDir) await writeLogManifest(debugDir, result);
      return result;
    }
  }

  const result = {
    accepted: false,
    attempts: attempt,
    acceptedStripPath: currentStrip,
    diagnostic: lastDiagnostic,
    log,
    reason: "max retries exceeded",
  };
  if (debugDir) await writeLogManifest(debugDir, result);
  return result;
}

async function writeLogManifest(debugDir, result) {
  await fs.writeFile(
    path.join(debugDir, "qc-loop-log.json"),
    `${JSON.stringify({
      accepted: result.accepted,
      attempts: result.attempts,
      acceptedStripPath: result.acceptedStripPath,
      reason: result.reason ?? null,
      log: result.log,
    }, null, 2)}\n`,
    "utf8",
  );
}

