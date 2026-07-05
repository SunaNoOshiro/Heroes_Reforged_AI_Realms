// task-loop-driver — drive the autonomous implementation loop, ONE TASK
// per fresh `claude -p` session.
//
// Problem this solves: a single long-running agent session hits token /
// context limits partway through a 235-task backlog. Fix (same pattern as
// scripts/assets-codex-driver.mjs): spawn a fresh headless agent per task.
// Each session has a clean context and its own budget; the driver is a thin,
// deterministic supervisor that NEVER edits source — it only selects the next
// task, spawns the agent, and audits the ledger delta the agent produced.
//
// Doctrine for the agent side lives in .agents/skills/task-impl-loop/SKILL.md
// and the runbook docs/planning/agent-implementation-loop.md. This driver
// duplicates none of it.
//
// Usage:
//   node scripts/task-loop-driver.mjs [options]     (dry-run by default)
//   npm run tasks:loop -- --execute --once          (run exactly one task)
//   npm run tasks:loop -- --execute                 (run until drained/HALT)
//
// Options:
//   --execute                    actually spawn agents (default: dry-run, no spawn)
//   --once                       run a single iteration then stop
//   --phase <p>                  backlog phase to drain (default: mvp)
//   --max-consecutive-failures N HALT after N stuck/no-progress in a row (default 3)
//   --max-budget-usd N           per-task spend cap passed to claude (default 25)
//   --model <alias>              model for the spawned agent (default: opus)
//   --claude-bin <path>          claude binary (default: claude on PATH)
//   --runs-dir <path>            scratch root (default: .tmp/agent-loop)
//
// Exit codes: 0 queue drained (COMPLETE) · 1 HALT (systemic/env/integrity)
//             · 2 invocation error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const LEDGER_PATH = "tasks/task-status.json";
const SETTINGS_PATH = ".agents/settings.json";
const PLANNING_DOC = "docs/planning/agent-implementation-loop.md";
const REQUIRED_NODE_MAJOR = 22;

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

/** Run a command, capturing output. Never throws; returns a result record. */
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

/** `npm run --silent <script> -- <args>` → result record. */
function npmRun(script, args = []) {
  return sh("npm", ["run", "--silent", script, "--", ...args]);
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Atomic JSON write (tmp + rename) so a crash never leaves a torn file. */
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function appendLine(path, line) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${line}\n`, { flag: "a" });
}

function nowIso() {
  return new Date().toISOString();
}

function log(msg) {
  process.stderr.write(`[task-loop] ${msg}\n`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const cfg = {
    execute: false,
    once: false,
    phase: "mvp",
    maxConsecutiveFailures: 3,
    maxBudgetUsd: 25,
    model: "opus",
    claudeBin: "claude",
    runsDir: ".tmp/agent-loop",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--execute": cfg.execute = true; break;
      case "--once": cfg.once = true; break;
      case "--phase": cfg.phase = next(); break;
      case "--max-consecutive-failures": cfg.maxConsecutiveFailures = Number(next()); break;
      case "--max-budget-usd": cfg.maxBudgetUsd = Number(next()); break;
      case "--model": cfg.model = next(); break;
      case "--claude-bin": cfg.claudeBin = next(); break;
      case "--runs-dir": cfg.runsDir = next(); break;
      case "--help": case "-h": cfg.help = true; break;
      default:
        if (a?.startsWith("--")) { throw new InvocationError(`unknown flag: ${a}`); }
    }
  }
  return cfg;
}

class InvocationError extends Error {}
class HaltError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------------------------------------------------------------------------
// preflight — refuse to run in an unsafe environment
// ---------------------------------------------------------------------------

function denyListPresent() {
  const settings = readJson(SETTINGS_PATH, {});
  const deny = settings?.permissions?.deny;
  return Array.isArray(deny) && deny.length > 0;
}

function preflight(cfg) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major !== REQUIRED_NODE_MAJOR) {
    throw new HaltError("ENV", `node ${process.versions.node}; repo engines require v${REQUIRED_NODE_MAJOR}.x (run \`nvm use 22\`)`);
  }
  if (cfg.execute && !denyListPresent()) {
    throw new HaltError("INTEGRITY", `${SETTINGS_PATH} has no permissions.deny list; restore it before an unattended run (see ${PLANNING_DOC} §1)`);
  }
  const ledger = npmRun("validate:status-ledger");
  if (ledger.code !== 0) {
    throw new HaltError("INTEGRITY", `validate:status-ledger failed:\n${ledger.stdout}${ledger.stderr}`);
  }
}

// ---------------------------------------------------------------------------
// task selection
// ---------------------------------------------------------------------------

function pickNext() {
  const r = npmRun("tasks:pick", ["--json"]);
  const parsed = readJsonLoose(r.stdout);
  return parsed && parsed.id ? parsed : null;
}

function mvpReadyIds(phase) {
  const r = npmRun("tasks:next", [`--phase=${phase}`, "--json"]);
  const parsed = readJsonLoose(r.stdout);
  // tasks:next --json → { phase, counts, inProgress:[...], ready:[{id,...}] }
  const rows = Array.isArray(parsed) ? parsed : parsed?.ready ?? parsed?.tasks ?? [];
  return new Set(rows.map((t) => t.id).filter(Boolean));
}

/** tasks:* print the id on stdout and diagnostics on stderr; tolerate extra lines. */
function readJsonLoose(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) { return null; }
  try { return JSON.parse(trimmed); } catch { /* fall through */ }
  const start = trimmed.indexOf("{") === -1 ? trimmed.indexOf("[") : trimmed.indexOf("{");
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return null;
}

/**
 * Decide what this iteration should do. `implement` ids outside the mvp ready
 * set mean the phase queue is drained (tasks:pick falls through to later
 * phases; this driver stays in-phase).
 */
function decideIteration(pick, phase) {
  if (!pick) { return { kind: "complete" }; }
  if (pick.action === "continue") { return { kind: "task", action: "continue", id: pick.id }; }
  if (pick.action === "revalidate") { return { kind: "task", action: "revalidate", id: pick.id }; }
  if (pick.action === "implement") {
    const ready = mvpReadyIds(phase);
    if (!ready.has(pick.id)) { return { kind: "complete" }; }
    return { kind: "task", action: "implement", id: pick.id };
  }
  return { kind: "complete" };
}

// ---------------------------------------------------------------------------
// agent invocation
// ---------------------------------------------------------------------------

function buildPrompt(id, action) {
  const verb = {
    implement: "Implement this task end to end",
    continue: "Resume this interrupted task from wherever it left off",
    revalidate: "Revalidate this pre-gate task",
  }[action];
  return [
    `You are implementing EXACTLY ONE backlog task: ${id}`,
    "",
    `${verb}. Invoke the \`task-impl-loop\` skill and follow it exactly.`,
    "Delegate all gate doctrine to the task-tdd / structural-checks / mutation-test skills.",
    "Do not touch any other task. Do not exceed this task's Owned Paths.",
    "Record completion ONLY by making `npm run tasks:done` (or `tasks:revalidate`)",
    "pass, or `npm run tasks:blocked` if you must give up per the skill's STUCK protocol.",
    "Never use --no-verify, never edit a restricted file, never hand-edit the ledger.",
    "",
    `Runbook: ${PLANNING_DOC}`,
  ].join("\n");
}

function buildClaudeArgs(cfg) {
  return [
    "-p",
    "--output-format", "json",
    "--permission-mode", "acceptEdits", // enforces the deny list; never bypassPermissions
    "--model", cfg.model,
    "--max-budget-usd", String(cfg.maxBudgetUsd),
    "--append-system-prompt",
    "You are a task-loop implementer. One task only. The restored .agents/settings.json deny list is authoritative; if a change seems to require a denied file, STOP and block the task.",
  ];
}

function runAgent(cfg, id, action) {
  const prompt = buildPrompt(id, action);
  const args = buildClaudeArgs(cfg);
  if (!cfg.execute) {
    log(`DRY-RUN — would spawn: ${cfg.claudeBin} ${args.join(" ")}`);
    log(`DRY-RUN — prompt (stdin):\n${prompt}\n`);
    return { code: 0, dryRun: true };
  }
  log(`spawning agent for ${id} (${action})`);
  const r = sh(cfg.claudeBin, args, { input: prompt, stdio: ["pipe", "inherit", "inherit"] });
  if (r.error) { throw new HaltError("ENV", `failed to spawn ${cfg.claudeBin}: ${r.error.message}`); }
  return r;
}

// ---------------------------------------------------------------------------
// ledger audit — the driver decides success, not the agent
// ---------------------------------------------------------------------------

function statusOf(ledger, id) {
  return ledger?.[id]?.status ?? ledger?.tasks?.[id]?.status ?? "planned";
}

function auditDelta(id) {
  const status = statusOf(readJson(LEDGER_PATH, {}), id);
  if (status === "done") { return "done"; }
  if (status === "blocked") { return "blocked"; }
  return "no-progress"; // still planned / in-progress: the agent did not finish
}

// ---------------------------------------------------------------------------
// checkpoint + reporting
// ---------------------------------------------------------------------------

function checkpointPath(cfg) { return join(cfg.runsDir, "checkpoint.json"); }
function reportPath(cfg) { return join(cfg.runsDir, "run-report.md"); }
function haltPath(cfg) { return join(cfg.runsDir, "HALT.json"); }

function loadCounters(cfg) {
  const cp = readJson(checkpointPath(cfg), null);
  return cp?.counters ?? { tasksDone: 0, stuck: [], consecutiveFailures: 0 };
}

function saveCheckpoint(cfg, current, counters) {
  writeJsonAtomic(checkpointPath(cfg), {
    schemaVersion: 1,
    updatedAt: nowIso(),
    current,
    counters,
  });
}

function writeHalt(cfg, code, message, taskId) {
  writeJsonAtomic(haltPath(cfg), { code, reason: message, taskId: taskId ?? null, ts: nowIso() });
  appendLine(reportPath(cfg), `HALT(${code}) ${message}`);
}

// ---------------------------------------------------------------------------
// main loop
// ---------------------------------------------------------------------------

function runOneIteration(cfg, counters) {
  const pick = pickNext();
  const decision = decideIteration(pick, cfg.phase);
  if (decision.kind === "complete") { return { done: true }; }

  const { id, action } = decision;
  log(`iteration → ${action} ${id}`);
  saveCheckpoint(cfg, { taskId: id, action, phase: "AGENT" }, counters);

  const result = runAgent(cfg, id, action);
  if (result.dryRun) { return { done: true, dryRun: true }; }

  const outcome = auditDelta(id);
  appendLine(reportPath(cfg), `${outcome.toUpperCase().padEnd(12)} ${id}  action=${action}  ts=${nowIso()}`);

  if (outcome === "done") {
    counters.tasksDone += 1;
    counters.consecutiveFailures = 0;
  } else {
    if (outcome === "blocked") { counters.stuck.push(id); }
    counters.consecutiveFailures += 1;
  }
  saveCheckpoint(cfg, { taskId: id, action, phase: "AUDITED", outcome }, counters);

  if (counters.consecutiveFailures >= cfg.maxConsecutiveFailures) {
    throw new HaltError("SYSTEMIC", `${counters.consecutiveFailures} consecutive non-completions (last: ${id}) — circuit breaker`);
  }
  return { done: false };
}

function mainLoop(cfg) {
  if (existsSync(haltPath(cfg))) {
    log(`HALT.json present at ${haltPath(cfg)} — clear it before restarting`);
    return 1;
  }
  preflight(cfg);
  const counters = loadCounters(cfg);
  for (;;) {
    const step = runOneIteration(cfg, counters);
    if (step.done) {
      if (!step.dryRun) { appendLine(reportPath(cfg), `COMPLETE queue drained; tasksDone=${counters.tasksDone} stuck=${counters.stuck.length} ts=${nowIso()}`); }
      log(step.dryRun ? "dry-run complete (no agents spawned)" : "queue drained — COMPLETE");
      return 0;
    }
    if (cfg.once) { log("--once: stopping after one iteration"); return 0; }
  }
}

function printHelp() {
  process.stdout.write([
    "task-loop-driver — drive the autonomous implementation loop, one task per fresh `claude -p` session.",
    "",
    "Usage: node scripts/task-loop-driver.mjs [options]   (dry-run by default; --execute to spawn agents)",
    "",
    "  --execute                    actually spawn agents (default: dry-run, no spawn)",
    "  --once                       run a single iteration then stop",
    "  --phase <p>                  backlog phase to drain (default: mvp)",
    "  --max-consecutive-failures N HALT after N stuck/no-progress in a row (default 3)",
    "  --max-budget-usd N           per-task spend cap passed to claude (default 25)",
    "  --model <alias>              model for the spawned agent (default: opus)",
    "  --claude-bin <path>          claude binary (default: claude on PATH)",
    "  --runs-dir <path>            scratch root (default: .tmp/agent-loop)",
    "",
    "Full runbook: docs/planning/agent-implementation-loop.md",
  ].join("\n") + "\n");
}

function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof InvocationError) { log(e.message); return 2; }
    throw e;
  }
  if (cfg.help) { printHelp(); return 0; }
  if (!cfg.execute) { log("DRY-RUN mode (no agents spawned). Pass --execute to run for real."); }
  try {
    return mainLoop(cfg);
  } catch (e) {
    if (e instanceof HaltError) {
      writeHalt(cfg, e.code, e.message, cfg._currentTaskId);
      log(`HALT(${e.code}): ${e.message}`);
      return 1;
    }
    throw e;
  }
}

process.exit(main());
