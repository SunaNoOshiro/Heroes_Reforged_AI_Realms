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
    // 5 rounds (bumped 3 → 5 on 2026-05-26 with auto-regen): round 1-2
    // catch the obvious geometric outliers, round 3-4 catch any cells
    // that flip the median + handle auto-regen results, round 5 is the
    // convergence safety net.
    sheetQcMaxRounds: 5,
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
// Computes `.tmp/<YYYYMMDD>/<slug>/` using LOCAL time so the path
// matches what `date +%Y%m%d` would produce in the codex shell. The
// driver pre-computes this once per unit and passes it BOTH into the
// codex prompt (so the shell doesn't recompute and risk crossing
// midnight) AND into the QC hooks (so they know where the group strips
// landed without having to scrape the agent's last-message). Returns
// a REPO-RELATIVE path so the prompt embeds something portable.
export function computeUnitWorkDir(slug, when = new Date()) {
  const yyyy = when.getFullYear();
  const mm = String(when.getMonth() + 1).padStart(2, "0");
  const dd = String(when.getDate()).padStart(2, "0");
  return path.posix.join(".tmp", `${yyyy}${mm}${dd}`, slug);
}

// `assets:regen-group <id> --group=<name> --apply` invokes the driver
// with --only-group=<name> so the codex session re-renders just that
// 3-pose strip instead of the whole sprite.
function buildPerUnitPrompt(unit, scope = {}, opts = {}) {
  const unitWorkDirRel = opts.unitWorkDirRel ?? computeUnitWorkDir(unit.slug);
  const idLines = unit.pending
    .map((p) => `  - unit:${unit.slug}:${p.role}   (role: ${p.role})`)
    .join("\n");

  const slugDash = unit.slug.replaceAll("_", "-");
  const GROUP_INDEX = { idle: 1, locomotion: 2, combat: 3, death: 4 };
  const scopeBlock = scope.onlyGroup
    ? [
      "<scope>",
      `REGEN-ONLY MODE: this session must regenerate ONLY group ${GROUP_INDEX[scope.onlyGroup]} ("${scope.onlyGroup}") of the sprite for unit \`${unit.slug}\`.`,
      "",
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
    "        --type=<...> --chroma=<from prompt.txt> --cells=3",
    `        --out-dir=$UNIT_WORK/sprite\` (1086×724 template, 3 cells).`,
    "     - FOUR single-shot `image_gen` calls — one per phase, 3 poses each:",
    "         group 1: idle      (cells 0–2 — idleA / idleB / neutral anchor)",
    "         group 2: locomotion(cells 3–5 — strideA / passing / strideB)",
    "         group 3: combat    (cells 6–8 — windup / contact / recover)",
    "         group 4: death     (cells 9–11 — hit recoil / falling / lying)",
    "       Each call loads `seeded-template.png` + `reference-alpha.png` as",
    "       references. Output: `$UNIT_WORK/sprite/group-N-<phase>-raw.png`.",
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
    "         POSE-SIZE CONSISTENCY (intra-group). All 3 poses in this",
    "         group should sit close to the inner pose-target frame in",
    "         vertical extent. The post-chroma-key check",
    "         `assets:validate-group-bbox` measures the spread and may",
    "         emit an `[ADVISORY]` line if cells deviate by more than",
    "         ±15 % from the group median — **this does NOT require",
    "         regeneration**. The post-assembly sheet-QC (external to",
    "         this session) rescales outlier cells via `target_fill`",
    "         overrides and re-assembles with `--responsive-cell`. So",
    "         AIM for consistent vertical extent, but don't chase",
    "         perfection: the next layer can absorb a ±30 % spread.",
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
    "         differentiation.",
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
    "       EMPTY or BOUNDARY-touch failures; regenerate ONLY the named",
    "       groups (one image_gen call each) and re-run validation.",
    "       Repeat until exit 0. **Cap: 2 regen attempts per group total**",
    "       — if a group still fails on attempt 3, leave it and proceed",
    "       to assemble; the operator will inspect manually.",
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

async function runOneUnit({ unit, opts, runDir, scope = {}, unitWorkDirRel }) {
  const slugSafe = unit.slug.replace(/[^a-zA-Z0-9_-]/g, "_");
  const unitDir = path.join(runDir, slugSafe);
  await fs.mkdir(unitDir, { recursive: true });

  const promptText = buildPerUnitPrompt(unit, scope, { unitWorkDirRel });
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
  // $UNIT_WORK (= .tmp/<YYYYMMDD>/<slug>/) — pre-computed by the
  // driver, NOT the codex-driver scratch run-dir (which only holds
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
  // (= .tmp/<YYYYMMDD>/<slug>/). The pre-2026-05-26 code mixed these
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
  // its peers. The driver promotes such cells to a synthetic `regen`
  // action so the operator re-renders the offending strip instead of
  // letting the loop bounce forever.
  const cellRescaleHistory = new Map();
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
    if (opts.codexBin && opts.codexBin !== "codex") evalArgs.push(`--codex-bin=${opts.codexBin}`);
    if (opts.sandbox) evalArgs.push(`--sandbox=${opts.sandbox}`);
    if (opts.bypassApprovals) evalArgs.push("--bypass-approvals");
    if (opts.timeoutSeconds) evalArgs.push(`--timeout=${Math.min(opts.timeoutSeconds, 240)}`);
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
      const history = cellRescaleHistory.get(a.cell) ?? [];
      const flipped = history.some((prev) => (prev > 1.0 && a.relative_size < 1.0) || (prev < 1.0 && a.relative_size > 1.0));
      history.push(a.relative_size);
      cellRescaleHistory.set(a.cell, history);
      if (flipped) {
        promotedActions.push({
          type: "regen",
          cell: a.cell,
          reason: `oscillation detected — rescale history ${history.map((v) => v.toFixed(2)).join(" → ")} flipped sign. Pose's aspect ratio doesn't match peers; target_fill rescale cannot converge. Operator must regen this cell.`,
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
async function writeConsolidatedQcSummary({ unit, runDir, qcResult, sheetQcResult, sessionStatus, unitWorkDirAbs }) {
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
    // Pre-compute the codex-side $UNIT_WORK so the prompt embeds the
    // SAME string the QC hooks will look at after the session. This
    // closes the path-mismatch hole where the driver looked for
    // group strips in its own scratch dir while codex wrote them to
    // `.tmp/<date>/<slug>/sprite/`.
    const unitWorkDirRel = computeUnitWorkDir(unit.slug);
    const unitWorkDirAbs = path.join(repoRoot, unitWorkDirRel);
    const session = await runOneUnit({
      unit, opts, runDir,
      scope: opts.onlyGroup ? { onlyGroup: opts.onlyGroup } : {},
      unitWorkDirRel,
    });
    const after = await loadLedgerSafe();
    // Phase 4 QC hook: only run if (a) opt-in (opts.skipQc=false), (b)
    // Codex session exited successfully, AND (c) the unit's sprite was
    // newly produced this session (i.e. there are group strips to check).
    let qcResult = null;
    let sheetQcResult = null;
    const spriteId = `unit:${unit.slug}:sprite`;
    const spriteNewlyDone = !before[spriteId] && after[spriteId];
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
    // cheap heuristic checks catch obvious failures first. Only runs
    // when (a) opt-in (not --skip-sheet-qc), (b) the per-group QC
    // didn't outright reject the unit, (c) the sprite was produced.
    if (!opts.skipSheetQc && session.status === "exited_ok" && spriteNewlyDone
        && (!qcResult || qcResult.rejected?.length === 0 || !qcResult.rejected)) {
      try {
        sheetQcResult = await runSheetQcForUnit({ unit, runDir, opts, unitWorkDirAbs });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[sheet-qc] ${unit.slug}: sheet QC hook crashed: ${e.message}\n`);
        }
      }
    }
    // Consolidated per-unit qc-summary.json: aggregates per-group QC +
    // sheet QC into ONE inspect-friendly file under the unit's debug
    // dir so an operator can see the full pipeline outcome in one
    // place without hunting through scattered round dirs.
    if (qcResult || sheetQcResult) {
      try {
        await writeConsolidatedQcSummary({ unit, runDir, qcResult, sheetQcResult, sessionStatus: session.status, unitWorkDirAbs });
      } catch (e) {
        if (!opts.quiet) {
          process.stderr.write(`[qc-summary] ${unit.slug}: failed to write consolidated summary: ${e.message}\n`);
        }
      }
    }
    const outcome = summarizeUnitOutcome(unit, before, after, session);
    outcome.qc = qcResult;
    outcome.sheetQc = sheetQcResult;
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
  runSheetQcForUnit,
  writeConsolidatedQcSummary,
  buildCodexDecide,
  buildDecisionPrompt,
};
