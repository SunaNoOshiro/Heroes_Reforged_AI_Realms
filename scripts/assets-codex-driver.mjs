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

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { repoRoot, repoRelative, dateTimeStamp, defaultDebugDir } from "./lib/repo-utils.mjs";
import { runQcLoop, autoDecide } from "./lib/qc-loop.mjs";
import { readSidecar as readChromaSidecar, writeSidecar as writeChromaSidecar, resolveChromaForAsset } from "./lib/chroma-sidecar.mjs";
import { rekeyStrip } from "./lib/chroma-rekey.mjs";
import { empiricalRecheck, DEFAULT_PROFILES as CHROMA_DEFAULT_PROFILES } from "./lib/chroma-picker.mjs";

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
// reference FIRST so the canonical creature reference exists before
// sprite/portrait/icon need to load it. sprite:hiq and animset are
// NOT driven — they're emitted by `assets:assemble` as side-effects
// of the sprite call, then the codex session calls `assets:done` for
// each (sequentially, per CLAUDE.md ledger-race rule).
const DRIVEN_ROLES = ["reference", "sprite", "portrait", "icon"];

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
    skipQc: false,
    qcMaxRetries: 3,
    qcAutoRegen: false,
    qcJudge: "auto",     // "auto" (deterministic) | "codex" (LLM-judgment)
    onlyGroup: null,     // when set: regen-only mode for ONE group strip
    skipSheetQc: false,
    // Sheet-QC rounds. Collapsed 5 → 2 on 2026-06-02: with size owned
    // deterministically by the assembler (sheet-vision `flagSize` off, no
    // peer-size `rescale` actions) the multi-round rescale loop that needed
    // 3-5 rounds to converge is GONE, and the deterministic frame gate now
    // front-runs structural defects PRE-assembly. So a clean sheet accepts
    // in round 1 (one vision pass — the loop early-exits on 0 actions), and
    // round 2 only runs to VERIFY a flip/airborne fix (or an auto-regen
    // result) that round 1 applied. Override with --sheet-qc-max-rounds.
    sheetQcMaxRounds: 2,
    // `always` unions the vision LLM's actions with the deterministic
    // per-group heuristic — vision wins on overlapping cells, heuristic
    // fills the gaps. Default switched from `heuristic` (fallback-only)
    // on 2026-05-26 because the LLM is unreliable at flagging EVERY
    // outlier (observed: 2/5 caught on ash-hound). The heuristic-as-
    // safety-net pattern is what catches the misses.
    sheetQcFallback: "always",   // heuristic | none | always
    // Sheet-QC rescale actions routinely push target_fill above 1.0
    // (to recover small cells). Without --responsive-cell those poses
    // clip to the existing 96×96 cell. ON-by-default for sheet-QC
    // re-assemblies; the codex-side initial assembly still uses the
    // fixed grid (it had room to spare on the source strips).
    responsiveCell: true,
    // Animation-flow review (2026-05-26): after the geometric eval, the
    // driver runs a SECOND LLM pass that sees the per-phase 3-cell
    // strip and judges animation continuity. Catches "wrong pose for
    // the phase" cases the geometric measurements can't detect.
    checkAnimationFlow: true,
    // Auto-regen (2026-05-26): when sheet-QC emits a `regen` action,
    // the driver spawns a fresh codex session scoped to that phase
    // (--only-group=<phase>) to re-render the strip, then continues
    // the QC loop. Cap per-phase regen attempts to avoid runaway
    // codex spend.
    autoRegen: true,
    autoRegenMaxPerPhase: 2,
    // Auto-declean (2026-05-27): after the codex session exits, run
    // `scripts/declean-frame-leak.mjs` on every group strip the codex
    // session left in $UNIT_WORK/sprite/. Scrubs the soft-matte halo
    // and any gray-frame leak at the seed-template's frame positions
    // so `validate-group-bbox` doesn't see them as boundary-touch
    // failures. Default ON — disable with --no-auto-declean-frames.
    autoDecleanFrames: true,
    // Frame gate (2026-06-02): after declean (and BEFORE per-group QC /
    // assembly) run the deterministic pre-assembly gate
    // (scripts/lib/frame-gate.mjs via `assets gate-group`) on every group
    // strip — MISSING / DUPLICATE / SCALE_OUTLIER / phase-motion / FLIP,
    // computed from pixel "main points" with ZERO LLM tokens. Default ON
    // and ADVISORY: it REPORTS blocking groups (like per-group QC) so the
    // sprite still ships. `gateAutoRegen` (default OFF, opt-in) makes a
    // blocking group spawn a fresh codex `--only-group=<phase>` regen
    // whose prompt NAMES the deterministic defect, capped per phase.
    frameGate: true,
    gateAutoRegen: false,
    gateAutoRegenMaxPerPhase: 2,
    // Re-key from raw (2026-06-02): replace the agent's edge-eating
    // remove_chroma_key output with a conservative ImageMagick key +
    // adaptive despill (scripts/lib/chroma-rekey.mjs), keyed with the
    // unit's manifest chroma. Fixes the "transparent holes / chewed
    // edges" on dark creatures. Default ON; --no-rekey-from-raw opts out.
    // Single-call generation (2026-06-02, EXPERIMENTAL, opt-in). Instead of
    // FOUR separate image_gen calls (which drift in style/direction/identity
    // across groups), render ALL 12 frames in ONE image (a 4-row × 3-col
    // grid) so they share a single generation and stay consistent by
    // construction. The driver then slices the 4 rows back into the group
    // strips the rest of the pipeline consumes. Enable with --single-call-gen.
    singleCallGen: false,
    // Two-call generation (2026-06-08, EXPERIMENTAL, opt-in). The sweet spot
    // between 4-call (high-res but drifts) and single-call (consistent but
    // low-res): TWO image_gen calls of 6 frames each (2-row × 3-col grid at
    // 1536×1024 → 512×512 cells = 2× the per-pose pixels of single-call, and
    // SQUARE cells with room for upright poses). Call A = idle+locomotion,
    // Call B = combat+death (B references A's output). Driver slices each
    // into 2 rows → the 4 group strips. Enable with --two-call-gen.
    twoCallGen: false,
    rekeyFromRaw: true,
    // Per-cell size equalize (2026-06-02): after the final assembly, run
    // `assets equalize-groups --per-cell` so every frame reads at the same
    // on-screen size (deterministic, one-shot). Default ON.
    equalizeGroups: true,
    // Evaluator routing (2026-05-28): pluggable vision-LLM backend for
    // every eval-sheet / animation-flow / chroma-eval call. Defaults
    // to claude (opus-4-7) with auto-fallback to codex then heuristic
    // when the claude CLI isn't available. evaluatorAgent is the
    // global default; per-site overrides win when set.
    evaluatorAgent: null,        // null → resolveDefaultAgent picks env > "claude"
    evaluatorModel: null,        // null → backend default (opus-4-7 for claude)
    sheetQcAgent: null,          // overrides evaluatorAgent for sheet-QC
    animFlowAgent: null,         // overrides evaluatorAgent for animation-flow
    chromaEvalAgent: null,       // overrides evaluatorAgent for chroma re-check
    claudeBin: "claude",
    geminiBin: "gemini",
    opencodeBin: "opencode",
    // Auto-chroma (2026-05-28): after a unit's reference is generated,
    // empirically check whether the chosen chroma color collides with
    // body pixels; if unsafe, swap to a safer profile and re-run the
    // unit (cap 2 swaps). ON by default — disable with --no-auto-chroma.
    autoChroma: true,
    autoChromaMaxSwaps: 2,
  };
  // Pre-process `--flag=value` into `--flag value` so both forms work
  // (npm scripts and operator habits vary; both should be accepted).
  const normalized = [];
  for (const raw of argv) {
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    if (eq > 0) {
      normalized.push(raw.slice(0, eq), raw.slice(eq + 1));
    } else {
      normalized.push(raw);
    }
  }
  for (let i = 0; i < normalized.length; i += 1) {
    const arg = normalized[i];
    const take = () => {
      const v = normalized[i + 1];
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
      case "--skip-qc": opts.skipQc = true; break;
      case "--qc-max-retries": opts.qcMaxRetries = Number.parseInt(take(), 10); break;
      case "--qc-auto-regen": opts.qcAutoRegen = true; break;
      case "--qc-judge": opts.qcJudge = take(); break;
      case "--only-group": opts.onlyGroup = take(); break;
      case "--skip-sheet-qc": opts.skipSheetQc = true; break;
      case "--sheet-qc-max-rounds": opts.sheetQcMaxRounds = Number.parseInt(take(), 10); break;
      case "--sheet-qc-fallback": opts.sheetQcFallback = take(); break;
      case "--responsive-cell": opts.responsiveCell = true; break;
      case "--no-responsive-cell": opts.responsiveCell = false; break;
      case "--no-check-animation-flow": opts.checkAnimationFlow = false; break;
      case "--check-animation-flow": opts.checkAnimationFlow = true; break;
      case "--no-auto-regen": opts.autoRegen = false; break;
      case "--auto-regen": opts.autoRegen = true; break;
      case "--auto-regen-max-per-phase": opts.autoRegenMaxPerPhase = Number.parseInt(take(), 10); break;
      case "--auto-declean-frames": opts.autoDecleanFrames = true; break;
      case "--no-auto-declean-frames": opts.autoDecleanFrames = false; break;
      case "--frame-gate": opts.frameGate = true; break;
      case "--no-frame-gate": opts.frameGate = false; break;
      case "--gate-auto-regen": opts.gateAutoRegen = true; break;
      case "--no-gate-auto-regen": opts.gateAutoRegen = false; break;
      case "--gate-auto-regen-max-per-phase": opts.gateAutoRegenMaxPerPhase = Number.parseInt(take(), 10); break;
      case "--single-call-gen": opts.singleCallGen = true; break;
      case "--no-single-call-gen": opts.singleCallGen = false; break;
      case "--two-call-gen": opts.twoCallGen = true; break;
      case "--no-two-call-gen": opts.twoCallGen = false; break;
      case "--rekey-from-raw": opts.rekeyFromRaw = true; break;
      case "--no-rekey-from-raw": opts.rekeyFromRaw = false; break;
      case "--equalize-groups": opts.equalizeGroups = true; break;
      case "--no-equalize-groups": opts.equalizeGroups = false; break;
      case "--evaluator-agent": opts.evaluatorAgent = take(); break;
      case "--evaluator-model": opts.evaluatorModel = take(); break;
      case "--sheet-qc-agent": opts.sheetQcAgent = take(); break;
      case "--anim-flow-agent": opts.animFlowAgent = take(); break;
      case "--chroma-eval-agent": opts.chromaEvalAgent = take(); break;
      case "--claude-bin": opts.claudeBin = take(); break;
      case "--gemini-bin": opts.geminiBin = take(); break;
      case "--opencode-bin": opts.opencodeBin = take(); break;
      case "--auto-chroma": opts.autoChroma = true; break;
      case "--no-auto-chroma": opts.autoChroma = false; break;
      case "--auto-chroma-max-swaps": opts.autoChromaMaxSwaps = Number.parseInt(take(), 10); break;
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
  if (opts.qcJudge !== "auto" && opts.qcJudge !== "codex") {
    throw new Error(`--qc-judge must be "auto" or "codex" (got ${opts.qcJudge})`);
  }
  if (opts.onlyGroup && !["idle", "locomotion", "combat", "death"].includes(opts.onlyGroup)) {
    throw new Error(`--only-group must be one of idle, locomotion, combat, death (got ${opts.onlyGroup})`);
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
    "  --skip-qc                  skip the post-Codex QC loop (legacy behavior)",
    "  --qc-max-retries <n>       per-group QC loop retry cap (default: 3)",
    "  --qc-auto-regen            QC loop auto-invokes regen-group --apply on regen actions (costs codex calls)",
    "  --qc-judge auto|codex      QC decision policy (default: auto = deterministic heuristic recommendations)",
    "  --only-group <name>        REGEN-ONLY mode: scope to ONE group strip (idle|locomotion|combat|death)",
    "  --skip-sheet-qc            skip the post-assembly sheet-QC (heuristic + vision + animation-flow)",
    "  --sheet-qc-max-rounds <n>  convergence cap for the sheet-QC loop (default: 5)",
    "  --sheet-qc-fallback <m>    heuristic / none / always (default: always — union vision + heuristic)",
    "  --responsive-cell / --no-responsive-cell",
    "                              grow cell dims to fit poses with target_fill > 1 (default: ON)",
    "  --check-animation-flow / --no-check-animation-flow",
    "                              run per-phase 3-cell strip review through codex (default: ON)",
    "  --auto-regen / --no-auto-regen",
    "                              auto-spawn codex --only-group=<phase> on `regen` actions (default: ON)",
    "  --auto-regen-max-per-phase <n>",
    "                              cap per-phase auto-regen attempts (default: 2)",
    "  --auto-declean-frames / --no-auto-declean-frames",
    "                              after the codex session exits, scrub leftover frame-guide pixels",
    "                              (soft-matte halo + gray-rectangle leaks at seed-template positions)",
    "                              from each chroma-keyed group strip BEFORE validate-group-bbox runs",
    "                              (default: ON)",
    "  --frame-gate / --no-frame-gate",
    "                              after declean, run the DETERMINISTIC frame gate on every group strip",
    "                              (MISSING/DUPLICATE/SCALE_OUTLIER/phase-motion, zero tokens). Advisory:",
    "                              REPORTS blocking groups; sprite still ships (default: ON)",
    "  --gate-auto-regen / --no-gate-auto-regen",
    "                              let a blocking frame-gate group spawn a targeted codex --only-group regen",
    "                              whose prompt NAMES the deterministic defect (default: OFF — operator-triggered)",
    "  --gate-auto-regen-max-per-phase <n>",
    "                              cap per-phase frame-gate auto-regen attempts (default: 2)",
    "  --single-call-gen / --no-single-call-gen",
    "                              EXPERIMENTAL: render all 12 frames in ONE image_gen call",
    "                              (4-row × 3-col grid) for consistent style/direction/identity,",
    "                              then slice the rows into the 4 group strips (default: OFF)",
    "  --two-call-gen / --no-two-call-gen",
    "                              EXPERIMENTAL (recommended over single-call): TWO image_gen calls",
    "                              of 6 frames each (movement = idle+loco, action = combat+death),",
    "                              512×512 cells = 2× single-call resolution + consistent (default: OFF)",
    "  --rekey-from-raw / --no-rekey-from-raw",
    "                              re-key each raw strip with the manifest chroma (conservative key +",
    "                              adaptive despill) instead of the agent's edge-eating key (default: ON)",
    "  --equalize-groups / --no-equalize-groups",
    "                              after assembly, level every frame to one on-screen size via",
    "                              `assets equalize-groups --per-cell` (deterministic, default: ON)",
    "  --evaluator-agent <agent>   default agent for ALL eval calls (sheet-QC, animation-flow,",
    "                              chroma re-check). One of: claude|codex|gemini|opencode|heuristic.",
    "                              All backends are CLI-only (no HTTP API). Default: claude.",
    "                              Falls back through claude → codex → gemini → heuristic if",
    "                              the requested CLI is unavailable.",
    "  --evaluator-model <model>   model alias for the chosen agent:",
    "                                claude: opus|sonnet|haiku  (default: opus-4-7)",
    "                                gemini: pro|flash|flash-lite  (default: 2.5-pro)",
    "  --sheet-qc-agent <agent>    override --evaluator-agent for the sheet-QC call only",
    "  --anim-flow-agent <agent>   override --evaluator-agent for the animation-flow call only",
    "  --chroma-eval-agent <agent> override --evaluator-agent for the chroma re-check call only",
    "  --claude-bin <path>         override claude binary (default: claude on PATH)",
    "  --gemini-bin <path>         override gemini binary (default: gemini on PATH)",
    "  --opencode-bin <path>       override opencode binary (default: opencode on PATH)",
    "  --auto-chroma / --no-auto-chroma",
    "                              after the reference image is generated, empirically check",
    "                              whether the chosen chroma collides with body pixels. If unsafe,",
    "                              swap to a safer profile and re-run the unit. (default: ON)",
    "  --auto-chroma-max-swaps <n> cap chroma swap attempts per unit (default: 2)",
    "",
    "Sessions are fully sequential. The driver re-reads the progress ledger",
    "after each codex exit to decide success; codex stdout is logged but not",
    "trusted for ledger state.",
    "",
    "After each sprite is generated, the QC loop runs eval-animation on the",
    "4 group strips, applies flip-cell / override-cell auto-fixes from the",
    "heuristic recommendations, and re-assembles when corrections were",
    "applied. Debug bundles land under .tmp/debug/qc-loop/<asset>-<group>-<ts>/.",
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
//
// `--only-group=<name>` is a REGEN-ONLY override: it bypasses the
// ledger-pending filter for the named unit's sprite entry (the sprite
// is normally done by the time the QC loop calls regen-group). The
// queue becomes exactly ONE unit with pending=[sprite]. This is the
// only legitimate way to ask the driver to redo work that's already
// marked done, and it must be paired with --unit=<slug>.
function buildUnitQueue(allEntries, ledger, opts) {
  if (opts.onlyGroup) {
    if (!opts.unit) {
      throw new Error("--only-group requires --unit=<slug>");
    }
    const spriteEntry = allEntries.find(
      (e) => e.id === `unit:${opts.unit}:sprite`,
    );
    if (!spriteEntry) {
      throw new Error(`--only-group: no sprite asset found for unit ${opts.unit}`);
    }
    return [{
      slug: opts.unit,
      pack: spriteEntry._pack,
      pending: [{ id: spriteEntry.id, role: "sprite" }],
    }];
  }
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
// `scope.onlyGroup` (optional) restricts the session to regenerating
// ONE group strip of the sprite asset. The driver's QC loop uses this
// when `eval-animation` flags a group with a `regen` recommendation:
// Computes `.tmp/<YYYYMMDD_HHMMSS>/<slug>/` using LOCAL time so each
// run gets its own scratch folder — multiple runs on the same day no
// longer overwrite each other's strips. The path is pre-computed ONCE
// per unit per run and passed BOTH into the codex prompt (so the shell
// doesn't recompute and risk drifting onto a different second) AND
// into the QC hooks (so they know where the group strips landed
// without scraping the agent's last-message). Returns a REPO-RELATIVE
// path so the prompt embeds something portable.
//
// Pre-2026-05-27 format was `.tmp/<YYYYMMDD>/<slug>/` (date only) —
// changed to `<YYYYMMDD_HHMMSS>` after multiple same-day runs on the
// same unit clobbered prior strips, leaving only one trace (the
// `-failed-boundary-attempt1.png` siblings) of the prior render.
export function computeUnitWorkDir(slug, when = new Date()) {
  const yyyy = when.getFullYear();
  const mm = String(when.getMonth() + 1).padStart(2, "0");
  const dd = String(when.getDate()).padStart(2, "0");
  const HH = String(when.getHours()).padStart(2, "0");
  const MM = String(when.getMinutes()).padStart(2, "0");
  const SS = String(when.getSeconds()).padStart(2, "0");
  return path.posix.join(".tmp", `${yyyy}${mm}${dd}_${HH}${MM}${SS}`, slug);
}

// `assets:regen-group <id> --group=<name> --apply` invokes the driver
// with --only-group=<name> so the codex session re-renders just that
// 3-pose strip instead of the whole sprite.
function buildPerUnitPrompt(unit, scope = {}, opts = {}) {
  const unitWorkDirRel = opts.unitWorkDirRel ?? computeUnitWorkDir(unit.slug);
  const chromaOverride = opts.chromaOverride ?? null;
  const twoCallGen = Boolean(opts.twoCallGen);
  const singleCallGen = Boolean(opts.singleCallGen) && !twoCallGen;
  const chromaForSeedTemplate = chromaOverride ?? "<from prompt.txt>";
  const idLines = unit.pending
    .map((p) => `  - unit:${unit.slug}:${p.role}   (role: ${p.role})`)
    .join("\n");

  const slugDash = unit.slug.replaceAll("_", "-");
  const GROUP_INDEX = { idle: 1, locomotion: 2, combat: 3, death: 4 };
  const gateFindings = Array.isArray(scope.gateFindings) ? scope.gateFindings.filter((s) => typeof s === "string" && s) : [];
  const scopeBlock = scope.onlyGroup
    ? [
      "<scope>",
      `REGEN-ONLY MODE: this session must regenerate ONLY group ${GROUP_INDEX[scope.onlyGroup]} ("${scope.onlyGroup}") of the sprite for unit \`${unit.slug}\`.`,
      "",
      ...(gateFindings.length > 0
        ? [
          "KNOWN DEFECTS in the current strip — detected DETERMINISTICALLY from the pixels (not opinion). Your redraw MUST fix EACH of these:",
          ...gateFindings.map((reason) => `  • ${reason}`),
          "Draw 3 DISTINCT poses that ADVANCE the motion: never copy one cell into another, never leave a cell blank or faint, keep all three at the SAME body scale, and follow the phase's motion arc (locomotion: stride → low gathered passing → mirror stride; combat: windup → furthest-reach contact → recover; death: progressive collapse, each frame lower/flatter than the last).",
          "",
        ]
        : []),
      "Hard scope rules — DO NOT VIOLATE:",
      `  1. Skip every \`reference\` / \`portrait\` / \`icon\` step. The reference must already exist at the pack path; copy it to \`$UNIT_WORK/reference-alpha.png\` for local reads and proceed.`,
      `  2. For the sprite: do NOT regenerate the other 3 group strips. Only group ${GROUP_INDEX[scope.onlyGroup]} (\`${scope.onlyGroup}\`) needs a fresh \`image_gen\` call.`,
      `  3. Produce \`$UNIT_WORK/sprite/group-${GROUP_INDEX[scope.onlyGroup]}-${scope.onlyGroup}.png\` (chroma-keyed) as the only new artifact.`,
      `  4. DO NOT run \`assets:assemble\` — the QC loop re-assembles after collecting the corrected strip from the driver.`,
      `  5. DO NOT call \`assets:done\` — the sprite ledger entry is owned by the QC loop after re-assembly.`,
      "",
      "After producing the strip, exit the session.",
      "</scope>",
      "",
    ].join("\n")
    : "";

  return [
    scopeBlock,
    "<task>",
    scope.onlyGroup
      ? `Regenerate ONE group strip (\`${scope.onlyGroup}\`) for unit \`${unit.slug}\` (pack \`${unit.pack}\`) per <scope> above, then exit.`
      : `Generate all pending visual assets for unit \`${unit.slug}\` (pack \`${unit.pack}\`) in THIS session, then exit. Do NOT touch any other unit.`,
    "</task>",
    "",
    "<pending_ids>",
    idLines,
    "</pending_ids>",
    "",
    "<workspace>",
    "Use the EXACT pre-computed workspace path below. The driver locked",
    "this path in at session start so the post-session QC hooks know",
    "where your group strips landed; do NOT substitute a `date +%Y%m%d`",
    "expression — use the literal value:",
    "",
    `    UNIT_WORK=\"${unitWorkDirRel}\"`,
    "    mkdir -p \"$UNIT_WORK/reference\" \"$UNIT_WORK/sprite\" \\",
    "             \"$UNIT_WORK/portrait\" \"$UNIT_WORK/icon\"",
    "",
    "ASSET_WORK for each id resolves to `$UNIT_WORK/<kind>/` where <kind> is",
    "`reference`, `sprite`, `portrait`, or `icon`. Do NOT invent other folder",
    "names (no `<YYYYMMDD-HHMMSS>-<slug>`, no `unit-references/`, no per-id",
    "underscore-mangled names). All artifacts for this unit live under",
    `\`$UNIT_WORK\`.`,
    "</workspace>",
    "",
    "<order>",
    "Process the ids in the order listed above:",
    "  1. `reference` (if pending) — ONE image_gen call: canonical full-body",
    "     creature reference at 1024×1024 RGBA. Save raw to",
    "     `$UNIT_WORK/reference/raw.png`, chroma-key to",
    "     `$UNIT_WORK/reference-alpha.png` (kept at unit root so sprite/portrait/",
    `     icon can all read the same file), then copy to the pack:`,
    "",
    "     IMAGE_GEN PROMPT APPEND (after the per-asset prompt.txt text and the",
    "     chroma-key suffix, BEFORE submitting to image_gen):",
    "",
    "         Clean identity rendering. Smooth coat with continuous brushwork.",
    "         NO scattered white specks, NO painted dust or ash glints, NO",
    "         isolated bright pixels in the fur or skin. Hair tufts and rib",
    "         highlights stay as soft continuous strokes, never as discrete",
    "         dots. Magical signatures (eyes, ember accents) are continuous",
    "         soft glows, NOT speckled noise. The reference is the identity",
    "         anchor that sprite/portrait/icon will all clone — noise here",
    "         propagates to every downstream asset.",
    "",
    "         REFERENCE POSE CONTRACT (CRITICAL). This is the IDENTITY anchor,",
    "         NOT an action frame. Render the character in a STANDING-ON-",
    "         GROUND idle pose — full-body, weight settled, calmly alert.",
    "         GROUNDED STANCE RULE (applies to EVERY creature type, including",
    "         flyers): the character's lowest limb / talon / foot / paw touches",
    "         an implicit ground line. NEVER mid-air. NEVER hovering. NEVER",
    "         mid-flight. For winged creatures (phoenix, drake, wyvern, etc.):",
    "         wings folded behind the body OR half-spread but RELAXED at the",
    "         sides — NOT flared into a combat sweep, NOT lifted overhead for",
    "         takeoff, NOT actively flapping. The bird PERCHES on the ground",
    "         like a hawk at rest. Talons / claws / feet PLANTED. If the",
    "         subject's `pose_idle` text says `hovering` or `mid-flight` or",
    "         `wings spread`, OVERRIDE it with the grounded stance — that",
    "         text is for the sprite's idle animation, not for the identity",
    "         anchor (the reference must show the character at the most",
    "         neutral possible stance the engine can later animate FROM).",
    "         IGNORE every `pose_attack_*`, `pose_hit`, `pose_death`, and any",
    "         other action-pose key in the subject block — those describe",
    "         the SPRITE animation phases, NOT this reference. Specifically:",
    "         NO mid-strike pose, NO mid-leap, NO wings fully flared into",
    "         combat sweep, NO talons forward, NO body torquing, NO open-",
    "         mouth strike, NO falling/collapsing pose. Weight balanced (both",
    "         feet for bipeds, all four limbs for quadrupeds, talons/feet on",
    "         the ground with wings relaxed for flyers). Primary striking",
    "         element (weapon / fangs / claws / beak) held in its idle",
    "         position, NOT extended. A dynamic action pose here biases every",
    "         subsequent sprite-group render — the AI inherits the reference's",
    "         pose energy and over-dramatizes the idle / breath-cycle frames",
    "         the engine alternates most often. Calm, neutral, GROUNDED; the",
    "         sprite will supply the action.",
    "",
    "         COLOR GUARD (CRITICAL). The chroma color named in the chroma-",
    "         key suffix below is BACKGROUND-ONLY. NEVER paint it onto the",
    "         character — not as ember veins, not as cracks, not as eye",
    "         glow, not as rim light, not as fur highlights, not as ambient",
    "         atmosphere, not as particles near the figure. All character",
    "         ember / glow / accent pixels use ONLY the palette colors named",
    "         in prompt.txt (ember-orange #F25C29, pyre-red #B82800, gold,",
    "         ash-white, charcoal). Chroma pixels on the character get",
    "         stripped by the post-process despill step and leave pale /",
    "         desaturated holes in the painting.",
    "",
    `         cp \"$UNIT_WORK/reference-alpha.png\" \\`,
    `           \"resources/packs/${unit.pack}/assets/references/${slugDash}.png\"`,
    "         npm run --silent assets:done -- \"unit:" + unit.slug + ":reference\"",
    "",
    "     If `reference` is NOT in <pending_ids>, the pack file already exists.",
    "     Copy it to the workspace for local reads:",
    "",
    `         cp \"resources/packs/${unit.pack}/assets/references/${slugDash}.png\" \\`,
    "           \"$UNIT_WORK/reference-alpha.png\"",
    "",
    "  2. `sprite` (if pending) — v2 4-group / 3-poses-per-call flow.",
    "     - `assets:seed-template -- --reference=$UNIT_WORK/reference-alpha.png",
    `        --type=<...> --chroma=${chromaForSeedTemplate} --cells=3`,
    `        --out-dir=$UNIT_WORK/sprite\` (1086×724 template, 3 cells).`,
    ...(chromaOverride
      ? [
          "",
          `   NOTE (chroma override active): the driver has resolved this unit's chroma`,
          `   to \`${chromaOverride}\` (sidecar at \`$UNIT_WORK/chroma.json\`). Use this`,
          `   value verbatim — IGNORE the \`Chroma profile:\` line in prompt.txt for`,
          `   the seed-template AND the image_gen background suffix.`,
        ]
      : []),
    ...(twoCallGen
      ? [
        "     - TWO-CALL MODE: render the 12 frames in TWO image_gen calls of",
        "       6 frames each (higher per-pose resolution than single-call,",
        "       still one shared look per call). image_gen ONLY outputs",
        "       1024×1024, 1024×1536, 1536×1024 — use **1536×1024** (a 2-row ×",
        "       3-col grid = 512×512 cells). Build the 6-cell template (stack",
        "       the 3-cell seeded template 2× and resize):",
        "         magick $UNIT_WORK/sprite/seeded-template.png \\",
        "           $UNIT_WORK/sprite/seeded-template.png -append \\",
        "           -resize 1536x1024\\! $UNIT_WORK/sprite/seeded-template-6.png",
        "       CALL A (MOVEMENT): ONE image_gen at OUTPUT SIZE 1536×1024,",
        "       loading `seeded-template-6.png` + `reference-alpha.png`:",
        "         row 1 = idle:       idleA / idleB / neutral anchor",
        "         row 2 = locomotion: strideA / passing / strideB",
        "       Save raw → `$UNIT_WORK/sprite/movement-raw.png`.",
        "       CALL B (ACTION): a SECOND image_gen at 1536×1024, loading",
        "       `seeded-template-6.png` + `reference-alpha.png` AND ALSO",
        "       `movement-raw.png` (so the wolf MATCHES what Call A drew —",
        "       same fur, same accessories, same FACING):",
        "         row 1 = combat:     windup / contact / recover",
        "         row 2 = death:      hit recoil / falling / lying",
        "       Save raw → `$UNIT_WORK/sprite/action-raw.png`.",
        "       SAME wolf, SAME facing, SAME style across BOTH calls. Apply the",
        "       IMAGE_GEN PROMPT APPEND rules below to every cell. Save ONLY",
        "       movement-raw.png + action-raw.png — DO NOT chroma-key, DO NOT",
        "       slice (the driver does both).",
      ]
      : singleCallGen
      ? [
        "     - SINGLE-CALL MODE: render ALL 12 frames in ONE image_gen call",
        "       (this REPLACES the 4 per-group calls). CRITICAL: image_gen ONLY",
        "       outputs these sizes — 1024×1024, 1024×1536 (portrait), 1536×1024",
        "       (landscape). Use **1536×1024** (a wide quadruped fits a 4-row ×",
        "       3-col landscape grid). Build the 12-cell template at that EXACT",
        "       size — stack the 3-cell seeded template 4× and resize:",
        "         magick $UNIT_WORK/sprite/seeded-template.png \\",
        "           $UNIT_WORK/sprite/seeded-template.png \\",
        "           $UNIT_WORK/sprite/seeded-template.png \\",
        "           $UNIT_WORK/sprite/seeded-template.png -append \\",
        "           -resize 1536x1024\\! $UNIT_WORK/sprite/seeded-template-12.png",
        "       Then ONE image_gen call at OUTPUT SIZE 1536×1024, loading",
        "       `seeded-template-12.png` + `reference-alpha.png`, painting all",
        "       12 poses into the grid:",
        "         row 1 (top) = idle:       idleA / idleB / neutral anchor",
        "         row 2       = locomotion: strideA / passing / strideB",
        "         row 3       = combat:     windup / contact / recover",
        "         row 4 (bot) = death:      hit recoil / falling / lying",
        "       Because it is ONE generation, style, direction, colouring and",
        "       accessories STAY IDENTICAL across all 12 frames — that is the",
        "       whole point of this mode. ALL 12 FRAMES MUST FACE THE SAME",
        "       DIRECTION. Apply the IMAGE_GEN PROMPT APPEND rules below to",
        "       EVERY one of the 12 cells (each row is the same 3-cell layout",
        "       — keep each character inside its own cell box, never crossing",
        "       into a neighbour cell horizontally OR vertically). Save the",
        "       raw result to `$UNIT_WORK/sprite/all12-raw.png` — that is the",
        "       ONLY artifact you produce. DO NOT chroma-key and DO NOT slice",
        "       it; the driver slices all12-raw.png into the 4 group strips",
        "       and re-keys them.",
      ]
      : [
        "     - FOUR single-shot `image_gen` calls — one per phase, 3 poses each:",
        "         group 1: idle      (cells 0–2 — idleA / idleB / neutral anchor)",
        "         group 2: locomotion(cells 3–5 — strideA / passing / strideB)",
        "         group 3: combat    (cells 6–8 — windup / contact / recover)",
        "         group 4: death     (cells 9–11 — hit recoil / falling / lying)",
        "       Each call loads `seeded-template.png` + `reference-alpha.png`.",
        "       GENERATE THE GROUPS STRICTLY IN ORDER 1 → 2 → 3 → 4. For groups",
        "       2, 3 and 4, ALSO attach as references the already-rendered",
        "       `$UNIT_WORK/sprite/group-1-idle-raw.png` (the cleanest finished",
        "       view of the creature) AND the immediately-preceding group's",
        "       `$UNIT_WORK/sprite/group-<N-1>-<phase>-raw.png`, and match THEIR",
        "       rendered fur, colouring, accessories (collar/pendant) and brush",
        "       style EXACTLY — not only the original reference. Chaining each",
        "       group to what was ALREADY DRAWN is what stops style / accessory",
        "       drift across the 4 separate calls (the reference alone is not",
        "       enough — the model re-interprets it per call). Output:",
        "       `$UNIT_WORK/sprite/group-N-<phase>-raw.png`.",
      ]),
    "       NO K=2. Single-shot per group. **DO NOT regenerate** a group",
    "       just because the post-chroma-key validator flagged size",
    "       variance — the post-assembly sheet-QC (external to this session)",
    "       fixes size mismatches via `target_fill` overrides + responsive-",
    "       cell re-assembly. The only conditions that warrant regeneration",
    "       INSIDE this session are FATAL ones flagged by",
    "       `assets:validate-group-bbox --fatal-only` (see GROUP-BBOX",
    "       VALIDATION below): EMPTY cells or BOUNDARY-touched cells.",
    "",
    "       IMAGE_GEN PROMPT APPEND (attach to EACH of the 4 group prompts,",
    "       after the per-cell `ai_pose_directive` block, BEFORE the chroma-key",
    "       suffix):",
    "",
    "         IDENTITY LOCK (CROSS-GROUP — READ FIRST). `reference-alpha.png`",
    "         is the ONE canonical creature. This is ONE of FOUR separate",
    "         image_gen calls for the SAME unit; ALL 12 frames across all 4",
    "         calls must read as the EXACT SAME individual, not four different",
    "         interpretations of it. In EVERY pose reproduce the reference's:",
    "           • EXACT FACING — EVERY single frame faces the SAME direction",
    "             as `reference-alpha.png`. NEVER mirror, flip, or reverse a",
    "             frame. If the reference's head points RIGHT, all 12 frames",
    "             have the head pointing RIGHT (a walk/run/lunge moves the",
    "             LEGS, not the facing). Mixed left/right facing across frames",
    "             is the #1 thing that breaks the animation — do NOT do it.",
    "           • EXACT ACCESSORIES — every collar, strap, harness, buckle,",
    "             charm/pendant, armor piece. Same shape, same metal/colour,",
    "             same placement. Do NOT add, drop, resize, restyle, or move",
    "             any accessory between frames or groups. If the reference",
    "             wears a collar with a hanging pendant, EVERY frame wears",
    "             that SAME collar + pendant — present and visible unless the",
    "             pose physically occludes it.",
    "           • EXACT COLOURING + MARKINGS — base coat colour, fur pattern,",
    "             ember/glow accents (same hue + placement), eye colour.",
    "           • EXACT PROPORTIONS — head size, muzzle length, ear shape,",
    "             leg / torso / tail ratios, body mass.",
    "           • EXACT RENDERING STYLE — same brushwork, detail density,",
    "             light direction, edge finish as the reference. Do NOT drift",
    "             to a cleaner, rougher, flatter, or more painterly style in",
    "             any group; match the reference's finish in all 4 calls.",
    "         Before finalizing a call, mentally diff it against",
    "         `reference-alpha.png`: if a viewer could tell these frames came",
    "         from a different generation than the other groups, they DRIFTED",
    "         — redraw to match the reference.",
    "",
    "         POSE DISCIPLINE (the reference is a low PROWL — match its",
    "         IDENTITY, NOT its crouch, for every phase):",
    "           • IDLE = a NEUTRAL STANDING pose — all four legs planted",
    "             straight under an even-weighted body, head level/up, alert.",
    "             Do NOT draw idle as a crouch, stalk, or prowl. The 3 idle",
    "             frames differ only by a faint breathing rise/settle.",
    "           • LOCOMOTION = a GROUNDED trot, near-zero vertical bounce.",
    "             The passing (middle) frame keeps all paws skimming the",
    "             ground, legs gathered low — it is NOT a leap and NOTHING is",
    "             airborne. Stride A / stride B are opposite diagonal reaches.",
    "           • COMBAT contact = a forward bite-LUNGE that stays LOW and",
    "             level (body stretched horizontally, jaws thrust ahead). Do",
    "             NOT rear up or leap HIGH into the air — a wolf strikes",
    "             forward, not upward. Windup loads weight back; recover",
    "             settles to stance.",
    "           • DEATH = a progressive collapse: recoil/flinch → buckle &",
    "             fall → lie flat on the side. The final lying frame is WIDER",
    "             and LOWER to the ground than every other frame.",
    "         Keep every pose's PAWS on a common ground line so the assembled",
    "         animation does not bob or 'jump' vertically between frames.",
    "",
    "         FILL THE INNER POSE-TARGET BOX. The seeded template is a",
    "         SOLID CHROMA strip 1086×362 in size, with 3 reference",
    "         creatures composited at the cell centers (x = 181, x = 543,",
    "         x = 905). Each cell carries TWO visible chroma-tinted",
    "         rectangle outlines — both lie inside the chroma-key kill",
    "         zone and disappear during post-processing:",
    "           • OUTER frame (272×272 at innerX=45, innerY=45 per cell):",
    "             the hard 'do not cross' boundary. Cell 0 outer frame at",
    "             x = 45..317, cell 1 at x = 407..679, cell 2 at",
    "             x = 769..1041. Anything past these lines gets sliced",
    "             into a neighbour cell.",
    "           • INNER pose-target frame (~250×250, centered inside the",
    "             outer frame): the visible 'fill THIS box' target. The",
    "             reference creature is composited to align with this",
    "             inner box. Match its size — paint each character to",
    "             fill the inner pose-target frame, not the outer frame.",
    "         Use any palette color EXCEPT the chroma color and the frame",
    "         tint (both will be keyed out).",
    "",
    "         FRAME-GUIDE CONTRACT (READ TWICE). The two green/teal rectangle",
    "         outlines per cell are LAYOUT GUIDES ONLY — not part of the",
    "         character. DO NOT trace, paint over, or re-render them in any",
    "         color. NEVER render gray, white, black, charcoal, or any other",
    "         neutral border at the frame positions. Re-rendering them in a",
    "         non-chroma color creates a PERMANENT gray rectangle around every",
    "         cell that destroys the assembled animation (gray ≠ chroma, so",
    "         the chroma-key post-process cannot remove it). The chroma-key",
    "         step removes the original green frames automatically — leave",
    "         them green, or omit them entirely. If you find yourself drawing",
    "         a rectangular outline anywhere except the character's own armor",
    "         or weapon edges, STOP.",
    "",
    "         THE HARD CONSTRAINT: paint 3 distinct characters at the 3",
    "         reference-creature positions. Do NOT let one character's",
    "         body, limbs, tail, or weapon cross into a neighbour's cell",
    "         (i.e., past x = 362 or x = 724). The assembler slices the",
    "         strip at exactly x = 362 and x = 724 — anything crossing",
    "         those lines gets split between two cells in the final sheet.",
    "         If an action pose (leap, lunge, strike, rear, fall) doesn't",
    "         fit within the inner pose-target box, SHRINK THE CHARACTER",
    "         until it does. Better a smaller readable pose than a split",
    "         one. The assembler height-normalizes every cell to a",
    "         consistent fill ratio after generation, so a slightly small",
    "         pose is corrected automatically — but a pose that overflows",
    "         the OUTER frame is permanently broken.",
    "",
    "         To help yourself stay on grid: visualise the cell boundaries",
    "         as INVISIBLE vertical lines at x = 362 and x = 724. Each",
    "         character should sit centered on x = 181 / 543 / 905. Their",
    "         widest pose-extent (tail tip → nose, blade tip → back foot)",
    "         must stay within 181 px of their cell center.",
    "",
    "         POSE-SIZE CONSISTENCY (intra-group) — HARD REQUIREMENT. The",
    "         3 poses in this group are the SAME creature mid-animation; a",
    "         viewer MUST read all 3 as one identical size. Keep the whole",
    "         SILHOUETTE ENVELOPE constant across the 3 frames: same",
    "         shoulder/back height, same body bulk, same head height and",
    "         neck angle, same overall footprint — vary ONLY the element",
    "         the animation actually moves (idle: a subtle breath / weight-",
    "         shift, NOT a raised head, lifted chest, or reared stance in",
    "         one frame; walk: the legs; attack: the striking limb's arc;",
    "         death: the progressive collapse). Do NOT draw any one frame",
    "         taller, puffier, head-raised, or more imposing than its",
    "         siblings.",
    "         WHY THIS IS ON YOU, NOT A LATER STEP: the assembler equalizes",
    "         torso MASS, but it CANNOT undo a pose that stands taller or",
    "         rears up — extra height/bulk that comes from POSE (not scale)",
    "         permanently reads as a bigger creature on the finished sheet.",
    "         There is no later size-fix for it. (Cross-PHASE height",
    "         differences ARE expected and fine — a lying death frame is",
    "         shorter than a standing idle; this rule governs only the 3",
    "         frames WITHIN this one phase.) `assets:validate-group-bbox`",
    "         emits an `[ADVISORY]` when frames deviate > ±15 % from the",
    "         group median in vertical extent — treat a flagged frame as a",
    "         REDRAW of that pose, not a 'the next layer will rescale it'.",
    "",
    "         COLOR GUARD. The chroma color is the BACKGROUND, never a",
    "         character color. The character body, fur, scales, hide, armor,",
    "         weapons, ember veins, cracks, eye glow, magical signatures,",
    "         particles, motes — every character pixel — must use ONLY the",
    "         colors named in the prompt.txt Palette block. DO NOT paint",
    "         chroma-colored ember veins, rim light, eye glow, fur highlights,",
    "         armor reflections, particles, or atmospheric glow. Chroma",
    "         pixels on the character become transparent holes after the",
    "         chroma-key step. (For warm-palette units: ember accents use",
    "         ember-orange #F25C29 or pyre-red #B82800, NEVER the chroma",
    "         color. Highlights use ash-white #E8E0D5 or gold #D9A441.)",
    "         Pure neutral grays / whites at the cell-frame positions are",
    "         FORBIDDEN — those are the frame-guide tracks; see the FRAME-",
    "         GUIDE CONTRACT above. Any neutral pixel at the 4-px-thick band",
    "         around (innerX, innerY) + (innerW, innerH) per cell becomes a",
    "         permanent boundary box on the assembled animation.",
    "",
    "         NOISE GUARD. NO scattered white specks, NO isolated bright",
    "         pixels in the fur / skin / armor. Highlights stay as soft",
    "         continuous brushwork, never as a field of discrete dots.",
    "         Floating ember-motes (2–4 per pose) are allowed per the style",
    "         guide but they are warm ember-orange particles drifting NEAR",
    "         the figure, NOT a speckled overlay ON the figure.",
    "",
    "       IMAGE_GEN PROMPT APPEND (ADDITIONAL — for the IDLE group prompt",
    "       ONLY, group 1, cells 0–2):",
    "",
    "         The 3 idle cells are 3 DIFFERENT poses, not 3 takes of the same",
    "         pose. Cell 0 = idle-A (relaxed standing / crouching, weight",
    "         centered, weapon or limbs lowered). Cell 1 = idle-B (subtle",
    "         breath-shift or weight-shift variant — head turned slightly,",
    "         shoulder dropped, weapon angled differently, or one foot",
    "         forward). Cell 2 = neutral anchor (the 'rest' frame between",
    "         breath cycles — legs closer together, blade or limbs settled",
    "         to centerline). Read the 3 per-cell `ai_pose_directive` lines",
    "         from prompt.txt VERBATIM as the per-cell intent and HONOR the",
    "         differences. If the 3 idle cells look the same at thumbnail",
    "         size, the sheet is broken — re-render with sharper per-cell",
    "         differentiation. BUT those differences are SUBTLE motion",
    "         details: the 3 idle frames must still share ONE silhouette",
    "         envelope — same standing height, same body bulk, same head",
    "         height. Differentiate by weight-shift / limb position / head-",
    "         TURN, NEVER by making a frame taller or head-RAISED. (Most",
    "         common failure: the cell-2 'neutral anchor' drawn alert or",
    "         rearing so it reads BIGGER than idle-A and idle-B — keep its",
    "         standing height equal to the other two.)",
    "     - Per group, post-process — SINGLE chroma-key step (no flatten):",
    "         python remove_chroma_key.py --input group-N-<phase>-raw.png \\",
    "           --key-color $CHROMA --out group-N-<phase>.png \\",
    "           --soft-matte --transparent-threshold 12 --opaque-threshold 220 --despill",
    "       Identical to the reference-image pipeline. No magenta",
    "       flatten step — the seeded template has only ONE color",
    "       (chroma) plus transparent gaps, so chroma-key alone is",
    "       enough. Character pixels survive untouched unless the AI",
    "       painted chroma onto the character (the COLOR GUARD clause",
    "       above forbids that).",
    "     - GROUP-BBOX VALIDATION (after all 4 chroma-keyed groups exist,",
    "       BEFORE assemble). Catches FATAL issues only — EMPTY cells or",
    "       characters CLIPPED to the cell boundary. Size variance and",
    "       cross-group spread are downgraded to `[ADVISORY]` lines and",
    "       resolved post-assembly by the sheet-QC pass (the driver runs",
    "       `assets:eval-sheet` after this session and applies",
    "       `target_fill` overrides via `assets:override-cell --multiply-",
    "       target-fill`, then re-assembles with `--responsive-cell`).",
    "",
    "         npm run --silent assets:validate-group-bbox -- \\",
    "           --groups=1=$UNIT_WORK/sprite/group-1-idle.png,\\",
    "                    2=$UNIT_WORK/sprite/group-2-locomotion.png,\\",
    "                    3=$UNIT_WORK/sprite/group-3-combat.png,\\",
    "                    4=$UNIT_WORK/sprite/group-4-death.png \\",
    "           --fatal-only",
    "",
    "       Exit 0 = no fatal issues (any `[ADVISORY]` lines are OK to",
    "       proceed past — sheet-QC handles them). Exit 1 = the validator",
    "       printed one or more `[FAIL] REGEN group <N>: …` lines for",
    "       EMPTY / BOUNDARY-touch / FRAME-LEAK failures; regenerate ONLY",
    "       the named groups (one image_gen call each) and re-run",
    "       validation. Repeat until exit 0. **Cap: 2 regen attempts per",
    "       group total** — if a group still fails on attempt 3, leave it",
    "       and proceed to assemble; the operator will inspect manually.",
    "",
    "       FRAME-LEAK failures specifically: if the validator reports",
    "       `frame guides leaked through chroma-key` on a group, try the",
    "       declean step FIRST before regenerating — it scrubs the gray",
    "       rectangles deterministically without a fresh image_gen call:",
    "         node scripts/declean-frame-leak.mjs \\",
    "           --in=$UNIT_WORK/sprite/group-N-<phase>.png \\",
    "           --in-place --cells=3",
    "       Then re-run the validator. Only if declean fails to recover",
    "       the strip should you regen.",
    "     - Single assemble call (reads `${ID}:hiq` from manifest, emits BOTH",
    "       hi-Q master + runtime downscale + animset):",
    "",
    "         npm run --silent assets:assemble -- \"$ID\" \\",
    "           --groups=1=$UNIT_WORK/sprite/group-1-idle.png,\\",
    "                    2=$UNIT_WORK/sprite/group-2-locomotion.png,\\",
    "                    3=$UNIT_WORK/sprite/group-3-combat.png,\\",
    "                    4=$UNIT_WORK/sprite/group-4-death.png \\",
    "           --cell-size=<runtime WxH from manifest> --no-validate",
    "",
    "     - THREE sequential `assets:done` calls (NEVER parallel — ledger races):",
    "",
    "         npm run --silent assets:done -- \"$ID\"           # runtime sprite",
    "         npm run --silent assets:done -- \"${ID}:hiq\"     # hi-Q master",
    "         npm run --silent assets:done -- \"${ID%:sprite}:animset\"",
    "",
    "  3. `portrait` (if pending) — ONE image_gen call. Load",
    "     `$UNIT_WORK/reference-alpha.png` as identity source. Output to",
    "     `$UNIT_WORK/portrait/raw.png`, chroma-key to `alpha.png`, resize to",
    "     the role dims, copy to pack, `assets:done`. APPEND the same COLOR",
    "     GUARD + NOISE GUARD clauses defined in step 2 — they apply to",
    "     EVERY image_gen call that uses a chroma-key background, not just",
    "     sprite groups.",
    "",
    "  4. `icon` (if pending) — same as portrait (incl. COLOR / NOISE GUARDS)",
    "     but at the icon dims.",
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
    "For EACH id in <pending_ids>, capture the canonical prompt once:",
    "",
    "    npm run --silent assets:prompt -- <id> > $ASSET_WORK/prompt.txt",
    "",
    "The prompt carries: style anchor, role/dims, palette hex, the manifest-",
    "locked `Chroma profile:` line (READ THIS — do NOT re-derive chroma from",
    "the palette; the boundary color of the wrong profile chews warm-palette",
    "highlights), subject block, and for sprites the 12 per-cell",
    "`ai_pose_directive` strings split into 4 groups of 3.",
    "",
    "For NON-sprite roles (reference, portrait, icon), pass the prompt text",
    "VERBATIM to image_gen, then APPEND the chroma-key suffix from planning doc",
    "step 4 — ONE image_gen call per asset.",
    "",
    "For the sprite role, do NOT pass prompt.txt verbatim. Build FOUR separate",
    "per-group prompts (each containing the 3 cell directives for that phase",
    "plus the shared style/palette/seeded-preserve directives) and issue 4",
    "image_gen calls — see <order> step 2.",
    "</per_asset_prompt_workflow>",
    "",
    "<hard_rules>",
    "- Built-in `image_gen` ONLY. Never use the Python CLI fallback",
    "  (`scripts/image_gen.py`, `gpt-image-2`, `gpt-image-1.5`, `generate-batch`).",
    "- Do NOT call `npm run assets:next`. Only process the ids in <pending_ids>.",
    "  Exit when the list is exhausted.",
    "- v2 4-group flow ONLY for sprite. Do NOT swap to `--candidates-a /",
    "  --candidates-b` or `--strip-a / --strip-b` mid-loop — the legacy K=2",
    "  paths bypass the hi-Q output and are incompatible with the `:hiq`",
    "  manifest entry that exists for every sprite.",
    "- `--cells=3` for `assets:seed-template`. The 6-cell legacy template is",
    "  for the deprecated K=2 flow only.",
    "- `assets:assemble` MUST run with `--cell-mode=deterministic` (the default).",
    "  Do NOT pass `--strict` on the first call.",
    "- After successful assemble, call `assets:done` SEQUENTIALLY for sprite,",
    "  sprite:hiq, animset. Never background or parallelize — the progress",
    "  ledger is a shared JSON file and parallel writes race.",
    "- File writes confined to `resources/packs/<pack>/` for final assets and",
    "  `$UNIT_WORK/` (= `" + unitWorkDirRel + "/`) for scratch.",
    "  Do NOT write outside this tree. Do NOT edit the manifest, the progress",
    "  ledger, or anything under `scripts/`, `package.json`,",
    "  `content-schema/schemas/`.",
    "- If the built-in `image_gen` tool fails for an asset, log `FAIL: <id>` and",
    "  move on to the next id in <pending_ids>. Do NOT retry indefinitely.",
    "  Do NOT falsely mark an asset done if the bytes were not produced.",
    "- Reuse `$UNIT_WORK/reference-alpha.png` across sprite/portrait/icon. Do",
    "  NOT regenerate the identity per asset — that re-introduces the 'three",
    "  close variants' drift the manifest-locked reference exists to fix.",
    "</hard_rules>",
    "",
    "<reply_format>",
    "Reply with one short paragraph (≤ 5 sentences):",
    "  - Which ids you marked done (the orchestrator verifies this against the ledger).",
    "  - Which ids you skipped or failed, with one-line reason each.",
    "  - The absolute path to your `$UNIT_WORK/` directory so the orchestrator",
    "    can review group strips, references, and post-process artifacts.",
    "Do not echo image data or full prompts.",
    "</reply_format>",
    "",
    "START NOW.",
    "",
  ].join("\n");
}

function timestampForFilename() {
  return dateTimeStamp();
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

async function runOneUnit({ unit, opts, runDir, scope = {}, unitWorkDirRel, chromaOverride = null }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  const unitDir = path.join(runDir, slugSafe);
  await fs.mkdir(unitDir, { recursive: true });

  const promptText = buildPerUnitPrompt(unit, scope, { unitWorkDirRel, chromaOverride, singleCallGen: opts.singleCallGen, twoCallGen: opts.twoCallGen });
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

// Codex-decide: an onDecide callback for runQcLoop that delegates
// the action choice to a Codex session. Used when --qc-judge=codex.
// Each call spawns one codex exec turn with the heuristic diagnostic
// in the prompt; Codex responds with a JSON `{ "actions": [...] }`
// block which we parse and return. On any parse / spawn / timeout
// failure, FALL BACK to the deterministic `autoDecide` so the QC
// loop still makes forward progress.
function buildCodexDecide({ codexBin, sandbox, bypassApprovals }) {
  return async function codexDecide(diagnostic) {
    const promptText = buildDecisionPrompt(diagnostic);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qc-decide-"));
    const lastMessagePath = path.join(tmpDir, "last.txt");
    try {
      const args = [
        "exec",
        "--cd", repoRoot,
        "--ephemeral",
        "--json",
        "-s", sandbox || "read-only",
        "-o", lastMessagePath,
        "--skip-git-repo-check",
      ];
      if (bypassApprovals) args.push("--dangerously-bypass-approvals-and-sandbox");
      args.push("-");
      const r = spawnSync(codexBin || "codex", args, {
        encoding: "utf8",
        input: promptText,
        timeout: 90 * 1000, // 90s cap for one decision
      });
      if (r.status !== 0) {
        process.stderr.write(`[qc-judge=codex] codex exec exit ${r.status}; falling back to autoDecide\n`);
        return autoDecide(diagnostic);
      }
      let lastMsg = "";
      try {
        lastMsg = await fs.readFile(lastMessagePath, "utf8");
      } catch {
        return autoDecide(diagnostic);
      }
      // Extract the FIRST {...} JSON block from the last message.
      const m = lastMsg.match(/\{[\s\S]*"actions"[\s\S]*\}/);
      if (!m) {
        process.stderr.write(`[qc-judge=codex] no JSON {actions:...} in codex response; falling back to autoDecide\n`);
        return autoDecide(diagnostic);
      }
      let parsed;
      try {
        parsed = JSON.parse(m[0]);
      } catch {
        process.stderr.write(`[qc-judge=codex] codex response JSON parse failed; falling back to autoDecide\n`);
        return autoDecide(diagnostic);
      }
      if (!Array.isArray(parsed.actions)) {
        process.stderr.write(`[qc-judge=codex] codex response missing "actions" array; falling back to autoDecide\n`);
        return autoDecide(diagnostic);
      }
      // Sanity-filter actions to the known types.
      const known = new Set(["flip", "override", "regen", "accept"]);
      return parsed.actions
        .filter((a) => a && typeof a.type === "string" && known.has(a.type) && a.type !== "accept")
        .map((a) => ({
          type: a.type,
          target: a.target,
          reason: a.reason ?? "codex decision",
        }));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

function buildDecisionPrompt(diagnostic) {
  const flagsList = (diagnostic.flags ?? []).map((f) => `  - ${f}`).join("\n") || "  (none)";
  const recList = (diagnostic.recommendations ?? [])
    .map((r) => `  - ${r.action}  target=${JSON.stringify(r.target)}  reason="${r.reason}"`)
    .join("\n") || "  (none)";
  const cellsSummary = (diagnostic.cells ?? [])
    .map((c) => `  cell ${c.index}: facing=${c.facing?.facing ?? "?"}  bbox=${c.bbox ? `${c.bbox.w}x${c.bbox.h}` : "null"}  area=${c.area}`)
    .join("\n");
  return [
    "<task>",
    `Decide what QC actions to take on a sprite group strip whose heuristic evaluator flagged the following issues. Respond with a JSON object — NOTHING ELSE — of the shape:`,
    "",
    "    { \"actions\": [ { \"type\": \"flip\"|\"override\"|\"regen\", \"target\": <int or object>, \"reason\": \"…\" } ] }",
    "",
    "Choose the MINIMUM set of actions that resolves all flagged issues. If a fix is obvious (e.g. one cell faces the wrong way) prefer `flip`. If the strip is fundamentally wrong (frozen walk cycle, non-monotonic attack progression, anatomy too different from siblings), prefer `regen`. If a single cell should be smaller / larger / inset more, use `override` with `target: { cell: <i>, target_fill?: <number>, padding_px?: <int>, direction?: \"left\"|\"right\" }`.",
    "",
    "An empty actions list means: accept the strip as-is despite the flags.",
    "",
    "Available action targets:",
    "  - flip:     target = cell index (integer, 0-based within the strip)",
    "  - override: target = { cell, target_fill?, padding_px?, direction? }",
    "  - regen:    target = group name (string: idle/locomotion/combat/death)",
    "</task>",
    "",
    "<diagnostic>",
    `group: ${diagnostic.groupName}`,
    `expectedFacing: ${diagnostic.expectedFacing ?? "(none)"}`,
    `flags:`,
    flagsList,
    "",
    "heuristic recommendations (auto-decide would just take these as-is):",
    recList,
    "",
    "per-cell measurements:",
    cellsSummary,
    "",
    "anatomy variance:",
    `  aspectSpread: ${(diagnostic.variance?.aspectSpread ?? 0).toFixed(3)}`,
    `  areaSpread:   ${(diagnostic.variance?.areaSpread ?? 0).toFixed(3)}`,
    "</diagnostic>",
    "",
    "<output_constraints>",
    "Respond with ONE JSON object. NO commentary. NO markdown fences. The first character of your response MUST be `{`.",
    "</output_constraints>",
  ].join("\n");
}

// Phase 4 QC hook: after Codex completes a unit's sprite, scan the
// per-group strip PNGs it wrote under <unitDir>/sprite/ and run the
// heuristic QC loop (eval-animation → autoDecide → flip-cell /
// override-cell / regen-group → re-eval, up to opts.qcMaxRetries).
// On full acceptance of all 4 groups, re-run `assets:assemble --groups`
// pointing at the QC-corrected strip paths so the final sheet
// reflects any flip-cell corrections. On any rejection (e.g. a regen
// recommendation that Phase 4 can't auto-execute), surface a clear
// log line so the operator knows which group needs manual rerun.
// `--skip-qc` disables this entirely (back to legacy behavior).
async function runQcForUnit({ unit, runDir, opts, unitWorkDirAbs }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  // Source-of-truth for the group strips is the codex session's
  // $UNIT_WORK (= .tmp/<YYYYMMDD_HHMMSS>/<slug>/) — pre-computed by
  // the driver, NOT the codex-driver scratch run-dir (which only holds
  // session.jsonl + the per-unit prompt). The runDir copy is kept for
  // a debug-bundle fallback when the unit-work path isn't readable.
  const unitDir = unitWorkDirAbs ?? path.join(runDir, slugSafe);
  const spriteDir = path.join(unitDir, "sprite");
  // Group strip naming convention follows codex-asset-generation-loop.md:
  // group-1-idle.png, group-2-locomotion.png, group-3-combat.png, group-4-death.png
  const groupOrder = [
    { idx: 1, name: "idle" },
    { idx: 2, name: "locomotion" },
    { idx: 3, name: "combat" },
    { idx: 4, name: "death" },
  ];
  const accepted = {};
  const rejected = [];
  const assetId = `unit:${unit.slug}:sprite`;
  for (const g of groupOrder) {
    const stripPath = path.join(spriteDir, `group-${g.idx}-${g.name}.png`);
    try {
      await fs.access(stripPath);
    } catch {
      // Strip wasn't produced — codex either skipped this group or named it differently.
      // Log + skip; the operator will see the gap in the QC summary.
      continue;
    }
    // Co-locate QC debug under the unit's sprite folder so all
    // artifacts for one unit-generation live in one place (next to
    // the source strips, under .tmp/<date>/<unit>/sprite/debug/).
    const debugDir = defaultDebugDir(stripPath, "qc-loop", g.name);
    let result;
    try {
      result = await runQcLoop({
        stripPath,
        groupName: g.name,
        assetId,
        cellCount: 3,
        maxRetries: opts.qcMaxRetries,
        onDecide: opts.qcJudge === "codex"
          ? buildCodexDecide({ codexBin: opts.codexBin, sandbox: opts.sandbox, bypassApprovals: opts.bypassApprovals })
          : autoDecide,
        debugDir,
        autoRegen: opts.qcAutoRegen,
        codexBin: opts.codexBin,
        regenTimeoutSeconds: opts.timeoutSeconds,
      });
    } catch (e) {
      rejected.push({ group: g.name, stripPath, reason: `QC loop crashed: ${e.message}` });
      continue;
    }
    if (result.accepted) {
      accepted[g.name] = result.acceptedStripPath;
    } else {
      rejected.push({ group: g.name, stripPath: result.acceptedStripPath, reason: result.reason ?? "unknown" });
    }
  }
  // Re-assemble only when every group was accepted AND at least one of
  // the QC-accepted strip paths differs from the original (i.e. a flip
  // actually changed the strip). When nothing changed, the Codex-run
  // assembly is already correct — re-running would be a no-op.
  const anyChanged = Object.entries(accepted).some(([name, p]) => {
    const original = path.join(spriteDir, `group-${groupOrder.find((g) => g.name === name).idx}-${name}.png`);
    return path.resolve(p) !== path.resolve(original);
  });
  let reassembled = false;
  if (rejected.length === 0 && Object.keys(accepted).length === groupOrder.length && anyChanged) {
    const groupsArg = groupOrder
      .map((g, i) => `${i + 1}=${accepted[g.name]}`)
      .join(",");
    const r = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "assets.mjs"),
        "assemble", assetId,
        `--groups=${groupsArg}`,
      ],
      { encoding: "utf8" },
    );
    reassembled = r.status === 0;
    if (!opts.quiet) {
      const tag = reassembled ? "ok" : "FAIL";
      process.stdout.write(`[qc] ${assetId}: re-assembled with QC-corrected strips (${tag})\n`);
    }
  }
  if (!opts.quiet) {
    const acceptedCount = Object.keys(accepted).length;
    const rejectedCount = rejected.length;
    process.stdout.write(`[qc] ${unit.slug}: ${acceptedCount} accepted / ${rejectedCount} rejected (debug bundles under .tmp/debug/qc-loop/)\n`);
    for (const r of rejected) {
      process.stdout.write(`[qc]   - ${r.group}: ${r.reason}\n`);
    }
  }
  return { accepted, rejected, reassembled };
}

// Capture stdout/stderr tail (avoid persisting megabytes of output
// while keeping the actionable error message). 8 KB is plenty for one
// CLI's output.
function tailOutput(s, maxBytes = 8192) {
  if (typeof s !== "string") return "";
  if (s.length <= maxBytes) return s;
  return `…[truncated ${s.length - maxBytes} bytes prefix]…\n${s.slice(-maxBytes)}`;
}

// Run an assets.mjs subcommand and capture status + truncated output
// for the sheet-qc debug bundle. Returns { ok, status, stdoutTail,
// stderrTail, durationMs, args } regardless of exit status — caller
// decides what to do with non-zero.
function runAssetsCli(args, { encoding = "utf8" } = {}) {
  const startedAt = Date.now();
  const r = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "assets.mjs"), ...args],
    { encoding },
  );
  return {
    ok: r.status === 0,
    status: r.status,
    stdoutTail: tailOutput(r.stdout),
    stderrTail: tailOutput(r.stderr),
    durationMs: Date.now() - startedAt,
    args,
  };
}

// Auto-chroma swap helper (2026-05-28). After a codex session
// produces a unit's reference image, scan the chroma-keyed result for
// pixels that fall inside the chroma-key fuzz radius. If the current
// chroma is unsafe AND a strictly safer profile exists AND the swap
// budget isn't exhausted, write a new sidecar + reset the unit's
// ledger entries so the next session re-runs with the new chroma.
//
// Returns:
//   { swapped: true,  newChroma, swapCount, reason }  → caller should re-run codex
//   { swapped: false, reason }                         → accept current reference
async function runChromaAutoSwap({ unit, unitWorkDirAbs, manifest, opts }) {
  if (!opts.autoChroma) {
    return { swapped: false, reason: "auto-chroma disabled" };
  }
  // Prefer the RAW (pre-key) reference for the collision measurement.
  // Over-extraction casualties (teal/azure fur within the green fuzz —
  // the "transparent head") are still present in the raw image; the
  // post-key reference-alpha.png has ALREADY erased them, so measuring
  // it always reports "safe" and never swaps (the bug this fixes). Fall
  // back to the keyed alpha image only when the raw is unavailable.
  const refAlphaPath = path.join(unitWorkDirAbs, "reference-alpha.png");
  const rawRefPath = path.join(unitWorkDirAbs, "reference", "raw.png");
  let measurePath = null;
  let rawMode = false;
  try {
    await fs.access(rawRefPath);
    measurePath = rawRefPath;
    rawMode = true;
  } catch {
    try {
      await fs.access(refAlphaPath);
      measurePath = refAlphaPath;
    } catch {
      return { swapped: false, reason: "no reference image present (skipped)" };
    }
  }
  // Resolve current chroma: sidecar > asset._chroma > pack._defaults._chroma > "green"
  const currentSidecar = await readChromaSidecar(unitWorkDirAbs);
  const currentSwapCount = currentSidecar?.swap_count ?? 0;
  const triedChromas = Array.isArray(currentSidecar?.tried) ? currentSidecar.tried.slice() : [];
  const allEntries = flattenManifest(manifest);
  const refAsset = allEntries.find((e) => e.id === `unit:${unit.slug}:reference`);
  let currentChroma = currentSidecar?.chosen ?? refAsset?._chroma ?? null;
  if (!currentChroma) {
    const packDefaults = (manifest?.packs ?? []).find((p) => p.packId === unit.pack)?._defaults;
    currentChroma = packDefaults?._chroma ?? "green";
  }
  // In RAW mode "body" is defined by excluding the solid fill, so the
  // recheck needs the current chroma's hex as the background color.
  const backgroundHex = rawMode ? (CHROMA_DEFAULT_PROFILES[currentChroma]?.chroma ?? null) : null;
  let recheck;
  try {
    recheck = empiricalRecheck({
      alphaPng: measurePath,
      profiles: CHROMA_DEFAULT_PROFILES,
      currentChroma,
      backgroundHex,
      // Disable the relative-improvement gate (2026-05-31). It compared an
      // ALTERNATIVE chroma's collision on an image generated with the
      // CURRENT chroma — but the dominant signal there is CHROMA BLEED (the
      // AI rim-lighting the subject in the background colour), which exists
      // only for the current colour. So an alternative always measured ~0 px
      // → the gate always "found" a safer option → the swap loop ping-ponged
      // green→magenta→green, burning a full codex regen per hop and often
      // landing back on the original colliding colour. The sub-2% "transparent
      // head" over-extraction the relative gate chased is now repaired
      // deterministically by the assembler's interior-hole fill, so only the
      // ABSOLUTE gate (>2% of the body genuinely erased) still drives a swap.
      relImprovementFactor: 0,
    });
  } catch (e) {
    return { swapped: false, reason: `recheck crashed: ${e.message}` };
  }
  if (recheck.safe) {
    return { swapped: false, reason: recheck.reason };
  }
  if (!recheck.suggested) {
    return { swapped: false, reason: recheck.reason };
  }
  if (currentSwapCount >= opts.autoChromaMaxSwaps) {
    if (!opts.quiet) {
      process.stderr.write(`[chroma] ${unit.slug}: swap budget exhausted (${currentSwapCount}/${opts.autoChromaMaxSwaps}); accepting best-of-${currentSwapCount + 1}\n`);
    }
    return { swapped: false, reason: `swap budget exhausted (${currentSwapCount}/${opts.autoChromaMaxSwaps})` };
  }
  // Oscillation guard (2026-05-31): never swap to a chroma already tried for
  // this unit. Each swap regenerates the reference and the empirical recheck
  // measures that fresh (bled) image, so re-trying an abandoned colour just
  // restarts the bounce. If the only suggestion is one we've tried, keep the
  // current chroma — the assembler's hole-fill repairs residual casualties.
  if (recheck.suggested && triedChromas.includes(recheck.suggested)) {
    if (!opts.quiet) {
      process.stdout.write(`[chroma] ${unit.slug}: oscillation guard — suggested ${recheck.suggested} already tried (${triedChromas.join(", ") || "—"}); keeping ${currentChroma} (residual casualties repaired by assemble hole-fill)\n`);
    }
    return { swapped: false, reason: `oscillation guard: suggested ${recheck.suggested} already tried; keeping ${currentChroma}` };
  }
  // SWAP. Write new sidecar, reset ledger entries for this unit's
  // visuals so the next session redoes them with the new chroma.
  const newSwapCount = currentSwapCount + 1;
  const nextTried = triedChromas.includes(currentChroma) ? triedChromas.slice() : [...triedChromas, currentChroma];
  if (!nextTried.includes(recheck.suggested)) nextTried.push(recheck.suggested);
  await writeChromaSidecar(unitWorkDirAbs, {
    chosen: recheck.suggested,
    reason: `auto-swap from ${currentChroma}: ${recheck.reason}`,
    swap_count: newSwapCount,
    candidate_scores: recheck.scoreboard,
    tried: nextTried,
  });
  // Reset the unit's visual ledger entries so they're re-processed.
  // Use the assets:reset subcommand for safety (it understands the
  // ledger schema invariants). Reset only the roles the next session
  // will need: reference + sprite + portrait + icon. Animset is
  // auto-done by assets:assemble so it'll regenerate naturally.
  const resetRoles = ["reference", "sprite", "sprite:hiq", "portrait", "icon", "animset"];
  for (const role of resetRoles) {
    const id = `unit:${unit.slug}:${role}`;
    runAssetsCli(["reset", id]);
  }
  if (!opts.quiet) {
    process.stdout.write(`[chroma] ${unit.slug}: swap ${currentChroma} → ${recheck.suggested} (swap_count=${newSwapCount}) — ${recheck.reason}\n`);
  }
  return {
    swapped: true,
    newChroma: recheck.suggested,
    swapCount: newSwapCount,
    reason: recheck.reason,
    scoreboard: recheck.scoreboard,
  };
}

// Spawn declean-frame-leak.mjs once per group strip the codex session
// left in $UNIT_WORK/sprite/. Idempotent — running on an already-clean
// strip is a no-op. Reports per-strip results, never throws on a single
// strip's failure (logs + continues). Returns a summary the caller can
// stash in the QC outcome bundle.
async function runDecleanForUnit({ unit, unitWorkDirAbs, opts }) {
  const spriteDir = path.join(unitWorkDirAbs, "sprite");
  const groupPhases = ["idle", "locomotion", "combat", "death"];
  const summary = { ran: [], skipped: [], failed: [] };
  for (let i = 0; i < groupPhases.length; i += 1) {
    const phase = groupPhases[i];
    const stripPath = path.join(spriteDir, `group-${i + 1}-${phase}.png`);
    try {
      await fs.access(stripPath);
    } catch {
      summary.skipped.push({ phase, reason: "missing", path: stripPath });
      continue;
    }
    const startedAt = Date.now();
    const r = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "declean-frame-leak.mjs"),
       `--in=${stripPath}`, "--in-place", "--cells=3", "--json"],
      { encoding: "utf8" },
    );
    const duration = Date.now() - startedAt;
    if (r.status !== 0) {
      summary.failed.push({ phase, path: stripPath, stderr: tailOutput(r.stderr), durationMs: duration });
      if (!opts.quiet) {
        process.stderr.write(`[declean] ${unit.slug}/${phase}: failed (exit ${r.status}) — ${tailOutput(r.stderr)}\n`);
      }
      continue;
    }
    summary.ran.push({ phase, path: stripPath, durationMs: duration });
  }
  if (!opts.quiet && summary.ran.length > 0) {
    process.stdout.write(`[declean] ${unit.slug}: cleaned ${summary.ran.length} group strip(s)\n`);
  }
  return summary;
}

// Derive the creature body-plan for the frame gate (quadruped | biped |
// flyer). It only gates WHICH phase-motion checks run (a flyer has no leg
// band, so leg-alternation is skipped). Reads an explicit manifest
// `_body_plan` if present, else maps `_airborne` fliers, else defaults to
// quadruped (the common creature case). Kept tolerant: a missing/odd value
// falls back to quadruped rather than throwing.
function resolveBodyPlan(asset) {
  const explicit = asset?._body_plan;
  if (typeof explicit === "string" && ["quadruped", "biped", "flyer"].includes(explicit)) {
    return explicit;
  }
  if (asset?._airborne === true) return "flyer";
  return "quadruped";
}

// Phase 3.6 hook: run the DETERMINISTIC frame gate on every group strip
// AFTER declean and BEFORE per-group QC / assembly. Shells out to the
// `assets gate-group` subcommand (which owns the magick/alpha plumbing and
// is unit-tested) per phase, parses its JSON verdict, logs blocking groups,
// and returns a summary. ZERO LLM tokens. Does NOT regenerate — that is
// resolveFrameGateBlocks' job (only when --gate-auto-regen is on).
async function runFrameGateForUnit({ unit, unitWorkDirAbs, opts }) {
  const spriteDir = path.join(unitWorkDirAbs, "sprite");
  const groupPhases = ["idle", "locomotion", "combat", "death"];
  let bodyPlan = "quadruped";
  try {
    const { manifest } = await loadDriverManifest();
    bodyPlan = resolveBodyPlan(findAssetInManifest(manifest, `unit:${unit.slug}:sprite`));
  } catch { /* manifest unreadable — default quadruped */ }
  const summary = { bodyPlan, groups: [], blockingPhases: [], skipped: [], failed: [] };
  for (let i = 0; i < groupPhases.length; i += 1) {
    const phase = groupPhases[i];
    const stripPath = path.join(spriteDir, `group-${i + 1}-${phase}.png`);
    try {
      await fs.access(stripPath);
    } catch {
      summary.skipped.push({ phase, reason: "missing", path: stripPath });
      continue;
    }
    // gate-group exits 1 when blocking (expected) and 0 when clean; in both
    // cases it prints the JSON verdict to stdout. Only a magick/parse
    // failure (no JSON) is a real error.
    const r = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "assets.mjs"), "gate-group", stripPath,
       `--group=${phase}`, "--cells=3", `--body-plan=${bodyPlan}`, "--no-debug-bundle", "--json"],
      { encoding: "utf8" },
    );
    let report = null;
    try { report = JSON.parse(r.stdout); } catch { /* not JSON */ }
    if (!report || typeof report.blocking !== "boolean") {
      summary.failed.push({ phase, path: stripPath, stderr: tailOutput(r.stderr) });
      if (!opts.quiet) process.stderr.write(`[frame-gate] ${unit.slug}/${phase}: gate could not run — ${tailOutput(r.stderr)}\n`);
      continue;
    }
    const findings = Array.isArray(report.findings) ? report.findings : [];
    summary.groups.push({ phase, blocking: report.blocking, findings });
    if (report.blocking) {
      summary.blockingPhases.push(phase);
      if (!opts.quiet) {
        const types = findings.filter((f) => f.type !== "FLIP").map((f) => f.type).join(", ");
        process.stdout.write(`[frame-gate] ${unit.slug}:sprite ${phase}: BLOCKING (${types}) — deterministic, 0 tokens\n`);
        for (const f of findings) {
          process.stdout.write(`[frame-gate]   ${f.type === "FLIP" ? "↔" : "✗"} ${f.type} cells=[${(f.cells ?? []).join(",")}]: ${f.reason}\n`);
        }
      }
    }
  }
  if (!opts.quiet && summary.blockingPhases.length === 0 && summary.groups.length > 0) {
    process.stdout.write(`[frame-gate] ${unit.slug}: all ${summary.groups.length} group(s) pass the deterministic gate (0 tokens)\n`);
  }
  return summary;
}

// Act on a frame-gate verdict. Default (gateAutoRegen off): emit operator
// guidance naming the groups that need a redraw — the sprite still ships
// (advisory, like per-group QC). Opt-in (--gate-auto-regen): spawn a fresh
// codex `--only-group=<phase>` session whose prompt NAMES the deterministic
// defects (scope.gateFindings → buildPerUnitPrompt), re-gate, repeat up to
// the per-phase cap. Returns the final (re-gated) summary.
async function resolveFrameGateBlocks({ unit, runDir, opts, unitWorkDirAbs, gateResult }) {
  if (!opts.gateAutoRegen) {
    if (!opts.quiet && gateResult.blockingPhases.length > 0) {
      process.stdout.write(
        `[frame-gate] ${unit.slug}: ${gateResult.blockingPhases.length} group(s) need a redraw: ${gateResult.blockingPhases.join(", ")}. ` +
        `Targeted rerun: npm run assets:codex-loop -- --unit ${unit.slug} --only-group=<phase>  (or pass --gate-auto-regen to auto-fix).\n`,
      );
    }
    return gateResult;
  }
  const cap = opts.gateAutoRegenMaxPerPhase ?? 2;
  const attempts = {};
  let current = gateResult;
  // Guard the outer loop with the attempt budget so a stubborn phase can't
  // spin forever: total spawns ≤ cap × 4 phases.
  while (current.blockingPhases.length > 0) {
    const phase = current.blockingPhases[0];
    const n = attempts[phase] ?? 0;
    if (n >= cap) {
      if (!opts.quiet) process.stderr.write(`[frame-gate] auto-regen SKIPPED for phase=${phase}: already attempted ${n}× (cap ${cap}). Operator must intervene.\n`);
      current.blockingPhases = current.blockingPhases.filter((p) => p !== phase);
      continue;
    }
    attempts[phase] = n + 1;
    const findings = (current.groups.find((g) => g.phase === phase)?.findings ?? [])
      .filter((f) => f.type !== "FLIP")
      .map((f) => f.reason);
    if (!opts.quiet) process.stdout.write(`[frame-gate] auto-regen for phase=${phase} (attempt ${n + 1}/${cap}) — targeted codex --only-group=${phase} naming ${findings.length} defect(s) …\n`);
    await runOneUnit({
      unit, opts: { ...opts, skipQc: true, skipSheetQc: true, frameGate: false },
      runDir, scope: { onlyGroup: phase, gateFindings: findings },
      unitWorkDirRel: path.relative(repoRoot, unitWorkDirAbs),
    });
    current = await runFrameGateForUnit({ unit, unitWorkDirAbs, opts });
  }
  return current;
}

// Phase 3.3 hook (single-call mode): the agent renders all 12 frames in ONE
// image (`all12-raw.png`, a 4-row × 3-col grid). Slice it into the 4 group
// raw strips the rest of the pipeline expects — row 1 = idle … row 4 = death.
// Deterministic (driver-side, regardless of the model's exact output size).
// Slice srcPath into destPaths.length equal-height rows (explicit per-row
// crops — the `+adjoin 100%x25%` tiling only writes the first tile).
function sliceImageRows(srcPath, destPaths) {
  const idr = spawnSync("magick", ["identify", "-format", "%w %h", srcPath], { encoding: "utf8" });
  if (idr.status !== 0) return { ok: false, reason: `identify: ${tailOutput(idr.stderr)}` };
  const [w, h] = (idr.stdout ?? "").trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
  if (!(w > 0) || !(h > 0)) return { ok: false, reason: `bad dims: ${idr.stdout}` };
  const rowH = Math.floor(h / destPaths.length);
  for (let i = 0; i < destPaths.length; i += 1) {
    const r = spawnSync("magick", [srcPath, "-crop", `${w}x${rowH}+0+${i * rowH}`, "+repage", destPaths[i]], { encoding: "utf8" });
    if (r.status !== 0) return { ok: false, reason: `row ${i}: ${tailOutput(r.stderr)}` };
  }
  return { ok: true, w, h };
}

async function runSliceForUnit({ unit, unitWorkDirAbs, opts }) {
  const spriteDir = path.join(unitWorkDirAbs, "sprite");
  const g = (i, ph) => path.join(spriteDir, `group-${i}-${ph}-raw.png`);
  const exists = async (p) => { try { await fs.access(p); return true; } catch { return false; } };
  const movement = path.join(spriteDir, "movement-raw.png");
  const action = path.join(spriteDir, "action-raw.png");
  const all12 = path.join(spriteDir, "all12-raw.png");
  // TWO-CALL: movement (idle, locomotion) + action (combat, death), 2 rows each.
  if (await exists(movement) && await exists(action)) {
    const a = sliceImageRows(movement, [g(1, "idle"), g(2, "locomotion")]);
    if (!a.ok) { if (!opts.quiet) process.stderr.write(`[slice] ${unit.slug}/movement: ${a.reason}\n`); return { ran: false, reason: a.reason }; }
    const b = sliceImageRows(action, [g(3, "combat"), g(4, "death")]);
    if (!b.ok) { if (!opts.quiet) process.stderr.write(`[slice] ${unit.slug}/action: ${b.reason}\n`); return { ran: false, reason: b.reason }; }
    if (!opts.quiet) process.stdout.write(`[slice] ${unit.slug}: split movement-raw.png + action-raw.png into 4 group raw strips (two-call)\n`);
    return { ran: true, mode: "two-call" };
  }
  // SINGLE-CALL: all12-raw.png → 4 rows.
  if (await exists(all12)) {
    const r = sliceImageRows(all12, [g(1, "idle"), g(2, "locomotion"), g(3, "combat"), g(4, "death")]);
    if (!r.ok) { if (!opts.quiet) process.stderr.write(`[slice] ${unit.slug}: ${r.reason}\n`); return { ran: false, reason: r.reason }; }
    if (!opts.quiet) process.stdout.write(`[slice] ${unit.slug}: split all12-raw.png (${r.w}x${r.h}) into 4 group raw strips\n`);
    return { ran: true, mode: "single-call" };
  }
  return { ran: false, reason: "no all12-raw.png / movement+action-raw.png" };
}

// Phase 3.4 hook: re-key each RAW group strip with the unit's manifest
// chroma (conservative key + adaptive despill, scripts/lib/chroma-rekey.mjs),
// OVERWRITING the agent's keyed strip. Runs BEFORE declean so the rest of the
// pipeline (declean / gate / assemble) consumes the clean extraction. Fixes
// the chewed-edges / see-through holes the agent's key left on dark fur.
async function runRekeyForUnit({ unit, unitWorkDirAbs, opts }) {
  const spriteDir = path.join(unitWorkDirAbs, "sprite");
  const groupPhases = ["idle", "locomotion", "combat", "death"];
  // Resolve the chroma the SAME way the rest of the pipeline does: sidecar
  // `chosen` → asset._chroma → pack defaults (NOT the raw sidecar.chroma,
  // which doesn't exist — the field is `chosen`).
  let chroma = "green";
  try {
    const { manifest } = await loadDriverManifest();
    const asset = findAssetInManifest(manifest, `unit:${unit.slug}:sprite`);
    const resolved = await resolveChromaForAsset({ asset, manifest, unitWorkDirAbs });
    if (resolved?.chroma) chroma = resolved.chroma;
  } catch { /* default green */ }
  const summary = { chroma, ran: [], skipped: [], failed: [] };
  for (let i = 0; i < groupPhases.length; i += 1) {
    const phase = groupPhases[i];
    const raw = path.join(spriteDir, `group-${i + 1}-${phase}-raw.png`);
    const keyed = path.join(spriteDir, `group-${i + 1}-${phase}.png`);
    try { await fs.access(raw); } catch { summary.skipped.push({ phase, reason: "no-raw" }); continue; }
    const r = rekeyStrip(raw, keyed, { chroma });
    if (!r.ok) {
      summary.failed.push({ phase, reason: r.reason ?? tailOutput(r.stderr) });
      if (!opts.quiet) process.stderr.write(`[rekey] ${unit.slug}/${phase}: ${r.reason ?? tailOutput(r.stderr)}\n`);
      continue;
    }
    summary.ran.push({ phase, keyHex: r.keyHex });
  }
  if (!opts.quiet && summary.ran.length > 0) {
    process.stdout.write(`[rekey] ${unit.slug}: re-keyed ${summary.ran.length} raw strip(s) with ${chroma} (conservative key + adaptive despill)\n`);
  }
  return summary;
}

// Final hook: per-cell SIZE equalization on the assembled sheet. Spawns
// `assets equalize-groups --per-cell --apply` (deterministic, one-shot) so
// every frame reads at the same on-screen size. blend is body-plan aware (a
// flyer weights torso more, since outstretched wings inflate the area term).
async function runEqualizeForUnit({ unit, unitWorkDirAbs, opts }) {
  const spriteDir = path.join(unitWorkDirAbs, "sprite");
  const groupPhases = ["idle", "locomotion", "combat", "death"];
  const groupsSpec = [];
  for (let i = 0; i < groupPhases.length; i += 1) {
    const p = path.join(spriteDir, `group-${i + 1}-${groupPhases[i]}.png`);
    try { await fs.access(p); } catch { return { ran: false, reason: `missing strip ${groupPhases[i]}` }; }
    groupsSpec.push(`${i + 1}=${p}`);
  }
  let bodyPlan = "quadruped";
  try { const { manifest } = await loadDriverManifest(); bodyPlan = resolveBodyPlan(findAssetInManifest(manifest, `unit:${unit.slug}:sprite`)); } catch { /* default */ }
  const blend = bodyPlan === "flyer" ? "0.25" : "0.5";
  const args = ["equalize-groups", `unit:${unit.slug}:sprite`, `--blend=${blend}`, "--per-cell", "--reset", "--apply", `--groups=${groupsSpec.join(",")}`, "--responsive-cell"];
  const r = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "assets.mjs"), ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    if (!opts.quiet) process.stderr.write(`[equalize] ${unit.slug}: failed — ${tailOutput(r.stderr)}\n`);
    return { ran: false, reason: tailOutput(r.stderr) };
  }
  if (!opts.quiet) process.stdout.write(`[equalize] ${unit.slug}: leveled per-frame size (blend=${blend}, body-plan=${bodyPlan})\n`);
  return { ran: true, bodyPlan, blend };
}

// Read the manifest in the same way assets.mjs does (honoring
// ASSETS_MANIFEST_PATH env var if set, falls back to the canonical
// repo path). Used by the sheet-qc loop to (a) resolve the sprite
// file location and (b) snapshot the per-asset overrides per round so
// the operator can diff what changed.
async function loadDriverManifest() {
  const manifestAbs = process.env.ASSETS_MANIFEST_PATH || MANIFEST_PATH;
  const raw = await fs.readFile(manifestAbs, "utf8");
  return { manifestAbs, manifest: JSON.parse(raw) };
}

function findAssetInManifest(manifest, assetId) {
  for (const pack of manifest.packs ?? []) {
    for (const asset of pack.assets ?? []) {
      // Stamp _pack onto the returned shape so resolveSheetFilePath can
      // join it with the pack root. Mirrors flattenAssets in
      // scripts/assets.mjs (kept private to avoid a cross-module import
      // for this single field).
      if (asset.id === assetId) return { ...asset, _pack: pack.packId };
    }
  }
  return null;
}

// Resolve where the assembled sheet PNG lives on disk. Mirrors
// assets.mjs's packRootCandidates: honors ASSETS_PACK_ROOT, falls back
// to resources/packs.
function resolveSheetFilePath(asset) {
  const packRoots = process.env.ASSETS_PACK_ROOT
    ? [process.env.ASSETS_PACK_ROOT]
    : [path.join(repoRoot, "resources/packs"), path.join(repoRoot, "content-schema/examples/packs")];
  for (const root of packRoots) {
    const candidate = path.join(root, asset._pack, asset.path);
    return candidate; // assets.mjs picks the first existing; we accept the same priority
  }
  return null;
}

// Gate for the Phase 4b sheet-QC pass. Sheet-QC normalizes per-frame
// proportions on the FINAL strips, so it runs whenever the sprite was
// produced this session. A per-group QC "regen requested" rejection (the
// default when --qc-auto-regen is off) is NOT a unit failure — the sprite
// still ships and was marked done — so it must not suppress the proportion
// pass. Pre-2026-05-28 a rejected-count clause skipped sheet-QC on nearly
// every unit (eval-animation recommends a regen for almost any imperfect
// pose), shipping sprites with mismatched, never-resized frames.
function shouldRunSheetQc({ skipSheetQc, sessionStatus, spriteNewlyDone }) {
  return !skipSheetQc && sessionStatus === "exited_ok" && Boolean(spriteNewlyDone);
}

// Phase 4b: post-assembly vision-LLM sheet QC. Runs `assets:eval-sheet`
// on the unit's freshly-assembled sprite, applies the returned actions
// (rescale/flip/override) via the appropriate CLI, re-runs assemble
// with --responsive-cell, and iterates up to opts.sheetQcMaxRounds.
//
// Maps SHEET-level cell indices (0-11) to (group-strip, in-group-cell)
// for flip actions; rescale/override actions target the manifest cell
// index directly via `assets:override-cell`.
//
// Returns { ok, rounds, actions, finalActions, summaryPath } so the
// outer loop can log progress. `ok=false` only when a hard error
// happens (missing strips, magick failure, eval-sheet parse failure).
// Empty actions from a clean sheet is `ok=true, rounds=N, actions=[]`.
//
// Debug bundle:
//   <unit-dir>/sprite/debug/sheet-qc/
//     summary.json                    — top-level summary (rounds + outcome)
//     round-1/
//       sheet-before.png              — sheet at start of round
//       overrides-before.json         — manifest overrides at start
//       eval-sheet-result.json        — eval-sheet's parsed output
//       actions.json                  — actions the vision model returned
//       action-results.json           — per-action CLI exit + tails
//       overrides-after.json          — manifest overrides at end
//       assemble-result.json          — re-assemble exit + stdout/stderr tails
//       assemble-stdout.txt           — full assemble stdout (round failures only)
//       assemble-stderr.txt           — full assemble stderr
//       sheet-after.png               — sheet after re-assemble (only on success)
//       round-log.json                — round-level summary (outcome, action count, durations)
async function runSheetQcForUnit({ unit, runDir, opts, unitWorkDirAbs }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  // The codex-driver run-dir holds the prompt and the session log,
  // but the group STRIPS live in the codex session's $UNIT_WORK
  // (= .tmp/<YYYYMMDD_HHMMSS>/<slug>/). The pre-2026-05-26 code mixed these
  // up and looked for strips in the run-dir, which made every flip/
  // re-assemble action fail with "file not found" even when the
  // vision LLM flagged correctly. Use unitWorkDirAbs for strip I/O;
  // keep runDir for the debug bundle (sheet-qc/round-N/, sheet-eval-
  // round-N.json — driver-owned artifacts).
  const unitWorkDir = unitWorkDirAbs ?? path.join(runDir, slugSafe);
  const runScratchDir = path.join(runDir, slugSafe);
  const spriteDir = path.join(unitWorkDir, "sprite");
  const assetId = `unit:${unit.slug}:sprite`;
  const groupOrder = [
    { idx: 1, name: "idle" },
    { idx: 2, name: "locomotion" },
    { idx: 3, name: "combat" },
    { idx: 4, name: "death" },
  ];
  const maxRounds = Math.max(1, opts.sheetQcMaxRounds ?? 2);
  const allActions = [];
  let finalActions = [];

  // Set up the sheet-qc debug directory once per unit. Each round
  // gets its own subdirectory so artifacts don't overwrite. Debug
  // artifacts co-locate with the strips under the unit-work dir so
  // an operator inspecting the unit sees per-group QC + sheet QC in
  // one place. Driver-only artifacts (sheet-eval-round-N.json that
  // the driver consumes) stay in runScratchDir.
  const sheetQcDir = path.join(unitWorkDir, "sprite", "debug", "sheet-qc");
  await fs.mkdir(sheetQcDir, { recursive: true });
  const summary = {
    unit: unit.slug,
    assetId,
    startedAt: new Date().toISOString(),
    rounds: [],
    outcome: null,
    finalActions: [],
    // Aggregated across all rounds: cells where the LLM recommended a
    // regen (pose anatomically wrong, not just size). Operator must
    // re-run the loop with --only-group=<phase> to fix these.
    regenStuckCells: [],
  };
  // Per-cell rescale history across rounds. A cell that's been
  // recommended an enlarge (>1.0) AND a shrink (<1.0) in consecutive
  // rounds is oscillating — target_fill (which scales BOTH axes
  // uniformly) cannot satisfy a pose whose aspect ratio doesn't match
  // its peers. The deterministic assembler already equalizes torso MASS
  // to within ~7% across poses, so an oscillating cell is a QC artifact,
  // NOT a real defect: on oscillation we CLEAR the cell's override
  // (reverting to the assembler-normalized size) and LOCK it against
  // further size rescales this unit — converging immediately instead of
  // burning an expensive auto-regen on a cell that was already correct.
  const cellRescaleHistory = new Map();
  const sizeLockedCells = new Set();
  const writeSummary = async () => {
    summary.finishedAt = new Date().toISOString();
    summary.finalActions = finalActions;
    await fs.writeFile(
      path.join(sheetQcDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
  };

  // Read sheet path + overrides snapshot from the manifest. We do this
  // once per round so a manifest-mutating action (override-cell) shows
  // up in the round's after-snapshot.
  const loadOverridesSnapshot = async () => {
    try {
      const { manifest } = await loadDriverManifest();
      const a = findAssetInManifest(manifest, assetId);
      if (!a) return { _error: `asset ${assetId} not in manifest` };
      const overrides = (a._painted_cells_overrides && typeof a._painted_cells_overrides === "object")
        ? a._painted_cells_overrides
        : {};
      return JSON.parse(JSON.stringify({
        _painted_cells_overrides: overrides,
        _dim: a._dim,
        _cell_dim: a._cell_dim,
      }));
    } catch (e) {
      return { _error: `failed to load manifest: ${e.message}` };
    }
  };
  const resolveSheetPathForCapture = async () => {
    try {
      const { manifest } = await loadDriverManifest();
      const a = findAssetInManifest(manifest, assetId);
      return a ? resolveSheetFilePath(a) : null;
    } catch {
      return null;
    }
  };

  // The painted_cells layout for the minimum_viable_pattern is fixed:
  // 0-2 idle, 3-5 locomotion, 6-8 combat, 9-11 death; in-group index =
  // cell % 3. If you change the template you must update this mapping.
  const groupForSheetCell = (i) => {
    if (i >= 0 && i < 3) return { group: "idle", idx: 1, inGroup: i };
    if (i >= 3 && i < 6) return { group: "locomotion", idx: 2, inGroup: i - 3 };
    if (i >= 6 && i < 9) return { group: "combat", idx: 3, inGroup: i - 6 };
    if (i >= 9 && i < 12) return { group: "death", idx: 4, inGroup: i - 9 };
    return null;
  };

  for (let round = 1; round <= maxRounds; round += 1) {
    const roundDir = path.join(sheetQcDir, `round-${round}`);
    await fs.mkdir(roundDir, { recursive: true });
    const roundStartedAt = Date.now();
    const roundLog = {
      round,
      startedAt: new Date().toISOString(),
      outcome: null,
      actions: [],
      actionResults: [],
      assemble: null,
      durationMs: null,
    };

    // (A) Snapshot sheet-before + manifest overrides before any action
    const sheetPath = await resolveSheetPathForCapture();
    if (sheetPath) {
      try { await fs.copyFile(sheetPath, path.join(roundDir, "sheet-before.png")); } catch {}
    }
    const overridesBefore = await loadOverridesSnapshot();
    await fs.writeFile(
      path.join(roundDir, "overrides-before.json"),
      `${JSON.stringify(overridesBefore, null, 2)}\n`,
      "utf8",
    );

    // (B) Run eval-sheet. Capture stdout/stderr to round-dir.
    // eval-sheet --out goes into runScratchDir (driver-only artifact);
    // its debug bundle co-locates with the strips under unitWorkDir.
    const evalOutPath = path.join(runScratchDir, `sheet-eval-round-${round}.json`);
    const sheetEvalDebugDir = path.join(unitWorkDir, "sprite", "debug", `sheet-eval-round-${round}`);
    // The CLI parses flags in `--key=value` form (space-separated isn't
    // universally supported across all subcommands' parseArgs).
    const evalArgs = [
      "eval-sheet", assetId,
      `--out=${evalOutPath}`,
      `--debug-dir=${sheetEvalDebugDir}`,
    ];
    const customCodexBin = opts.codexBin && opts.codexBin !== "codex";
    if (customCodexBin) evalArgs.push(`--codex-bin=${opts.codexBin}`);
    if (opts.claudeBin && opts.claudeBin !== "claude") evalArgs.push(`--claude-bin=${opts.claudeBin}`);
    if (opts.geminiBin && opts.geminiBin !== "gemini") evalArgs.push(`--gemini-bin=${opts.geminiBin}`);
    if (opts.opencodeBin && opts.opencodeBin !== "opencode") evalArgs.push(`--opencode-bin=${opts.opencodeBin}`);
    if (opts.sandbox) evalArgs.push(`--sandbox=${opts.sandbox}`);
    if (opts.bypassApprovals) evalArgs.push("--bypass-approvals");
    if (opts.timeoutSeconds) evalArgs.push(`--timeout=${Math.min(opts.timeoutSeconds, 240)}`);
    // Evaluator routing: per-site agent overrides win over the global
    // --evaluator-agent. Default (when nothing else set) is "claude"
    // with auto-fallback inside the dispatcher — EXCEPT when the
    // operator explicitly passed a non-default --codex-bin. That
    // override is a strong signal they want codex (custom build, test
    // stub, etc.); honor it by defaulting evaluator-agent=codex unless
    // they ALSO set --evaluator-agent explicitly.
    const effectiveEvaluatorAgent = opts.evaluatorAgent
      ?? (customCodexBin ? "codex" : null);
    if (effectiveEvaluatorAgent) evalArgs.push(`--evaluator-agent=${effectiveEvaluatorAgent}`);
    if (opts.evaluatorModel) evalArgs.push(`--evaluator-model=${opts.evaluatorModel}`);
    if (opts.sheetQcAgent) evalArgs.push(`--sheet-qc-agent=${opts.sheetQcAgent}`);
    if (opts.animFlowAgent) evalArgs.push(`--anim-flow-agent=${opts.animFlowAgent}`);
    // The eval-sheet CLI itself decides whether to use vision or fall
    // back to the deterministic per-cell-bbox heuristic. --fallback=
    // heuristic (default) means: if the vision call fails or returns
    // 0 actions, run the heuristic; if heuristic emits actions, use
    // them. --fallback=none disables the heuristic (legacy behaviour).
    if (opts.sheetQcFallback) evalArgs.push(`--fallback=${opts.sheetQcFallback}`);
    if (opts.checkAnimationFlow) evalArgs.push("--check-animation-flow");
    await fs.mkdir(runScratchDir, { recursive: true });
    await fs.mkdir(path.dirname(evalOutPath), { recursive: true });
    const evalResult = runAssetsCli(evalArgs);
    await fs.writeFile(
      path.join(roundDir, "eval-sheet-cli-result.json"),
      `${JSON.stringify(evalResult, null, 2)}\n`,
      "utf8",
    );
    if (!evalResult.ok && evalResult.status !== 1) {
      // eval-sheet exits 1 on parse failure (informational); anything
      // else is a hard error.
      if (!opts.quiet) {
        process.stderr.write(`[sheet-qc] ${assetId} round ${round}: eval-sheet crashed (exit ${evalResult.status}): ${evalResult.stderrTail || evalResult.stdoutTail}\n`);
      }
      roundLog.outcome = "eval-sheet-crash";
      roundLog.durationMs = Date.now() - roundStartedAt;
      await fs.writeFile(path.join(roundDir, "round-log.json"), `${JSON.stringify(roundLog, null, 2)}\n`, "utf8");
      summary.rounds.push({ round, outcome: roundLog.outcome, actionCount: 0 });
      summary.outcome = roundLog.outcome;
      await writeSummary();
      return { ok: false, rounds: round - 1, actions: allActions, finalActions, summaryPath: path.join(sheetQcDir, "summary.json"), lastEvalStderr: evalResult.stderrTail, lastEvalStdout: evalResult.stdoutTail, lastEvalStatus: evalResult.status };
    }
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(evalOutPath, "utf8"));
      await fs.copyFile(evalOutPath, path.join(roundDir, "eval-sheet-result.json"));
    } catch (e) {
      if (!opts.quiet) {
        process.stderr.write(`[sheet-qc] ${assetId} round ${round}: failed to read eval-sheet output: ${e.message}\n`);
      }
      roundLog.outcome = "eval-sheet-output-unreadable";
      roundLog.durationMs = Date.now() - roundStartedAt;
      await fs.writeFile(path.join(roundDir, "round-log.json"), `${JSON.stringify(roundLog, null, 2)}\n`, "utf8");
      summary.rounds.push({ round, outcome: roundLog.outcome, actionCount: 0 });
      summary.outcome = roundLog.outcome;
      await writeSummary();
      return { ok: false, rounds: round - 1, actions: allActions, finalActions, summaryPath: path.join(sheetQcDir, "summary.json"), lastEvalReadError: e.message };
    }
    finalActions = parsed.actions ?? [];
    roundLog.actions = finalActions;
    roundLog.actionsSource = parsed.actionsSource ?? "vision";
    roundLog.visionOk = parsed.hadResponse !== false;
    roundLog.visionFailureReason = parsed.visionFailureReason ?? null;
    await fs.writeFile(
      path.join(roundDir, "actions.json"),
      `${JSON.stringify({
        actions: finalActions,
        actionsSource: roundLog.actionsSource,
        visionOk: roundLog.visionOk,
        visionFailureReason: roundLog.visionFailureReason,
        ok_cells: parsed.ok_cells ?? [],
        notes: parsed.notes ?? "",
      }, null, 2)}\n`,
      "utf8",
    );

    if (finalActions.length === 0) {
      // 0 actions can mean two very different things:
      //   (a) Vision LOOKED at the sheet and said "all good" → accept.
      //   (b) Vision call FAILED + heuristic found no issues → accept
      //       with a clear log (operator may want to investigate).
      const acceptReason = roundLog.visionOk
        ? "vision: 0 actions"
        : `vision FAILED (${roundLog.visionFailureReason}); heuristic found 0 outliers`;
      if (!opts.quiet) {
        process.stdout.write(`[sheet-qc] ${assetId} round ${round}: accepted — ${acceptReason} (debug: ${path.relative(repoRoot, roundDir)})\n`);
      }
      roundLog.outcome = roundLog.visionOk ? "accepted" : "accepted-vision-failed";
      roundLog.durationMs = Date.now() - roundStartedAt;
      await fs.writeFile(path.join(roundDir, "round-log.json"), `${JSON.stringify(roundLog, null, 2)}\n`, "utf8");
      summary.rounds.push({ round, outcome: roundLog.outcome, actionCount: 0 });
      summary.outcome = roundLog.outcome;
      await writeSummary();
      return { ok: true, rounds: round, actions: allActions, finalActions, summaryPath: path.join(sheetQcDir, "summary.json") };
    }
    if (!opts.quiet) {
      process.stdout.write(`[sheet-qc] ${assetId} round ${round}: ${finalActions.length} action(s) (source: ${roundLog.actionsSource})${roundLog.visionOk ? "" : ` — VISION FAILED: ${roundLog.visionFailureReason}`}\n`);
    }
    allActions.push({ round, actions: finalActions });

    // (B.5) Oscillation detection: if a cell has been rescaled in
    // OPPOSITE directions across rounds (e.g. round 1 emitted 1.4×
    // enlarge, this round emits 0.8× shrink), the pose's aspect ratio
    // doesn't fit target_fill rescaling. Promote that cell's action
    // to a `regen` so the operator re-renders the strip. The original
    // rescale is dropped (applying it just continues the oscillation).
    const promotedActions = [];
    for (const a of finalActions) {
      if (a.type !== "rescale") {
        promotedActions.push(a);
        continue;
      }
      // A cell locked after a prior oscillation keeps the assembler's
      // normalized size — drop any further size rescale for it so the
      // loop can't re-enter the bounce.
      if (sizeLockedCells.has(a.cell)) {
        if (!opts.quiet) {
          process.stdout.write(`[sheet-qc] cell ${a.cell}: size-locked (reverted on oscillation) — dropping rescale ×${a.relative_size}\n`);
        }
        continue;
      }
      const history = cellRescaleHistory.get(a.cell) ?? [];
      const flipped = history.some((prev) => (prev > 1.0 && a.relative_size < 1.0) || (prev < 1.0 && a.relative_size > 1.0));
      history.push(a.relative_size);
      cellRescaleHistory.set(a.cell, history);
      if (flipped) {
        // Oscillation: target_fill can't converge for this pose. Revert to
        // the assembler-normalized size (clear the override) and LOCK the
        // cell — do NOT auto-regen. The assembler equalizes torso mass to
        // ~7% across poses, so the cell is already correct; promoting to
        // regen here just burned codex credits on a non-defect.
        sizeLockedCells.add(a.cell);
        promotedActions.push({
          type: "revert-size",
          cell: a.cell,
          reason: `oscillation detected — rescale history ${history.map((v) => v.toFixed(2)).join(" → ")} flipped sign. Reverting to assembler-normalized size and locking; the deterministic torso-mass normalize owns this cell's scale.`,
        });
      } else {
        promotedActions.push(a);
      }
    }
    finalActions = promotedActions;
    roundLog.actions = finalActions;

    // (C) Apply each action via the appropriate CLI; capture spawn results.
    // `regen` actions are accumulated separately — they can't be applied
    // in-process (auto-regen requires a fresh codex session). After the
    // loop we surface them as STUCK log lines for the operator.
    const regenStuckCells = [];
    for (const action of finalActions) {
      let res;
      if (action.type === "regen") {
        const mapped = groupForSheetCell(action.cell);
        regenStuckCells.push({
          cell: action.cell,
          group: mapped?.group ?? null,
          inGroup: mapped?.inGroup ?? null,
          reason: action.reason ?? "(no reason)",
        });
        res = {
          ok: true,
          status: 0,
          stdoutTail: `STUCK: regen recommended for cell ${action.cell} (${mapped?.group ?? "?"}/${mapped?.inGroup ?? "?"}); operator must re-run assets:codex-loop --unit <slug> with --only-group=${mapped?.group ?? ""}`,
          stderrTail: "",
          durationMs: 0,
          args: [],
          deferred: true,
        };
      } else if (action.type === "revert-size") {
        // Oscillation resolution: clear this cell's size override so it
        // renders at the assembler-normalized scale. Idempotent — clearing
        // an absent override is a no-op, not a failure.
        res = runAssetsCli(["override-cell", assetId, `--cell=${action.cell}`, "--clear"]);
        if (!opts.quiet) {
          process.stdout.write(`[sheet-qc] cell ${action.cell}: reverted to assembler-normalized size (override cleared, size-locked) — no regen\n`);
        }
      } else if (action.type === "rescale") {
        res = runAssetsCli([
          "override-cell", assetId,
          `--cell=${action.cell}`,
          `--multiply-target-fill=${action.relative_size}`,
        ]);
      } else if (action.type === "override") {
        const flags = [];
        if (typeof action.target_fill === "number") flags.push(`--target-fill=${action.target_fill}`);
        if (typeof action.padding_px === "number") flags.push(`--padding-px=${action.padding_px}`);
        if (action.direction) flags.push(`--direction=${action.direction}`);
        if (typeof action.airborne === "boolean") flags.push(`--airborne=${action.airborne}`);
        if (flags.length === 0) {
          res = { ok: false, status: -1, stdoutTail: "", stderrTail: "no override flags resolved from action", durationMs: 0, args: [] };
        } else {
          res = runAssetsCli(["override-cell", assetId, `--cell=${action.cell}`, ...flags]);
        }
      } else if (action.type === "flip") {
        const mapped = groupForSheetCell(action.cell);
        if (!mapped) {
          res = { ok: false, status: -1, stdoutTail: "", stderrTail: `flip cell=${action.cell} out of range`, durationMs: 0, args: [] };
        } else {
          const stripPath = path.join(spriteDir, `group-${mapped.idx}-${mapped.group}.png`);
          let stripMissing = false;
          try { await fs.access(stripPath); } catch { stripMissing = true; }
          if (stripMissing) {
            res = { ok: false, status: -1, stdoutTail: "", stderrTail: `strip ${stripPath} missing`, durationMs: 0, args: [] };
          } else {
            const tmpFlip = path.join(spriteDir, `group-${mapped.idx}-${mapped.group}.flip-sheet-c${mapped.inGroup}.png`);
            res = runAssetsCli([
              "flip-cell", stripPath,
              `--cell=${mapped.inGroup}`,
              `--cells=3`,
              `--out=${tmpFlip}`,
            ]);
            if (res.ok) {
              try { await fs.rename(tmpFlip, stripPath); }
              catch (e) { res = { ...res, ok: false, stderrTail: `${res.stderrTail}\nrename failed: ${e.message}` }; }
            }
          }
        }
      } else {
        res = { ok: false, status: -1, stdoutTail: "", stderrTail: `unknown action type: ${action.type}`, durationMs: 0, args: [] };
      }
      roundLog.actionResults.push({ action, result: res });
      if (!res.ok && !opts.quiet) {
        process.stderr.write(`[sheet-qc] action ${action.type} cell=${action.cell} FAILED (exit ${res.status}): ${res.stderrTail || res.stdoutTail}\n`);
      }
    }
    // Surface deferred `regen` actions as STUCK lines so the operator
    // sees them in the run log even without inspecting the JSON bundle.
    if (regenStuckCells.length > 0 && !opts.quiet) {
      for (const c of regenStuckCells) {
        process.stdout.write(
          `[sheet-qc] STUCK: ${assetId} cell ${c.cell} (${c.group ?? "?"}, in-group ${c.inGroup ?? "?"}) — ${c.reason}. ` +
          `${opts.autoRegen ? "Auto-regen will spawn codex --only-group" : "Rerun with: npm run assets:codex-loop -- --unit <slug> --only-group=" + (c.group ?? "<group>")}\n`,
        );
      }
    }
    roundLog.regenStuckCells = regenStuckCells;
    if (regenStuckCells.length > 0) {
      summary.regenStuckCells.push(...regenStuckCells.map((c) => ({ round, ...c })));
    }

    // Auto-regen: if `regen` actions were emitted this round AND auto-
    // regen is on AND we haven't capped this phase, spawn a fresh codex
    // session per affected phase scoped to --only-group=<phase>. Codex
    // re-renders the strip; the next QC round picks up the new strip.
    const phasesNeedingRegen = new Set(regenStuckCells.map((c) => c.group).filter(Boolean));
    const autoRegenResults = [];
    if (opts.autoRegen && phasesNeedingRegen.size > 0) {
      summary.autoRegenAttempts = summary.autoRegenAttempts ?? {};
      for (const phase of phasesNeedingRegen) {
        const attempts = summary.autoRegenAttempts[phase] ?? 0;
        if (attempts >= (opts.autoRegenMaxPerPhase ?? 2)) {
          if (!opts.quiet) {
            process.stderr.write(`[sheet-qc] auto-regen SKIPPED for phase=${phase}: already attempted ${attempts}× (cap ${opts.autoRegenMaxPerPhase ?? 2}). Operator must intervene.\n`);
          }
          autoRegenResults.push({ phase, skipped: true, reason: "max attempts reached", attempts });
          continue;
        }
        summary.autoRegenAttempts[phase] = attempts + 1;
        if (!opts.quiet) {
          process.stdout.write(`[sheet-qc] auto-regen for phase=${phase} (attempt ${attempts + 1}/${opts.autoRegenMaxPerPhase ?? 2}) — spawning codex --only-group=${phase} …\n`);
        }
        const regenResult = await runOneUnit({
          unit, opts: { ...opts, skipQc: true, skipSheetQc: true },
          runDir, scope: { onlyGroup: phase },
          unitWorkDirRel: path.relative(repoRoot, unitWorkDir),
        });
        autoRegenResults.push({
          phase, attempts: attempts + 1,
          sessionStatus: regenResult.status,
          durationMs: regenResult.durationMs,
        });
        if (!opts.quiet) {
          process.stdout.write(`[sheet-qc] auto-regen for phase=${phase} finished (${regenResult.status}, ${Math.round(regenResult.durationMs / 1000)}s)\n`);
        }
      }
    }
    roundLog.autoRegenResults = autoRegenResults;

    await fs.writeFile(
      path.join(roundDir, "action-results.json"),
      `${JSON.stringify(roundLog.actionResults, null, 2)}\n`,
      "utf8",
    );

    // (D) Snapshot manifest overrides AFTER actions
    const overridesAfter = await loadOverridesSnapshot();
    await fs.writeFile(
      path.join(roundDir, "overrides-after.json"),
      `${JSON.stringify(overridesAfter, null, 2)}\n`,
      "utf8",
    );

    // (E) Re-assemble. Capture stdout/stderr.
    const groupsArg = groupOrder
      .map((g) => `${g.idx}=${path.join(spriteDir, `group-${g.idx}-${g.name}.png`)}`)
      .join(",");
    const reassembleArgs = ["assemble", assetId, `--groups=${groupsArg}`];
    if (opts.responsiveCell) reassembleArgs.push("--responsive-cell");
    const reassembleResult = runAssetsCli(reassembleArgs);
    roundLog.assemble = {
      ok: reassembleResult.ok,
      status: reassembleResult.status,
      durationMs: reassembleResult.durationMs,
      stdoutTail: reassembleResult.stdoutTail,
      stderrTail: reassembleResult.stderrTail,
    };
    await fs.writeFile(
      path.join(roundDir, "assemble-result.json"),
      `${JSON.stringify(roundLog.assemble, null, 2)}\n`,
      "utf8",
    );
    if (!reassembleResult.ok) {
      // On assemble failure, persist the FULL outputs (not just tails)
      // since the assembly is the harder thing to reproduce from logs.
      await fs.writeFile(path.join(roundDir, "assemble-stdout.txt"), reassembleResult.stdoutTail ?? "", "utf8");
      await fs.writeFile(path.join(roundDir, "assemble-stderr.txt"), reassembleResult.stderrTail ?? "", "utf8");
      if (!opts.quiet) {
        process.stderr.write(`[sheet-qc] re-assemble after round ${round} FAILED (exit ${reassembleResult.status}); see ${path.relative(repoRoot, roundDir)}/assemble-stderr.txt\n`);
      }
      roundLog.outcome = "assemble-failed";
      roundLog.durationMs = Date.now() - roundStartedAt;
      await fs.writeFile(path.join(roundDir, "round-log.json"), `${JSON.stringify(roundLog, null, 2)}\n`, "utf8");
      summary.rounds.push({ round, outcome: roundLog.outcome, actionCount: finalActions.length });
      summary.outcome = roundLog.outcome;
      await writeSummary();
      return { ok: false, rounds: round, actions: allActions, finalActions, summaryPath: path.join(sheetQcDir, "summary.json") };
    }

    // (F) Snapshot sheet-after (only after a successful re-assemble).
    const sheetPathAfter = await resolveSheetPathForCapture();
    if (sheetPathAfter) {
      try { await fs.copyFile(sheetPathAfter, path.join(roundDir, "sheet-after.png")); } catch {}
    }

    roundLog.outcome = "applied";
    roundLog.durationMs = Date.now() - roundStartedAt;
    await fs.writeFile(path.join(roundDir, "round-log.json"), `${JSON.stringify(roundLog, null, 2)}\n`, "utf8");
    summary.rounds.push({ round, outcome: "applied", actionCount: finalActions.length });
  }

  // Hit maxRounds without a clean accept — return the last set of
  // actions so the operator sees what's still flagging.
  summary.outcome = "max-rounds-exhausted";
  await writeSummary();
  return { ok: true, rounds: maxRounds, actions: allActions, finalActions, summaryPath: path.join(sheetQcDir, "summary.json") };
}

// Write a consolidated per-unit QC summary that ties together the
// per-group QC (eval-animation + flip/override decisions) and the
// post-assembly sheet QC (vision-LLM rescale/flip/override + responsive-
// cell re-assembly). The goal is ONE inspect-friendly file the operator
// reads first when investigating a unit's outcome — links to deeper
// per-group / per-round bundles, doesn't duplicate them.
//
// Location: <unitDir>/sprite/debug/qc-summary.json
async function writeConsolidatedQcSummary({ unit, runDir, qcResult, sheetQcResult, sessionStatus, unitWorkDirAbs, decleanSummary }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  // Co-locate with the per-group + sheet-QC bundles under the unit-
  // work dir. Falls back to the codex-driver run-dir if no work dir
  // was passed (legacy callers).
  const unitDir = unitWorkDirAbs ?? path.join(runDir, slugSafe);
  const debugDir = path.join(unitDir, "sprite", "debug");
  await fs.mkdir(debugDir, { recursive: true });
  const summary = {
    unit: unit.slug,
    pack: unit.pack,
    generatedAt: new Date().toISOString(),
    sessionStatus,
    perGroupQc: qcResult ? {
      acceptedGroups: Object.keys(qcResult.accepted ?? {}),
      acceptedStripPaths: qcResult.accepted ?? {},
      rejected: qcResult.rejected ?? [],
      reassembled: Boolean(qcResult.reassembled),
      debugBundleHint: ".tmp/.../sprite/debug/qc-loop-<group>-<ts>/",
    } : null,
    sheetQc: sheetQcResult ? {
      ok: sheetQcResult.ok,
      rounds: sheetQcResult.rounds,
      actionsByRound: sheetQcResult.actions ?? [],
      finalActions: sheetQcResult.finalActions ?? [],
      summaryPath: sheetQcResult.summaryPath
        ? path.relative(repoRoot, sheetQcResult.summaryPath)
        : null,
      debugBundleHint: ".tmp/.../sprite/debug/sheet-qc/round-<N>/",
    } : null,
    decleanFrames: decleanSummary ? {
      cleanedGroups: decleanSummary.ran.map((r) => r.phase),
      skipped: decleanSummary.skipped,
      failed: decleanSummary.failed,
    } : null,
  };
  await fs.writeFile(
    path.join(debugDir, "qc-summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );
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
      process.stdout.write(buildPerUnitPrompt(units[0], {}, { singleCallGen: opts.singleCallGen, twoCallGen: opts.twoCallGen }));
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
    // Pre-compute the codex-side $UNIT_WORK so the prompt embeds the
    // SAME string the QC hooks will look at after the session. This
    // closes the path-mismatch hole where the driver looked for
    // group strips in its own scratch dir while codex wrote them to
    // `.tmp/<date>/<slug>/sprite/`.
    const unitWorkDirRel = computeUnitWorkDir(unit.slug);
    const unitWorkDirAbs = path.join(repoRoot, unitWorkDirRel);

    // Auto-chroma swap loop (2026-05-28). On each iteration:
    //   1. Run codex session (with current chromaOverride if set).
    //   2. If autoChroma is on AND the reference was (re)generated,
    //      empirically check whether the chroma collides with body
    //      pixels.
    //   3. If unsafe + safer alternative exists + swap budget OK,
    //      reset the unit's ledger entries and loop with the new
    //      chroma. Otherwise break.
    // The QC / sheet-QC pipelines below operate on the FINAL session
    // result (after any swaps converged).
    let session = null;
    let before = null;
    let after = null;
    let chromaOverride = null;
    const initialSidecar = await readChromaSidecar(unitWorkDirAbs);
    if (initialSidecar?.chosen) chromaOverride = initialSidecar.chosen;
    const chromaSwapLog = [];
    // Hard cap on TOTAL session attempts per unit to defend against an
    // infinite swap loop (e.g. if every profile is unsafe somehow).
    const maxAttempts = (opts.autoChroma ? opts.autoChromaMaxSwaps : 0) + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      before = await loadLedgerSafe();
      session = await runOneUnit({
        unit, opts, runDir,
        scope: opts.onlyGroup ? { onlyGroup: opts.onlyGroup } : {},
        unitWorkDirRel,
        chromaOverride,
      });
      after = await loadLedgerSafe();
      if (!opts.autoChroma || session.status !== "exited_ok") break;
      const refId = `unit:${unit.slug}:reference`;
      const refNewlyDone = !before[refId] && after[refId];
      if (!refNewlyDone) break;
      const swap = await runChromaAutoSwap({ unit, unitWorkDirAbs, manifest, opts });
      chromaSwapLog.push(swap);
      if (!swap.swapped) break;
      chromaOverride = swap.newChroma;
    }
    // Phase 4 QC hook: only run if (a) opt-in (opts.skipQc=false), (b)
    // Codex session exited successfully, AND (c) the unit's sprite was
    // newly produced this session (i.e. there are group strips to check).
    let qcResult = null;
    let sheetQcResult = null;
    let decleanSummary = null;
    const spriteId = `unit:${unit.slug}:sprite`;
    const spriteNewlyDone = !before[spriteId] && after[spriteId];
    // Phase 3.3: SINGLE-CALL mode — slice the one 12-frame image into the 4
    // group raw strips before anything else consumes them.
    let sliceSummary = null;
    if ((opts.singleCallGen || opts.twoCallGen) && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        sliceSummary = await runSliceForUnit({ unit, unitWorkDirAbs, opts });
      } catch (e) {
        if (!opts.quiet) process.stderr.write(`[slice] ${unit.slug}: hook crashed: ${e.message}\n`);
      }
    }
    // Phase 3.4: RE-KEY raws (conservative key + adaptive despill) BEFORE
    // declean — replaces the agent's edge-eating key so the whole rest of
    // the pipeline consumes the clean extraction.
    let rekeySummary = null;
    if (opts.rekeyFromRaw && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        rekeySummary = await runRekeyForUnit({ unit, unitWorkDirAbs, opts });
      } catch (e) {
        if (!opts.quiet) process.stderr.write(`[rekey] ${unit.slug}: hook crashed: ${e.message}\n`);
      }
    }
    // Phase 3.5: declean frame guides. Runs BEFORE per-group QC so the
    // validator sees the cleaned strips (no spurious boundary-touch
    // failures from soft-matte halo or AI-painted gray rectangles at
    // the seed-template frame positions).
    if (opts.autoDecleanFrames && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        decleanSummary = await runDecleanForUnit({ unit, unitWorkDirAbs, opts });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[declean] ${unit.slug}: hook crashed: ${e.message}\n`);
        }
      }
    }
    // Phase 3.6: DETERMINISTIC FRAME GATE. Runs after declean, BEFORE
    // per-group QC + assembly — computes per-cell "main points" and flags
    // MISSING / DUPLICATE / SCALE_OUTLIER / phase-motion with ZERO tokens,
    // so structural defects are caught (and optionally regenerated, named)
    // before any vision/assembly spend. Advisory unless --gate-auto-regen.
    let gateResult = null;
    if (opts.frameGate && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        gateResult = await runFrameGateForUnit({ unit, unitWorkDirAbs, opts });
        if (gateResult.blockingPhases.length > 0) {
          gateResult = await resolveFrameGateBlocks({ unit, runDir, opts, unitWorkDirAbs, gateResult });
        }
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[frame-gate] ${unit.slug}: hook crashed: ${e.message}\n`);
        }
      }
    }
    if (!opts.skipQc && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        qcResult = await runQcForUnit({ unit, runDir, opts, unitWorkDirAbs });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[qc] ${unit.slug}: QC hook crashed: ${e.message}\n`);
        }
      }
    }
    // Phase 4b: vision-LLM sheet QC. Runs AFTER per-group QC so the
    // cheap heuristic checks catch obvious failures first. Runs whenever
    // the sprite was produced this session — independent of the per-
    // group QC verdict (see shouldRunSheetQc).
    if (shouldRunSheetQc({ skipSheetQc: opts.skipSheetQc, sessionStatus: session.status, spriteNewlyDone })) {
      try {
        sheetQcResult = await runSheetQcForUnit({ unit, runDir, opts, unitWorkDirAbs });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[sheet-qc] ${unit.slug}: sheet QC hook crashed: ${e.message}\n`);
        }
      }
    }
    // Phase 4c: per-cell SIZE equalize on the FINAL assembled sheet so every
    // frame reads at the same on-screen size (deterministic, one-shot).
    let equalizeResult = null;
    if (opts.equalizeGroups && session.status === "exited_ok" && spriteNewlyDone) {
      try {
        equalizeResult = await runEqualizeForUnit({ unit, unitWorkDirAbs, opts });
      } catch (e) {
        if (!opts.quiet) process.stderr.write(`[equalize] ${unit.slug}: hook crashed: ${e.message}\n`);
      }
    }
    // Consolidated per-unit qc-summary.json: aggregates per-group QC +
    // sheet QC into ONE inspect-friendly file under the unit's debug
    // dir so an operator can see the full pipeline outcome in one
    // place without hunting through scattered round dirs.
    if (qcResult || sheetQcResult || decleanSummary) {
      try {
        await writeConsolidatedQcSummary({ unit, runDir, qcResult, sheetQcResult, sessionStatus: session.status, unitWorkDirAbs, decleanSummary });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[qc-summary] ${unit.slug}: failed to write consolidated summary: ${e.message}\n`);
        }
      }
    }
    const outcome = summarizeUnitOutcome(unit, before, after, session);
    outcome.qc = qcResult;
    outcome.sheetQc = sheetQcResult;
    outcome.frameGate = gateResult;
    outcome.slice = sliceSummary;
    outcome.rekey = rekeySummary;
    outcome.equalize = equalizeResult;
    if (chromaSwapLog.length > 0) {
      outcome.chromaSwaps = chromaSwapLog;
    }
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
  runQcForUnit,
  shouldRunSheetQc,
  runSheetQcForUnit,
  runFrameGateForUnit,
  resolveBodyPlan,
  writeConsolidatedQcSummary,
  buildCodexDecide,
  buildDecisionPrompt,
};
