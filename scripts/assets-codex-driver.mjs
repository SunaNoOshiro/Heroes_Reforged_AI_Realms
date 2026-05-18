// assets-codex-driver — drive the asset-gen-loop skill, ONE UNIT per
// Codex CLI session.
//
// Problem this solves: when a single long-running `codex` session
// generates assets for many creatures in sequence, the conversation
// transcript bleeds context across units and image_gen drifts off
// the sprite-strip prompt (observed failure: agent emitted unrelated
// reference images for ash_hound after several successful units).
//
// Fix: spawn a fresh `codex exec` session per unit. Each session has
// a small, focused goal — drain ONE unit's pending visuals (sprite,
// portrait, icon — animset is auto-done by assets:assemble) — and
// exits. The orchestrator then starts a brand-new session for the
// next unit. ChatGPT-subscription billing makes session startup
// effectively free; the win is K=2 strip attempts staying coherent
// and no cross-unit drift.
//
// Per-unit prompt: short, references the planning doc + skill rather
// than duplicating them (Codex pulls the full procedure on demand).
// The hard rule is "do NOT call assets:next; only process the listed
// ids; exit when done."
//
// Ledger is the source of truth. The orchestrator reads
// docs/planning/mvp-asset-progress.json before AND after each
// session; success = at least one of the unit's pending ids landed
// in `done`. Codex's stdout is logged but not trusted for ledger
// state.
//
// Usage:
//   node scripts/assets-codex-driver.mjs [options]
//
// Options:
//   --unit <slug>                  process only this unit slug (e.g. ash_hound)
//                                  (default: all units with pending visuals)
//   --pack <id>                    restrict to one pack (default: all)
//   --max <n>                      cap units processed this run
//   --timeout <s>                  per-unit session timeout, seconds (default: 2400)
//   --max-images-per-unit <n>      kill the session if codex calls image_gen
//                                  more than N times in one unit (default: 12;
//                                  expected ~6: reference + 4 strip attempts +
//                                  portrait + icon, minus overlap from reference)
//   --max-consecutive-failures <n> circuit-breaker threshold (default: 3)
//   --max-units <n>                synonym for --max
//   --dry-run                      list units, render the first prompt, exit
//   --quiet                        suppress per-unit progress lines
//   --no-color                     do not pass --color=always to codex
//   --codex-bin <path>             override codex binary (default: codex on PATH)
//   --sandbox <mode>               codex -s value (default: workspace-write)
//   --bypass-approvals             pass --dangerously-bypass-approvals-and-sandbox
//                                  to codex (use only in trusted projects where
//                                  workspace-write still prompts)
//   --runs-dir <path>              per-run scratch dir (default: .tmp/codex-driver)
//
// Exit codes:
//   0  every queued unit landed at least one new `done` entry
//   1  one or more units failed, the circuit-breaker fired, or some
//      pending ids remain across the queue
//   2  invocation error (bad flag, missing codex binary, etc.)

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { repoRoot, repoRelative } from "./lib/repo-utils.mjs";

const MANIFEST_PATH = path.join(
  repoRoot,
  "docs/planning/mvp-asset-deliverables.json",
);
const LEDGER_PATH = path.join(
  repoRoot,
  "docs/planning/mvp-asset-progress.json",
);
const PLANNING_DOC_PATH = "docs/planning/codex-asset-generation-loop.md";
const SKILL_PATH = ".agents/skills/asset-gen-loop/SKILL.md";

const DEFAULT_TIMEOUT_SECONDS = 2400; // 40 min — sprite + portrait + icon + buffer
const DEFAULT_MAX_IMAGES_PER_UNIT = 12;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_RUNS_DIR = ".tmp/codex-driver";
const DEFAULT_SANDBOX = "workspace-write";

// Roles we drive through this loop. Animset is intentionally absent —
// `assets:assemble` writes both sprite + animset and marks both done.
const DRIVEN_ROLES = ["sprite", "portrait", "icon"];

function parseArgs(argv) {
  const opts = {
    unit: null,
    pack: null,
    max: null,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    maxImagesPerUnit: DEFAULT_MAX_IMAGES_PER_UNIT,
    maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
    dryRun: false,
    quiet: false,
    noColor: false,
    codexBin: "codex",
    sandbox: DEFAULT_SANDBOX,
    bypassApprovals: false,
    runsDir: DEFAULT_RUNS_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--unit": opts.unit = take(); break;
      case "--pack": opts.pack = take(); break;
      case "--max":
      case "--max-units":
        opts.max = Number.parseInt(take(), 10);
        break;
      case "--timeout": opts.timeoutSeconds = Number.parseInt(take(), 10); break;
      case "--max-images-per-unit":
        opts.maxImagesPerUnit = Number.parseInt(take(), 10);
        break;
      case "--max-consecutive-failures":
        opts.maxConsecutiveFailures = Number.parseInt(take(), 10);
        break;
      case "--dry-run": opts.dryRun = true; break;
      case "--quiet": opts.quiet = true; break;
      case "--no-color": opts.noColor = true; break;
      case "--codex-bin": opts.codexBin = take(); break;
      case "--sandbox": opts.sandbox = take(); break;
      case "--bypass-approvals": opts.bypassApprovals = true; break;
      case "--runs-dir": opts.runsDir = take(); break;
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  for (const [k, v] of Object.entries({
    timeoutSeconds: opts.timeoutSeconds,
    maxImagesPerUnit: opts.maxImagesPerUnit,
    maxConsecutiveFailures: opts.maxConsecutiveFailures,
  })) {
    if (!Number.isFinite(v) || v < 1) {
      throw new Error(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a positive integer`);
    }
  }
  if (opts.max !== null && (!Number.isFinite(opts.max) || opts.max < 1)) {
    throw new Error(`--max must be a positive integer`);
  }
  return opts;
}

function printUsage() {
  const banner = [
    "assets-codex-driver — drive the asset-gen-loop skill, ONE UNIT per Codex session.",
    "",
    "Usage: node scripts/assets-codex-driver.mjs [options]",
    "",
    "  --unit <slug>              process only this unit slug",
    "  --pack <id>                restrict to one pack",
    "  --max <n>                  cap units processed this run",
    "  --timeout <s>              per-unit session timeout, seconds (default: 2400)",
    "  --max-images-per-unit <n>  kill session if image_gen exceeds N calls (default: 12)",
    "  --max-consecutive-failures <n>  circuit breaker (default: 3)",
    "  --dry-run                  list units, render the first prompt, exit",
    "  --quiet                    suppress per-unit progress lines",
    "  --no-color                 do not request colored codex output",
    "  --codex-bin <path>         override codex binary (default: codex on PATH)",
    "  --sandbox <mode>           codex -s value (default: workspace-write)",
    "  --bypass-approvals         add --dangerously-bypass-approvals-and-sandbox",
    "  --runs-dir <path>          per-run scratch dir (default: .tmp/codex-driver)",
    "",
    "Sessions are fully sequential. The driver re-reads the progress ledger",
    "after each codex exit to decide success; codex stdout is logged but not",
    "trusted for ledger state.",
  ].join("\n");
  process.stdout.write(`${banner}\n`);
}

async function readJsonFile(filePath) {
  const text = await fs.readFile(filePath, "utf8");
  return JSON.parse(text);
}

async function loadLedgerSafe() {
  try {
    const ledger = await readJsonFile(LEDGER_PATH);
    return ledger?.done ?? {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

// Flatten the manifest into a list of entries with `_pack` injected.
// The manifest is { packs: [{ packId, assets: [...] }, ...] }.
function flattenManifest(manifest) {
  const out = [];
  for (const pack of manifest.packs ?? []) {
    const packId = pack.packId;
    for (const asset of pack.assets ?? []) {
      out.push({ ...asset, _pack: packId });
    }
  }
  return out;
}

// Parse "unit:<slug>:<role>" → { slug, role }, or null if not a unit asset.
function parseUnitId(id) {
  const parts = id.split(":");
  if (parts.length !== 3 || parts[0] !== "unit") return null;
  return { slug: parts[1], role: parts[2] };
}

// Build the work queue: one entry per unit slug that has at least one
// pending DRIVEN_ROLES asset.
function buildUnitQueue(allEntries, ledger, opts) {
  const byUnit = new Map();
  for (const entry of allEntries) {
    const parsed = parseUnitId(entry.id);
    if (!parsed) continue;
    if (!DRIVEN_ROLES.includes(parsed.role)) continue;
    if (opts.pack && entry._pack !== opts.pack) continue;
    if (opts.unit && parsed.slug !== opts.unit) continue;
    if (ledger[entry.id]) continue; // already done
    let bucket = byUnit.get(parsed.slug);
    if (!bucket) {
      bucket = { slug: parsed.slug, pack: entry._pack, pending: [] };
      byUnit.set(parsed.slug, bucket);
    }
    bucket.pending.push({ id: entry.id, role: parsed.role });
  }
  // Stable order: sprite first (builds the unit reference), then
  // portrait, then icon. Insertion order from DRIVEN_ROLES sort.
  const roleOrder = new Map(DRIVEN_ROLES.map((r, i) => [r, i]));
  for (const bucket of byUnit.values()) {
    bucket.pending.sort(
      (a, b) => (roleOrder.get(a.role) ?? 99) - (roleOrder.get(b.role) ?? 99),
    );
  }
  // Sort units alphabetically for deterministic ordering across runs.
  const units = [...byUnit.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  if (opts.max !== null) units.length = Math.min(units.length, opts.max);
  return units;
}

// Compose the per-unit Codex prompt. Kept short on purpose — Codex
// reads the full procedure from the planning doc and the skill.
function buildPerUnitPrompt(unit) {
  const idLines = unit.pending
    .map((p) => `  - unit:${unit.slug}:${p.role}   (role: ${p.role})`)
    .join("\n");

  return [
    "<task>",
    `Generate all pending visual assets for unit \`${unit.slug}\` (pack \`${unit.pack}\`) in THIS session, then exit. Do NOT touch any other unit.`,
    "</task>",
    "",
    "<pending_ids>",
    idLines,
    "</pending_ids>",
    "",
    "<order>",
    "Process the ids in the order listed above:",
    "  1. `sprite` first (if pending) — runs the seeded-reference + K=2 strip flow.",
    "     The first asset processed builds `$UNIT_REFERENCE` at",
    `     \`$WORK/unit-references/${unit.slug}/reference-alpha.png\`. \`assets:assemble\``,
    "     emits both the sprite-sheet AND the animset and marks BOTH done.",
    "  2. `portrait` (if pending) — loads the same `$UNIT_REFERENCE` for identity.",
    "  3. `icon` (if pending) — loads the same `$UNIT_REFERENCE` for identity.",
    "</order>",
    "",
    "<context>",
    "This session is fully headless and autonomous. After it exits, the orchestrator",
    "(`scripts/assets-codex-driver.mjs`) will spawn a FRESH codex session for the",
    "next unit. The fresh-session-per-unit pattern is INTENTIONAL — it prevents",
    "image_gen context bleed across units (observed failure: agent emitted",
    "unrelated reference images after several successful units in one long session).",
    "",
    `Full procedure: ${PLANNING_DOC_PATH}`,
    `Guardrails / quick reference: ${SKILL_PATH}`,
    "</context>",
    "",
    "<per_asset_prompt_workflow>",
    "For EACH id in <pending_ids>, the canonical per-asset prompt is assembled",
    "by `npm run --silent assets:prompt -- <id>`. Capture it once into",
    "`$ASSET_WORK/prompt.txt` (per the planning doc, step 2). Then use it",
    "differently depending on the role:",
    "",
    "  • portrait / icon (and other non-sprite roles):",
    "      Pass the prompt text VERBATIM to image_gen, then APPEND the chroma-key",
    "      suffix from planning doc step 4. ONE image_gen call per asset.",
    "",
    "  • sprite (creature-sprite, this unit's `unit:<slug>:sprite`):",
    "      Do NOT pass prompt.txt verbatim to image_gen. The 12 per-cell pose",
    "      directives in prompt.txt are split across two strips, and you build",
    "      TWO separate strip prompts from it:",
    "",
    "        - STRIP A prompt → uses ONLY the cell directives for cells 0-5",
    "          (`Paint ONLY these cells:` block, indices 0-5 — idle + locomotion)",
    "        - STRIP B prompt → uses ONLY the cell directives for cells 6-11",
    "          (indices 6-11 — combat + death)",
    "",
    "      Both strip prompts SHARE: the style anchor, palette, role / sheet",
    "      spec, subject block, and the seeded-preserve + STRICT CONTAINMENT",
    "      directives from planning doc step 8. They DIFFER only in their",
    "      6 cell directives.",
    "",
    "      Generate EACH strip prompt TWICE (K=2). Total: 4 image_gen calls for",
    "      the sprite (plus 1 for `$UNIT_REFERENCE` if it doesn't yet exist).",
    "      Both strip-A attempts AND both strip-B attempts load the SAME two",
    "      references — `seeded-template.png` (layout / scale authority) and",
    "      `reference-alpha.png` (identity authority). Strip B must NOT use",
    "      strip A as a reference.",
    "",
    "      Per-attempt post-process pipeline (BEFORE assemble) — FOUR flatten",
    "      passes then chroma-key removal with EXPLICIT --key-color:",
    "",
    "        magick strip-X-raw-N.png \\\\",
    "          -fuzz 50% -fill $CHROMA -opaque $BOUNDARY \\\\   # cell boundary lines",
    "          -fuzz 30% -fill $CHROMA -opaque $MIDDLE \\\\     # lighter-chroma safezone",
    "          -fuzz 30% -fill $CHROMA -opaque $OUTER \\\\      # per-profile recovery zone",
    "          -fuzz 15% -fill $CHROMA -opaque $WHITE \\\\      # WHITE frame (narrow fuzz)",
    "          strip-X-flat-N.png",
    "        python remove_chroma_key.py --input strip-X-flat-N.png --key-color $CHROMA ...",
    "",
    "      The template has THREE nested SQUARES (height = width) + a WHITE",
    "      frame on all 4 sides of every cell (top + bottom 201 px, left +",
    "      right 20 px), outside-in: WHITE (hard boundary) → OUTER square",
    "      322x322 (per-profile red/blue/cyan — recovery zone) → MIDDLE square",
    "      262x262 (lighter chroma — safezone where weapons/extras are OK) →",
    "      INNER square 202x202 (pure CHROMA — character body MUST fit here).",
    "      The INNER square is chroma so no inner flatten pass is needed; the",
    "      chroma-key step removes it directly. The WHITE frame uses a tight",
    "      15 % fuzz so the flatten catches the frame + its AA feather but",
    "      NOT character ash-white pixels. If you want to do Phase-2 white-",
    "      frame violation detection, snapshot strip-X-raw-N.png BEFORE the",
    "      flatten passes destroy the frame.",
    "      Use --key-color $CHROMA (NOT --auto-key border): the strip border",
    "      is now WHITE, so --auto-key border would sample white and chew",
    "      character highlights.",
    "",
    "      Then feed the 4 cleaned strip PNGs to `assets:assemble <id>",
    "      --candidates-a=A1.png,A2.png --candidates-b=B1.png,B2.png",
    "      --cell-mode=deterministic --cell-size=WxH`. The picker recombines",
    "      the best per cell.",
    "",
    "The `Generation strategy:` line inside prompt.txt is informational — the",
    "binding procedure is the planning doc + the rules above.",
    "</per_asset_prompt_workflow>",
    "",
    "<hard_rules>",
    "- Built-in `image_gen` ONLY. Never use the Python CLI fallback",
    "  (`scripts/image_gen.py`, `gpt-image-2`, `gpt-image-1.5`, `generate-batch`).",
    "- Do NOT call `npm run assets:next`. Only process the ids in <pending_ids>.",
    "  Exit when the list is exhausted.",
    "- K=2 attempts per strip for creature-sprite. No mid-strip retries on",
    "  transient errors — generate both attempts before inspecting either.",
    "- `assets:assemble` MUST run with `--cell-mode=deterministic`. Do NOT pass",
    "  `--strict` on the first call.",
    "- After successful assemble, call `assets:done` for sprite THEN for animset",
    "  SEQUENTIALLY in bash. Never background or parallelize the two calls —",
    "  the progress ledger is a shared JSON file and parallel writes race.",
    "- File writes confined to `resources/packs/<pack>/` for final assets and",
    "  `.tmp/` for scratch. Do NOT edit the manifest, the progress ledger, or",
    "  anything under `scripts/`, `package.json`, `content-schema/schemas/`.",
    "- If the built-in `image_gen` tool fails for an asset, log `FAIL: <id>` and",
    "  move on to the next id in <pending_ids>. Do NOT retry indefinitely.",
    "  Do NOT falsely mark an asset done if the bytes were not produced.",
    "- Reuse `$UNIT_REFERENCE` across the three roles. Do NOT regenerate the",
    "  identity per asset — that re-introduces the 'three close variants' drift",
    "  the seeded-reference flow exists to fix.",
    "</hard_rules>",
    "",
    "<reply_format>",
    "Reply with one short paragraph (≤ 5 sentences):",
    "  - Which ids you marked done (the orchestrator verifies this against the ledger).",
    "  - Which ids you skipped or failed, with one-line reason each.",
    "  - The absolute path to your `$WORK/` directory so the orchestrator can",
    "    review contact sheets and strip attempts if needed.",
    "Do not echo image data or full prompts.",
    "</reply_format>",
    "",
    "START NOW.",
    "",
  ].join("\n");
}

function timestampForFilename() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${m}m${rem.toString().padStart(2, "0")}s`;
}

// Classify a JSONL line emitted by `codex exec --json` (codex-cli
// 0.129.0). Real shape:
//   {type: "thread.started"|"turn.started"|"turn.completed"|"error"}
//   {type: "item.started",   item: {id, type: <inner>, ...}}
//   {type: "item.completed", item: {id, type: <inner>, ...}}
// where <inner> is one of: agent_message, command_execution,
// file_change, image_generation_call, image_generation_end.
//
// Returns { envelope, item } or null. The driver only acts on
// `envelope === "item.completed"` events to avoid double-counting
// each item (started + completed).
function classifyJsonlLine(line) {
  if (!line.startsWith("{")) return null;
  try {
    const obj = JSON.parse(line);
    const envelope = obj?.type;
    if (!envelope) return null;
    if (envelope === "item.completed" || envelope === "item.started") {
      return {
        envelope,
        item: {
          type: obj?.item?.type ?? null,
          command: obj?.item?.command ?? null,
          status: obj?.item?.status ?? null,
        },
      };
    }
    return { envelope, item: null };
  } catch {
    return null;
  }
}

async function runOneUnit({ unit, opts, runDir }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  const unitDir = path.join(runDir, slugSafe);
  await fs.mkdir(unitDir, { recursive: true });

  const promptText = buildPerUnitPrompt(unit);
  const promptPath = path.join(unitDir, "prompt.txt");
  await fs.writeFile(promptPath, promptText);

  const logPath = path.join(unitDir, "session.jsonl");
  const lastMessagePath = path.join(unitDir, "last-message.txt");

  const args = [
    "exec",
    "--cd", repoRoot,
    "--ephemeral",
    "--json",
    "-s", opts.sandbox,
    "-o", lastMessagePath,
    "--skip-git-repo-check",
  ];
  if (opts.bypassApprovals) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  }
  if (opts.noColor) {
    args.push("--color", "never");
  }
  // Read prompt from stdin (use "-" sentinel per `codex exec --help`).
  args.push("-");

  const startedAt = new Date();
  const startedAtIso = startedAt.toISOString();
  const logFd = await fs.open(logPath, "w");
  await logFd.write(
    `# session: unit=${unit.slug} pack=${unit.pack}\n` +
      `# startedAt: ${startedAtIso}\n` +
      `# args: ${JSON.stringify(args)}\n` +
      `# promptBytes: ${promptText.length}\n` +
      `---\n`,
  );

  return await new Promise((resolve) => {
    const child = spawn(opts.codexBin, args, {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let timedOut = false;
    let imagesAborted = false;
    let imageCallCount = 0;
    let imageEndOk = 0;
    let imageEndFail = 0;
    let toolCallCount = 0;
    let agentMessageCount = 0;
    let stdoutBuf = "";
    let stderrBuf = "";
    // codex-cli 0.129.0 does NOT emit structured `image_generation_call`
    // items via --json. The agent invokes `image_gen` (the built-in
    // tool) and the output PNG is written to
    // `~/.codex/generated_images/<thread>/ig_<hex>.png`. We detect
    // image_gen calls by counting UNIQUE `ig_<hex>.png` references
    // mentioned in any `command_execution` item's `command` text —
    // the agent's first observable use of each new generation is a
    // shell command that `cp`s, `view_image`s, or pipes the file.
    // If a future codex version starts emitting structured items, the
    // image_generation_call branch below also fires (counted in the
    // same imageCallCount, deduped via this Set).
    const imageGenFiles = new Set();
    const IMAGE_GEN_REF = /ig_[0-9a-f]{20,}\.png/gi;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, opts.timeoutSeconds * 1000);
    timer.unref();

    child.stdin.write(promptText);
    child.stdin.end();

    child.on("error", async (error) => {
      clearTimeout(timer);
      await logFd.write(`\n[spawn error] ${error.message}\n`);
      await logFd.close();
      resolve({
        status: "spawn_error",
        error: error.message,
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        imageCallCount,
        imageEndOk,
        imageEndFail,
        toolCallCount,
        agentMessageCount,
        timedOut: false,
        imagesAborted: false,
        unitDir,
        logPath,
        lastMessagePath,
      });
    });

    const handleStdoutLine = (line) => {
      if (!line) return;
      // Persist EVERY line verbatim before any interpretation, so the
      // log is authoritative even if classifyJsonlLine misclassifies.
      logFd.write(`${line}\n`).catch(() => {});
      const cls = classifyJsonlLine(line);
      if (!cls) return;
      // Only act on `item.completed` so we don't double-count
      // (every item also appears as `item.started`). Housekeeping
      // events like `thread.started` / `turn.completed` are logged
      // but not metered.
      if (cls.envelope !== "item.completed" || !cls.item) return;
      const itemType = cls.item.type;
      if (itemType === "image_generation_call") {
        // Future-proof: a later codex may emit structured items.
        imageCallCount += 1;
      } else if (itemType === "image_generation_end") {
        const status = cls.item.status;
        if (status === "completed" || status === "succeeded") imageEndOk += 1;
        else imageEndFail += 1;
      } else if (
        itemType === "command_execution" ||
        itemType === "function_call" ||
        itemType === "custom_tool_call" ||
        itemType === "file_change"
      ) {
        toolCallCount += 1;
        // codex 0.129.0: detect image_gen via the generated_images
        // filenames the agent references in shell commands.
        if (itemType === "command_execution" && cls.item.command) {
          const matches = cls.item.command.match(IMAGE_GEN_REF);
          if (matches) {
            for (const m of matches) {
              if (!imageGenFiles.has(m)) {
                imageGenFiles.add(m);
                imageCallCount += 1;
              }
            }
          }
        }
      } else if (itemType === "agent_message" || itemType === "message") {
        agentMessageCount += 1;
      }
      // Image-cap check applies regardless of which detector incremented.
      if (!imagesAborted && imageCallCount > opts.maxImagesPerUnit) {
        imagesAborted = true;
        process.stderr.write(
          `assets-codex-driver: ${unit.slug} exceeded --max-images-per-unit=${opts.maxImagesPerUnit}; killing session\n`,
        );
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleStdoutLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      logFd.write(`[stderr] ${chunk.toString("utf8")}`).catch(() => {});
    });

    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      if (stdoutBuf.length > 0) handleStdoutLine(stdoutBuf);
      const finishedAt = new Date();
      const finishedAtIso = finishedAt.toISOString();
      const summary =
        `\n---\n# finishedAt: ${finishedAtIso}\n` +
        `# exitCode: ${code}\n# signal: ${signal}\n` +
        `# imageCallCount: ${imageCallCount}\n` +
        `# imageEndOk: ${imageEndOk}\n# imageEndFail: ${imageEndFail}\n` +
        `# toolCallCount: ${toolCallCount}\n` +
        `# agentMessageCount: ${agentMessageCount}\n` +
        `# timedOut: ${timedOut}\n# imagesAborted: ${imagesAborted}\n`;
      await logFd.write(summary);
      await logFd.close();
      let status;
      if (timedOut) status = "timeout";
      else if (imagesAborted) status = "image_cap_exceeded";
      else if (code === 0) status = "exited_ok";
      else status = "exited_nonzero";
      resolve({
        status,
        exitCode: code,
        signal: signal ?? null,
        startedAtIso,
        finishedAtIso,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        imageCallCount,
        imageEndOk,
        imageEndFail,
        toolCallCount,
        agentMessageCount,
        timedOut,
        imagesAborted,
        unitDir,
        logPath,
        lastMessagePath,
        stderr: stderrBuf.slice(-2048),
      });
    });
  });
}

async function ensureCodexAvailable(codexBin) {
  return await new Promise((resolve) => {
    const child = spawn(codexBin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk.toString("utf8"); });
    child.on("error", () => resolve({ ok: false, error: `spawn failed: ${codexBin} not found` }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true, version: out.trim() });
      else resolve({ ok: false, error: `${codexBin} --version exited ${code}` });
    });
  });
}

function summarizeUnitOutcome(unit, before, after, sessionResult) {
  const newlyDone = unit.pending
    .map((p) => p.id)
    .filter((id) => !before[id] && after[id]);
  const stillPending = unit.pending
    .map((p) => p.id)
    .filter((id) => !after[id]);
  // Animset reconciliation — if sprite went done, expect a sibling animset.
  let animsetDone = null;
  const spriteId = `unit:${unit.slug}:sprite`;
  if (!before[spriteId] && after[spriteId]) {
    const animsetId = `unit:${unit.slug}:animset`;
    animsetDone = Boolean(after[animsetId]);
  }
  return {
    unit: unit.slug,
    pack: unit.pack,
    plannedIds: unit.pending.map((p) => p.id),
    newlyDone,
    stillPending,
    animsetDone,
    session: sessionResult,
  };
}

function printUnitOutcomeLine(opts, idx, total, outcome) {
  if (opts.quiet) return;
  const newly = outcome.newlyDone.length;
  const planned = outcome.plannedIds.length;
  const session = outcome.session;
  const tag = session.status === "exited_ok" && newly === planned
    ? "ok"
    : session.status === "exited_ok" && newly > 0
      ? "partial"
      : session.status === "exited_ok" && newly === 0
        ? "NO_PROGRESS"
        : session.status.toUpperCase();
  process.stdout.write(
    `[${idx + 1}/${total}] ${outcome.unit}: ${tag} ` +
      `(done=${newly}/${planned}, image_calls=${session.imageCallCount}, ` +
      `tool_calls=${session.toolCallCount}, ${formatDuration(session.durationMs)}) ` +
      `log=${repoRelative(session.logPath)}\n`,
  );
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`assets-codex-driver: ${error.message}\n`);
    printUsage();
    process.exit(2);
    return;
  }

  // Pre-flight: manifest and ledger exist.
  let manifest;
  try {
    manifest = await readJsonFile(MANIFEST_PATH);
  } catch (error) {
    process.stderr.write(
      `assets-codex-driver: cannot read manifest ${repoRelative(MANIFEST_PATH)}: ${error.message}\n`,
    );
    process.exit(2);
    return;
  }
  const allEntries = flattenManifest(manifest);
  const ledgerBefore = await loadLedgerSafe();
  const units = buildUnitQueue(allEntries, ledgerBefore, opts);

  if (opts.dryRun) {
    process.stdout.write(
      `assets-codex-driver dry-run: ${units.length} unit(s) queued\n`,
    );
    for (const u of units) {
      const ids = u.pending.map((p) => p.id).join(", ");
      process.stdout.write(`  ${u.slug} (${u.pack}): ${ids}\n`);
    }
    if (units.length > 0) {
      process.stdout.write(`\n--- per-unit prompt preview (${units[0].slug}) ---\n`);
      process.stdout.write(buildPerUnitPrompt(units[0]));
    }
    process.exit(0);
    return;
  }

  if (units.length === 0) {
    process.stdout.write(
      "assets-codex-driver: no pending unit visuals match the filter\n",
    );
    process.exit(0);
    return;
  }

  // Pre-flight: codex CLI present.
  const probe = await ensureCodexAvailable(opts.codexBin);
  if (!probe.ok) {
    process.stderr.write(`assets-codex-driver: ${probe.error}\n`);
    process.exit(2);
    return;
  }

  const runDir = path.join(repoRoot, opts.runsDir, timestampForFilename());
  await fs.mkdir(runDir, { recursive: true });

  if (!opts.quiet) {
    process.stdout.write(
      `assets-codex-driver: ${units.length} unit(s) queued ` +
        `(codex=${probe.version}, sandbox=${opts.sandbox}, run=${repoRelative(runDir)})\n`,
    );
  }

  const outcomes = [];
  let consecutiveNoProgress = 0;
  let aborted = false;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (!opts.quiet) {
      const ids = unit.pending.map((p) => p.role).join(",");
      process.stdout.write(`[${i + 1}/${units.length}] ${unit.slug} starting (${ids}) …\n`);
    }
    const before = await loadLedgerSafe();
    const session = await runOneUnit({ unit, opts, runDir });
    const after = await loadLedgerSafe();
    const outcome = summarizeUnitOutcome(unit, before, after, session);
    outcomes.push(outcome);
    printUnitOutcomeLine(opts, i, units.length, outcome);
    if (outcome.newlyDone.length === 0) {
      consecutiveNoProgress += 1;
      if (consecutiveNoProgress >= opts.maxConsecutiveFailures) {
        aborted = true;
        process.stderr.write(
          `assets-codex-driver: aborted after ${consecutiveNoProgress} consecutive ` +
            `units with no ledger progress (threshold ${opts.maxConsecutiveFailures}). ` +
            `Likely causes: ChatGPT usage limit reached, codex binary misconfigured, ` +
            `or systematic prompt/skill failure. Inspect logs under ${repoRelative(runDir)}.\n`,
        );
        break;
      }
    } else {
      consecutiveNoProgress = 0;
    }
  }

  const summaryPath = path.join(runDir, "run-summary.json");
  await fs.writeFile(
    summaryPath,
    `${JSON.stringify(
      {
        startedAt: outcomes[0]?.session.startedAtIso ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        aborted,
        totalUnits: units.length,
        unitsAttempted: outcomes.length,
        unitsFullyDone: outcomes.filter(
          (o) => o.newlyDone.length === o.plannedIds.length,
        ).length,
        unitsPartial: outcomes.filter(
          (o) => o.newlyDone.length > 0 && o.newlyDone.length < o.plannedIds.length,
        ).length,
        unitsNoProgress: outcomes.filter((o) => o.newlyDone.length === 0).length,
        outcomes,
      },
      null,
      2,
    )}\n`,
  );

  const totalNewlyDone = outcomes.reduce((n, o) => n + o.newlyDone.length, 0);
  const totalPlanned = outcomes.reduce((n, o) => n + o.plannedIds.length, 0);
  const failedUnits = outcomes.filter((o) => o.newlyDone.length === 0).length;
  process.stdout.write(
    `assets-codex-driver: ${aborted ? "aborted" : "done"}. ` +
      `units_attempted=${outcomes.length}/${units.length} ` +
      `ids_done=${totalNewlyDone}/${totalPlanned} ` +
      `no_progress=${failedUnits} ` +
      `summary=${repoRelative(summaryPath)}\n`,
  );
  process.exit(aborted || failedUnits > 0 || totalNewlyDone < totalPlanned ? 1 : 0);
}

const invokedAsScript =
  import.meta.url === `file://${process.argv[1]}` ||
  import.meta.url.endsWith(process.argv[1] ?? "");

if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`assets-codex-driver: ${error.stack || error.message}\n`);
    process.exit(2);
  });
}

// Exported for tests (none yet — this is a dev tool, mirrors audit-docs-loop).
export {
  buildPerUnitPrompt,
  buildUnitQueue,
  classifyJsonlLine,
  flattenManifest,
  parseUnitId,
  summarizeUnitOutcome,
};
