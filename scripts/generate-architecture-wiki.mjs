#!/usr/bin/env node
/**
 * Build the offline architecture wiki.
 *
 * Sources:
 *   1. docs/architecture/*.md
 *   2. docs/architecture/diagrams/*.md (general architecture diagrams)
 *   3. docs/architecture/wiki/screens/index.json
 *   4. docs/architecture/wiki/screens/<nn-screen>/mockup.html
 *   5. docs/architecture/wiki/screens/<nn-screen>/spec.md
 *   6. docs/architecture/wiki/screens/<nn-screen>/interactions.md
 *   7. docs/architecture/wiki/screens/<nn-screen>/data-contracts.md
 *   8. docs/architecture/wiki/screens/<nn-screen>/architecture.md
 *
 * The screen package is the UI implementation contract:
 *   Mockup = how it looks
 *   Spec = what components and state bindings exist
 *   Interactions = what every control does
 *   Data Contracts = which schemas, configs, localization, and assets apply
 *   Architecture Diagrams = how data, commands, and navigation flow
 */

import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, relative } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");
const ARCH_DIR = join(REPO_ROOT, "docs", "architecture");
const DIAGRAMS_DIR = join(ARCH_DIR, "diagrams");
const SCREEN_PACKAGES_DIR = join(ARCH_DIR, "wiki", "screens");
const TASKS_DIR = join(REPO_ROOT, "tasks");
const PACKS_DIR = join(REPO_ROOT, "resources", "packs");
const DELIVERABLES = join(REPO_ROOT, "docs", "planning", "mvp-asset-deliverables.json");
const OUTPUT = join(ARCH_DIR, "architecture-wiki.html");

function prettifyModule(name) {
  return name.replace(/^\d+[a-z]?-/, "").split("-")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

function prettifyPhase(name) {
  if (name === "mvp") return "MVP";
  if (name === "phase-2") return "Phase 2";
  return name.split("-").map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(" ");
}

const EXCLUDED_DOCS = new Set([
  "architecture-wiki.html",
  "MERMAID-ARCHITECTURE-DIAGRAMS.md",
  "ASSET-SYSTEM-QUICK-REFERENCE.md",
  "ARCHITECTURE-UML-DIAGRAMS.md",
]);

const DOC_ORDER = [
  "README.md",
  "overview.md",
  "master-plan.md",
  "state-flow.md",
  "command-schema.md",
  "determinism.md",
  "content-platform.md",
  "pack-contract.md",
  "schema-matrix.md",
  "effect-registry.md",
  "renderer-technology-choice.md",
  "ai-integration.md",
  "ai-generation-pipeline.md",
  "spells-and-mage-guild.md",
  "glossary.md",
];

function repoRelative(absPath) {
  return relative(REPO_ROOT, absPath).replaceAll("\\", "/");
}

function architectureRelative(repoPath) {
  return repoPath.startsWith("docs/architecture/")
    ? repoPath.slice("docs/architecture/".length)
    : repoPath;
}

// The wiki HTML lives at docs/architecture/architecture-wiki.html, so
// every relative URL inside a bundled markdown file is rewritten to
// be relative to docs/architecture/. The runtime client-side router
// in inlineMd then pattern-matches the rewritten URL to route to a
// doc, diagram, screen tab, or external file (e.g. tasks/).
function rewriteRelativeLinks(markdown, sourceRepoPath) {
  if (!markdown) return markdown;
  const sourceDirRepo = sourceRepoPath.includes("/")
    ? sourceRepoPath.slice(0, sourceRepoPath.lastIndexOf("/"))
    : "";
  return markdown.replace(/\]\(([^)]+)\)/g, (match, url) => {
    if (
      url.startsWith("http://")
      || url.startsWith("https://")
      || url.startsWith("mailto:")
      || url.startsWith("#")
    ) {
      return match;
    }
    if (url.startsWith("/")) return match;
    const [pathPart, hashPart] = url.split("#");
    const resolved = relative(
      "docs/architecture",
      resolve("/" + sourceDirRepo, pathPart).slice(1)
    ).replaceAll("\\", "/");
    return `](${resolved}${hashPart ? "#" + hashPart : ""})`;
  });
}

function heading(markdown, pattern, fallback) {
  return markdown.match(pattern)?.[1]?.trim() || fallback;
}

function lineValue(markdown, label, fallback = "") {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return markdown.match(new RegExp("^" + escaped + ":\\s*(.+)$", "m"))?.[1]?.trim() || fallback;
}

function numericPrefix(name) {
  return Number.parseInt(name.match(/^(\d+)/)?.[1] || "9999", 10);
}

async function readArchitectureDocs() {
  const entries = await readdir(ARCH_DIR);
  const docs = {};

  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    if (EXCLUDED_DOCS.has(name)) continue;

    const path = join(ARCH_DIR, name);
    const s = await stat(path);
    if (!s.isFile()) continue;

    docs[name] = rewriteRelativeLinks(await readFile(path, "utf8"), repoRelative(path));
  }

  return docs;
}

async function readDiagrams() {
  const indexPath = join(DIAGRAMS_DIR, "index.json");
  if (!existsSync(indexPath)) return { index: null, diagrams: {} };

  const index = JSON.parse(await readFile(indexPath, "utf8"));
  const diagrams = {};

  for (const cat of index.categories) {
    for (const id of cat.diagrams) {
      const path = join(DIAGRAMS_DIR, id + ".md");
      if (existsSync(path)) {
        diagrams[id] = rewriteRelativeLinks(await readFile(path, "utf8"), repoRelative(path));
      }
    }
  }

  return { index, diagrams };
}

async function readScreenPackages() {
  if (!existsSync(SCREEN_PACKAGES_DIR)) return [];

  const dirs = (await readdir(SCREEN_PACKAGES_DIR, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => numericPrefix(a) - numericPrefix(b) || a.localeCompare(b));

  const screens = [];

  for (const dirName of dirs) {
    const dir = join(SCREEN_PACKAGES_DIR, dirName);
    const mockupPath = join(dir, "mockup.html");
    const specPath = join(dir, "spec.md");
    const interactionsPath = join(dir, "interactions.md");
    const dataContractsPath = join(dir, "data-contracts.md");
    const architecturePath = join(dir, "architecture.md");

    for (const required of [mockupPath, specPath, interactionsPath, dataContractsPath, architecturePath]) {
      if (!existsSync(required)) {
        throw new Error(repoRelative(required) + " is missing from screen package " + dirName);
      }
    }

    const specMdRaw = await readFile(specPath, "utf8");
    const interactionsMdRaw = await readFile(interactionsPath, "utf8");
    const dataContractsMdRaw = await readFile(dataContractsPath, "utf8");
    const architectureMdRaw = await readFile(architecturePath, "utf8");
    const specMd = rewriteRelativeLinks(specMdRaw, repoRelative(specPath));
    const interactionsMd = rewriteRelativeLinks(interactionsMdRaw, repoRelative(interactionsPath));
    const dataContractsMd = rewriteRelativeLinks(dataContractsMdRaw, repoRelative(dataContractsPath));
    const architectureMd = rewriteRelativeLinks(architectureMdRaw, repoRelative(architecturePath));
    const order = numericPrefix(dirName);
    const title = heading(specMd, /^#\s+Screen\s+\d+:\s+(.+)$/m, dirName.slice(3).replaceAll("-", " "));
    const system = lineValue(architectureMd, "System", "unknown");

    screens.push({
      id: dirName,
      order,
      title,
      system,
      mockupHtml: await readFile(mockupPath, "utf8"),
      specMd,
      interactionsMd,
      dataContractsMd,
      architectureMd,
      mockupPath: repoRelative(mockupPath),
      specPath: repoRelative(specPath),
      interactionsPath: repoRelative(interactionsPath),
      dataContractsPath: repoRelative(dataContractsPath),
      architecturePath: repoRelative(architecturePath),
      mockupHref: architectureRelative(repoRelative(mockupPath)),
      specHref: architectureRelative(repoRelative(specPath)),
      interactionsHref: architectureRelative(repoRelative(interactionsPath)),
      dataContractsHref: architectureRelative(repoRelative(dataContractsPath)),
      architectureHref: architectureRelative(repoRelative(architecturePath)),
    });
  }

  return screens;
}

async function readScreenIndex(screens) {
  const screenIds = screens.map((screen) => screen.id);
  const screenIdSet = new Set(screenIds);
  const orderById = new Map(screens.map((screen) => [screen.id, screen.order]));
  const indexPath = join(SCREEN_PACKAGES_DIR, "index.json");

  if (!existsSync(indexPath)) {
    return {
      schemaVersion: 1,
      description: "Generated fallback grouping by screen package order.",
      categories: [
        {
          id: "all-screens",
          title: "All UI Screens",
          screens: screenIds,
        },
      ],
    };
  }

  const index = JSON.parse(await readFile(indexPath, "utf8"));
  if (!Array.isArray(index.categories)) {
    throw new Error(repoRelative(indexPath) + " must define a categories array");
  }

  const seen = new Set();
  for (const cat of index.categories) {
    if (!cat.id || !cat.title || !Array.isArray(cat.screens)) {
      throw new Error(repoRelative(indexPath) + " category entries require id, title, and screens");
    }
    for (const id of cat.screens) {
      if (!screenIdSet.has(id)) {
        throw new Error(repoRelative(indexPath) + " references missing screen package " + id);
      }
      if (seen.has(id)) {
        throw new Error(repoRelative(indexPath) + " references screen package more than once: " + id);
      }
      seen.add(id);
    }
  }

  const missing = screenIds.filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new Error(repoRelative(indexPath) + " is missing screen packages: " + missing.join(", "));
  }

  return {
    ...index,
    categories: index.categories
      .map((cat) => ({
        ...cat,
        screens: [...cat.screens].sort((a, b) => orderById.get(a) - orderById.get(b) || a.localeCompare(b)),
      }))
      .sort((a, b) => {
        const aFirst = Math.min(...a.screens.map((id) => orderById.get(id)));
        const bFirst = Math.min(...b.screens.map((id) => orderById.get(id)));
        return aFirst - bFirst || a.title.localeCompare(b.title);
      }),
  };
}

async function readSourceFiles() {
  const refs = new Set();
  const linkRe = /\]\(([^)]+)\)/g;
  const sourceExtRe = /\.(ts|tsx|js|mjs)$/;

  async function harvest(absPath, sourceDirRepo) {
    let raw;
    try { raw = await readFile(absPath, "utf8"); } catch { return; }
    for (const match of raw.matchAll(linkRe)) {
      const rawUrl = match[1].split("#")[0];
      if (!sourceExtRe.test(rawUrl)) continue;
      if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) continue;
      if (rawUrl.startsWith("/")) continue;
      const resolved = relative(
        "docs/architecture",
        resolve("/" + sourceDirRepo, rawUrl).slice(1)
      ).replaceAll("\\", "/");
      refs.add(resolved);
    }
  }

  async function walkMd(absRoot, repoRoot) {
    const entries = await readdir(absRoot, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(absRoot, entry.name);
      const rel = repoRoot + "/" + entry.name;
      if (entry.isDirectory()) {
        await walkMd(abs, rel);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const sourceDir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        await harvest(abs, sourceDir);
      }
    }
  }

  if (existsSync(ARCH_DIR)) await walkMd(ARCH_DIR, "docs/architecture");
  if (existsSync(TASKS_DIR)) await walkMd(TASKS_DIR, "tasks");
  // docs/planning/ holds the asset-gen-pipeline overview + other planning
  // docs whose markdown links to scripts/lib/* and scripts/*.mjs. Without
  // walking it, those links fall through to the external-link branch
  // instead of opening the in-wiki code modal.
  const planningDir = join(REPO_ROOT, "docs", "planning");
  if (existsSync(planningDir)) await walkMd(planningDir, "docs/planning");

  const sourceFiles = {};
  for (const archRel of refs) {
    const repoRel = relative(REPO_ROOT, resolve(REPO_ROOT, "docs/architecture", archRel))
      .replaceAll("\\", "/");
    const absPath = join(REPO_ROOT, repoRel);
    if (existsSync(absPath)) {
      sourceFiles[archRel] = await readFile(absPath, "utf8");
    }
  }
  return sourceFiles;
}

async function readJsonFiles() {
  const jsonFiles = {};

  async function walk(absDir, archRel) {
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(absDir, entry.name);
      const entryArchRel = archRel ? archRel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, entryArchRel);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        jsonFiles[entryArchRel] = await readFile(fullPath, "utf8");
      }
    }
  }

  // Architecture-relative paths matching what rewriteRelativeLinks produces.
  if (existsSync(ARCH_DIR)) {
    for (const name of await readdir(ARCH_DIR)) {
      if (name.endsWith(".json")) {
        jsonFiles[name] = await readFile(join(ARCH_DIR, name), "utf8");
      }
    }
  }

  const contentSchemaDir = join(REPO_ROOT, "content-schema");
  if (existsSync(contentSchemaDir)) {
    await walk(contentSchemaDir, "../../content-schema");
  }

  return jsonFiles;
}

async function readTasks() {
  if (!existsSync(TASKS_DIR)) return { tasks: {}, tasksIndex: { schemaVersion: 1, categories: [] } };

  const tasks = {};
  const categoriesMap = new Map();
  const ensureCategory = (categoryId, title) => {
    if (!categoriesMap.has(categoryId)) {
      categoriesMap.set(categoryId, { id: categoryId, title, tasks: [] });
    }
    return categoriesMap.get(categoryId);
  };

  const phases = (await readdir(TASKS_DIR, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  for (const phase of phases) {
    const phaseDir = join(TASKS_DIR, phase);
    const entries = (await readdir(phaseDir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryPath = join(phaseDir, entry.name);

      if (entry.isFile() && entry.name.endsWith(".md")) {
        const moduleName = entry.name.slice(0, -3);
        const categoryId = phase + "/" + moduleName;
        const categoryTitle = prettifyPhase(phase) + " - " + prettifyModule(moduleName);
        const id = categoryId;
        const taskRepoPath = "tasks/" + phase + "/" + entry.name;
        tasks[id] = rewriteRelativeLinks(await readFile(entryPath, "utf8"), taskRepoPath);
        const cat = ensureCategory(categoryId, categoryTitle);
        if (!cat.tasks.includes(id)) cat.tasks.unshift(id);
      } else if (entry.isDirectory()) {
        const moduleName = entry.name;
        const categoryId = phase + "/" + moduleName;
        const categoryTitle = prettifyPhase(phase) + " - " + prettifyModule(moduleName);
        const cat = ensureCategory(categoryId, categoryTitle);

        const taskFiles = (await readdir(entryPath))
          .filter((name) => name.endsWith(".md"))
          .sort((a, b) => a.localeCompare(b));

        for (const taskFile of taskFiles) {
          const id = phase + "/" + moduleName + "/" + taskFile.slice(0, -3);
          const taskRepoPath = "tasks/" + phase + "/" + moduleName + "/" + taskFile;
          tasks[id] = rewriteRelativeLinks(await readFile(join(entryPath, taskFile), "utf8"), taskRepoPath);
          cat.tasks.push(id);
        }
      }
    }
  }

  return {
    tasks,
    tasksIndex: {
      schemaVersion: 1,
      categories: Array.from(categoriesMap.values()),
    },
  };
}

function titleizeSlug(slug) {
  return slug.split(/[-_]/).filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

// ---------------------------------------------------------------------------
// Unit roster — base → upgrade relationships + tier, mined from the COMMITTED
// asset deliverables manifest (docs/planning/mvp-asset-deliverables.json). Its
// `creature-sprite` entries carry `_tier`, `_subject.name`, and a human `_desc`
// ("T4 upgrade. Cinder Knight variant…", "The evolved …", "multi-color variant
// of phoenix"). We derive, per creature:
//   - name       (from `_subject.name`, falls back to titleized slug)
//   - klass      ('base' | 'upgrade' | 'variant')
//   - variantOf  (base sprite stem, for multi-color variant forms)
//   - tier       (raw `_tier`; the real 1-7 game tier for emberwild —
//                 floralis/mycora use 1/2 only as a base/upgrade pair index,
//                 so the renderer never prints `_tier` as a tier number)
// Nothing here is invented: every field is read straight from the manifest.
// ---------------------------------------------------------------------------
const UPGRADE_DESC_RE = /\b(upgrade|upgraded|evolved|evolution|ascended)\b|tier[\s-]?2/i;
const VARIANT_OF_RE = /variant of ([a-z][a-z0-9_]+)/i;

// Presentation-size class, mined from the creature's `_desc`/archetype prose.
// The sprites themselves are height-normalized (every body fills the 144px
// cell), so relative size is NOT in the art — it's a display heuristic keyed on
// the design descriptions ("huge", "colossus", "mounted", "wolf-sized",
// "knee-high", …). S is reserved for genuinely tiny units so ordinary humanoids
// stay the M baseline; within a pair the upgrade/variant never renders smaller
// than its base (see the propagation in readAssetPacks). Adjust the buckets or
// the per-unit result freely — nothing downstream depends on the exact value.
const SIZE_XL_RE = /\b(colossus|colossal|titan|titanic|titanbloom|fortress|juggernaut|behemoth|gargantuan|huge|elephantine)\b/i;
const SIZE_L_RE  = /\b(towering|massive|large|hulking|mounted|warhorse|barding|wolf-sized|quadruped|beast|siege|wingspan|guardian)\b|tower shield/i;
const SIZE_S_RE  = /\b(tiny|knee-high|diminutive)\b/i;
const SIZE_RANK = { S: 0, M: 1, L: 2, XL: 3 };
function sizeClassFor(text) {
  const t = text || "";
  if (SIZE_XL_RE.test(t)) return "XL";
  if (SIZE_L_RE.test(t)) return "L";
  if (SIZE_S_RE.test(t)) return "S";
  return "M";
}
function maxSize(a, b) {
  return (SIZE_RANK[a] ?? 1) >= (SIZE_RANK[b] ?? 1) ? (a || "M") : (b || "M");
}

function classifyUnit(stem, desc) {
  const d = desc || "";
  const vm = VARIANT_OF_RE.exec(d);
  if (vm) return { klass: "variant", variantOf: vm[1].replace(/_/g, "-") };
  if (UPGRADE_DESC_RE.test(d) || /[-_]upgrade$/.test(stem)) {
    return { klass: "upgrade", variantOf: null };
  }
  return { klass: "base", variantOf: null };
}

async function readUnitRoster() {
  const byStem = new Map(); // hyphenated sprite stem -> roster entry
  const order = [];         // sprite stems in manifest order (base→upgrade adjacency)
  if (!existsSync(DELIVERABLES)) return { byStem, order };
  let manifest;
  try {
    manifest = JSON.parse(await readFile(DELIVERABLES, "utf8"));
  } catch (_err) {
    console.warn("  WARN: could not parse " + repoRelative(DELIVERABLES) + " (unit roster will be empty)");
    return { byStem, order };
  }

  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const x of node) visit(x);
      return;
    }
    if (!node || typeof node !== "object") return;
    if (node._role === "creature-sprite" && typeof node.path === "string") {
      const stem = node.path.split("/").pop().replace(/\.png$/, "");
      if (!byStem.has(stem)) {
        const desc = typeof node._desc === "string" ? node._desc : "";
        const { klass, variantOf } = classifyUnit(stem, desc);
        const archetype = node._test_archetype
          || (typeof node._subject?.archetype === "string" ? node._subject.archetype.split(",")[0].trim() : "");
        byStem.set(stem, {
          stem,
          name: node._subject?.name || titleizeSlug(stem),
          tier: Number.isInteger(node._tier) ? node._tier : null,
          archetype,
          klass,
          variantOf,
          size: sizeClassFor(desc + " " + archetype + " " + stem.replace(/-/g, " ")),
        });
        order.push(stem);
      }
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(manifest);
  return { byStem, order };
}

// Group a pack's subjects into base → upgrade chains (+ multi-color variants),
// driven entirely by the roster. Returns ID-reference groups (no embedded
// subject objects) so the payload never duplicates a subject. The client
// resolves stems back to subjects via the pack's `subjects` array.
function buildUnitGroups(subjects, roster) {
  const present = new Set(subjects.map((s) => s.id));
  const groups = [];
  const groupByBase = new Map(); // base stem -> group
  let openBase = null;           // most recent base group awaiting its upgrade

  // Pass 1 — bases and upgrades, in manifest order. RELIES ON the manifest
  // invariant that within each faction block every base is immediately followed
  // by its own upgrade (verified for all 47 units). `openBase` therefore pairs
  // an upgrade to the base that opened just before it. We deliberately do NOT
  // tier-match (emberwild base+upgrade share `_tier`, but floralis/mycora use
  // `_tier` 1/2 as a pair index, so an equality check would wrongly split them).
  // If the manifest order ever interleaves two bases before an upgrade, the
  // stray upgrade simply trails as its own group (Pass-3 fallback) rather than
  // being dropped.
  for (const stem of roster.order) {
    if (!present.has(stem)) continue;
    const e = roster.byStem.get(stem);
    if (e.klass === "variant") continue;
    if (e.klass === "upgrade") {
      if (openBase && !openBase.upgrade) {
        openBase.upgrade = stem;
        openBase = null;
      } else {
        const g = { tier: e.tier, base: stem, upgrade: null, variants: [] };
        groups.push(g);
      }
    } else {
      const g = { tier: e.tier, base: stem, upgrade: null, variants: [] };
      groups.push(g);
      groupByBase.set(stem, g);
      openBase = g;
    }
  }

  // Pass 2 — multi-color variants attach to their base group.
  for (const stem of roster.order) {
    if (!present.has(stem)) continue;
    const e = roster.byStem.get(stem);
    if (e.klass !== "variant") continue;
    const g = e.variantOf ? groupByBase.get(e.variantOf) : null;
    if (g) g.variants.push(stem);
    else groups.push({ tier: e.tier, base: stem, upgrade: null, variants: [] });
  }

  // Pass 3 — any subject with no roster entry trails as its own group, so the
  // gallery still lists every asset even if the manifest falls out of sync.
  const placed = new Set();
  for (const g of groups) {
    placed.add(g.base);
    if (g.upgrade) placed.add(g.upgrade);
    for (const v of g.variants) placed.add(v);
  }
  for (const s of subjects) {
    if (!placed.has(s.id)) groups.push({ tier: null, base: s.id, upgrade: null, variants: [] });
  }
  return groups;
}

async function readAssetPacks(roster) {
  if (!existsSync(PACKS_DIR)) return [];

  const packDirs = (await readdir(PACKS_DIR, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const packs = [];

  for (const packId of packDirs) {
    const packRoot = join(PACKS_DIR, packId);
    const pngs = []; // { rel }
    const anims = []; // { rel, text }

    async function walk(absDir, relDir) {
      const entries = await readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        const abs = join(absDir, entry.name);
        const rel = relDir ? relDir + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile()) {
          if (entry.name.endsWith(".png")) {
            // Reference pack PNGs by repo-relative path instead of
            // base64-embedding them. The PNGs are already committed under
            // resources/packs/, so inlining them duplicated ~150 MB of
            // incompressible base64 into the HTML (and grew per pack). The
            // wiki lives at docs/architecture/architecture-wiki.html, so
            // paths resolve via ../../ when opened inside the repo.
            pngs.push({ rel });
          } else if (entry.name.endsWith(".anim.json")) {
            anims.push({ rel, text: await readFile(abs, "utf8") });
          }
        }
      }
    }
    await walk(packRoot, "");

    const subjectsMap = new Map();
    const ensure = (id) => {
      if (!subjectsMap.has(id)) {
        subjectsMap.set(id, {
          id,
          title: titleizeSlug(id),
          iconDataUrl: null,
          iconPath: null,
          portraitDataUrl: null,
          portraitPath: null,
          spriteDataUrl: null,
          spritePath: null,
          spriteHiqDataUrl: null,
          spriteHiqPath: null,
          animationText: null,
          animationPath: null,
        });
      }
      return subjectsMap.get(id);
    };

    // The hi-Q sprite at `assets/sprites/<slug>-hiq.png` is the 2× master
    // that the runtime sprite is downscaled from — it's the SAME asset
    // family as <slug>, just at higher resolution for portrait / icon
    // re-derivation and visual review. Roll it into the same subject
    // page rather than creating a separate "<slug>-hiq" entry.
    const hiqStem = (stem) => stem.endsWith("-hiq") ? stem.slice(0, -"-hiq".length) : null;

    for (const { rel } of pngs) {
      const file = rel.split("/").pop();
      const stem = file.replace(/\.png$/, "");
      const baseStem = hiqStem(stem);
      const repoPath = "resources/packs/" + packId + "/" + rel;
      // Relative URL from the wiki's location (docs/architecture/) to the
      // committed PNG — replaces the former "data:image/png;base64,…" URL.
      // The field is still named *DataUrl for client compatibility; it now
      // holds a path that <img src> and the canvas player resolve directly.
      const dataUrl = "../../" + repoPath;
      if (rel.startsWith("assets/sprites/") && baseStem) {
        // hi-Q sprite — attach to the base subject, not a new one.
        const subj = ensure(baseStem);
        subj.spriteHiqDataUrl = dataUrl;
        subj.spriteHiqPath = repoPath;
        continue;
      }
      const subj = ensure(stem);
      if (rel.startsWith("assets/icons/")) {
        subj.iconDataUrl = dataUrl;
        subj.iconPath = repoPath;
      } else if (rel.startsWith("assets/portraits/")) {
        subj.portraitDataUrl = dataUrl;
        subj.portraitPath = repoPath;
      } else if (rel.startsWith("assets/sprites/")) {
        subj.spriteDataUrl = dataUrl;
        subj.spritePath = repoPath;
      }
    }

    for (const { rel, text } of anims) {
      const file = rel.split("/").pop();
      const stem = file.replace(/\.anim\.json$/, "");
      const subj = ensure(stem);
      subj.animationText = text;
      subj.animationPath = "resources/packs/" + packId + "/" + rel;
    }

    const subjects = Array.from(subjectsMap.values())
      .filter((s) => s.iconDataUrl || s.portraitDataUrl || s.spriteDataUrl || s.spriteHiqDataUrl || s.animationText)
      .sort((a, b) => a.id.localeCompare(b.id));

    // Decorate each subject with its roster identity (display name + base /
    // upgrade / variant class + raw presentation-size) so the gallery can label
    // and scale cards.
    for (const s of subjects) {
      const entry = roster.byStem.get(s.id);
      if (entry) {
        s.unitName = entry.name;
        s.klass = entry.klass;
        s.tier = entry.tier;
        s.sizeRaw = entry.size;
      }
    }

    const unitGroups = buildUnitGroups(subjects, roster);

    // Propagate size within each pair: an upgrade or variant never renders
    // smaller than its base (upgrades whose prose omits a size word inherit the
    // base's class; recolor variants match the base).
    const subjById = new Map(subjects.map((s) => [s.id, s]));
    for (const g of unitGroups) {
      const base = subjById.get(g.base);
      const baseSize = (base && base.sizeRaw) || "M";
      if (base) base.sizeClass = baseSize;
      if (g.upgrade) {
        const up = subjById.get(g.upgrade);
        if (up) up.sizeClass = maxSize(up.sizeRaw || "M", baseSize);
      }
      for (const v of g.variants) {
        const vs = subjById.get(v);
        if (vs) vs.sizeClass = maxSize(vs.sizeRaw || "M", baseSize);
      }
    }
    for (const s of subjects) if (!s.sizeClass) s.sizeClass = s.sizeRaw || "M";

    packs.push({ id: packId, title: titleizeSlug(packId), subjects, unitGroups });
  }

  return packs;
}

function orderedDocList(docs) {
  const all = Object.keys(docs);
  const ordered = [];
  for (const name of DOC_ORDER) {
    if (all.includes(name)) ordered.push(name);
  }
  for (const name of all.sort()) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

function buildHtml({ docs, docOrder, diagramsIndex, diagrams, screens, screensIndex, tasks, tasksIndex, jsonFiles, sourceFiles, assetPacks, assetPipelineDoc }) {
  const payload = {
    docs,
    docOrder,
    diagramsIndex,
    diagrams,
    screens,
    screensIndex,
    tasks,
    tasksIndex,
    jsonFiles,
    sourceFiles,
    assetPacks,
    assetPipelineDoc,
  };
  const embedded = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return HTML_TEMPLATE.replace("__PAYLOAD_PLACEHOLDER__", () => embedded);
}

const HTML_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Heroes Reforged - Architecture Wiki</title>
  <script src="../../scripts/lib/mermaid.min.js"></script>
  <script>
    window.mermaidLib = window.mermaid;
    mermaid.initialize({
      startOnLoad: false,
      theme: 'default',
      securityLevel: 'loose',
      flowchart: { curve: 'basis', htmlLabels: true, useMaxWidth: true },
      sequence: { useMaxWidth: true },
      stateDiagram: { useMaxWidth: true }
    });
  </script>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      font-family: "Segoe UI", Tahoma, sans-serif;
    }
    body {
      background: #1a1a2e;
      color: #e8e8e8;
      display: flex;
      flex-direction: column;
    }
    .mode-bar {
      background: linear-gradient(135deg, #2c3e50 0%, #4a3f7a 100%);
      padding: 12px 24px;
      display: flex;
      align-items: center;
      gap: 16px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.3);
      flex-shrink: 0;
      z-index: 10;
    }
    .history-nav {
      display: inline-flex;
      align-items: center;
      background: rgba(255,255,255,0.08);
      border: 1px solid rgba(255,217,122,0.35);
      border-radius: 4px;
      overflow: hidden;
      margin-right: 12px;
    }
    .history-nav button {
      background: none;
      border: none;
      color: #ffd97a;
      padding: 4px 10px;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      transition: background 0.15s;
    }
    .history-nav button + button { border-left: 1px solid rgba(255,217,122,0.2); }
    .history-nav button:hover:not(:disabled) { background: rgba(255,217,122,0.18); }
    .history-nav button:disabled { opacity: 0.3; cursor: default; }
    .mode-bar h1 {
      font-size: 16px;
      letter-spacing: 2px;
      color: #ffd97a;
      margin-right: 16px;
    }
    .mode-tabs { display: flex; gap: 6px; }
    .mode-tab {
      background: rgba(255,255,255,0.08);
      border: 1px solid transparent;
      color: #ddd;
      padding: 8px 16px;
      border-radius: 5px;
      cursor: pointer;
      font-size: 13px;
      letter-spacing: 1px;
      transition: all 0.2s;
      white-space: nowrap;
    }
    .mode-tab:hover { background: rgba(255,255,255,0.18); color: #fff; }
    .mode-tab.active {
      background: rgba(255,217,122,0.25);
      border-color: #ffd97a;
      color: #ffd97a;
      font-weight: 600;
    }
    .mode-tab .count {
      display: inline-block;
      background: rgba(0,0,0,0.3);
      padding: 1px 7px;
      border-radius: 10px;
      font-size: 10px;
      margin-left: 6px;
      font-family: monospace;
    }
    .build-info {
      margin-left: auto;
      font-family: monospace;
      font-size: 10px;
      color: rgba(255,255,255,0.5);
    }
    .workspace {
      flex: 1;
      min-height: 0;
      display: flex;
    }
    .sidebar {
      width: 320px;
      height: 100%;
      min-height: 0;
      background: #fff;
      color: #333;
      overflow-y: auto;
      padding: 16px;
      flex-shrink: 0;
      box-shadow: 2px 0 10px rgba(0,0,0,0.2);
    }
    .sidebar h2 {
      font-size: 12px;
      letter-spacing: 2px;
      text-transform: uppercase;
      color: #4a3f7a;
      margin-bottom: 12px;
      font-weight: 700;
    }
    .nav-section-title {
      font-size: 10px;
      color: #2c3e50;
      letter-spacing: 2px;
      text-transform: uppercase;
      font-weight: 700;
      border-bottom: 1px solid #4a3f7a;
      padding: 12px 4px 6px;
      margin-bottom: 4px;
    }
    .nav-btn {
      display: block;
      width: 100%;
      text-align: left;
      background: none;
      border: none;
      color: #444;
      padding: 7px 10px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 12px;
      line-height: 1.35;
      margin: 1px 0;
    }
    .nav-btn:hover { background: #f0eaff; color: #4a3f7a; }
    .nav-btn.active { background: #4a3f7a; color: #fff; font-weight: 600; }
    .nav-id {
      font-family: monospace;
      font-size: 11px;
      color: #888;
      margin-right: 8px;
    }
    .nav-btn.active .nav-id { color: #ffd97a; }
    .nav-system {
      display: block;
      margin-left: 31px;
      margin-top: 2px;
      color: #888;
      font-size: 10px;
      letter-spacing: 1px;
      text-transform: uppercase;
    }
    .nav-btn.active .nav-system { color: rgba(255,255,255,0.72); }
    .main {
      flex: 1;
      min-width: 0;
      background: #fff;
      color: #2c3e50;
      display: flex;
      flex-direction: column;
    }
    .main-header {
      background: linear-gradient(135deg, #2c3e50, #4a3f7a);
      color: #fff;
      padding: 14px 22px;
      flex-shrink: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 18px;
    }
    .main-header h3 { font-size: 17px; }
    .main-header p {
      font-size: 12px;
      opacity: 0.85;
      margin-top: 2px;
      word-break: break-word;
    }
    .source-link {
      background: rgba(255,255,255,0.18);
      color: #fff;
      padding: 5px 12px;
      border-radius: 4px;
      text-decoration: none;
      font-size: 11px;
      font-family: monospace;
      white-space: nowrap;
    }
    .source-link:hover { background: rgba(255,255,255,0.3); }
    .sub-tabs {
      background: #f5f5f7;
      padding: 0 20px;
      display: flex;
      border-bottom: 1px solid #ddd;
      flex-shrink: 0;
    }
    .sub-tabs.hidden { display: none; }
    .sub-tab {
      background: none;
      border: none;
      padding: 10px 18px;
      cursor: pointer;
      font-size: 12px;
      color: #666;
      font-weight: 500;
      border-bottom: 3px solid transparent;
    }
    .sub-tab:hover { color: #4a3f7a; }
    .sub-tab.active {
      color: #4a3f7a;
      border-bottom-color: #4a3f7a;
      font-weight: 700;
    }
    .content {
      flex: 1;
      overflow: auto;
      background: #fafafa;
      min-height: 0;
      position: relative;
    }
    .content.has-mockup {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      overflow: hidden;
    }
    .md-rendered {
      max-width: 960px;
      margin: 0 auto;
      padding: 32px 40px;
      line-height: 1.7;
      color: #2c3e50;
    }
    .md-rendered h1 {
      font-size: 28px;
      color: #4a3f7a;
      margin: 0 0 16px;
      padding-bottom: 12px;
      border-bottom: 2px solid #e8e0ff;
    }
    .md-rendered h2 {
      font-size: 21px;
      color: #2c3e50;
      margin: 28px 0 12px;
      padding-bottom: 6px;
      border-bottom: 1px solid #e0e0e0;
    }
    .md-rendered h3 { font-size: 16px; color: #4a3f7a; margin: 20px 0 8px; }
    .md-rendered h4 { font-size: 14px; color: #2c3e50; margin: 16px 0 6px; }
    .md-rendered p { margin: 0 0 14px; font-size: 14.5px; }
    .md-rendered ul, .md-rendered ol { margin: 6px 0 14px 28px; }
    .md-rendered li { margin-bottom: 4px; font-size: 14.5px; line-height: 1.6; }
    .md-rendered code {
      background: #f0eaff;
      color: #4a3f7a;
      padding: 2px 7px;
      border-radius: 3px;
      font-family: "SF Mono", Monaco, monospace;
      font-size: 13px;
    }
    .md-rendered pre {
      background: #1e1e2e;
      color: #f0e8d8;
      padding: 14px 18px;
      border-radius: 5px;
      overflow-x: auto;
      margin: 12px 0;
      font-family: "SF Mono", Monaco, monospace;
      font-size: 12.5px;
      line-height: 1.55;
    }
    .md-rendered pre code { background: none; color: inherit; padding: 0; }
    .md-rendered table {
      border-collapse: collapse;
      margin: 12px 0;
      width: 100%;
      font-size: 13px;
    }
    .md-rendered th {
      background: #4a3f7a;
      color: #fff;
      text-align: left;
      padding: 8px 12px;
      font-weight: 600;
    }
    .md-rendered td {
      border-bottom: 1px solid #e0e0e0;
      padding: 8px 12px;
      vertical-align: top;
    }
    .md-rendered tr:nth-child(even) td { background: #f8f6ff; }
    .md-rendered blockquote {
      border-left: 4px solid #4a3f7a;
      background: #f5f0ff;
      padding: 10px 18px;
      margin: 12px 0;
      font-style: italic;
      color: #4a3f7a;
    }
    .md-rendered a { color: #4a3f7a; text-decoration: underline; }
    .md-rendered a:hover { color: #2c3e50; background: #f0eaff; }
    .md-rendered hr { border: none; border-top: 1px solid #ddd; margin: 24px 0; }
    .md-rendered strong { color: #2c3e50; }
    .screen-diagram {
      background: #fff;
      border: 1px solid #e0d8f0;
      border-radius: 6px;
      padding: 18px;
      margin: 0 0 22px;
      overflow-x: auto;
      box-shadow: 0 2px 10px rgba(0,0,0,0.06);
    }
    .screen-diagram svg { max-width: 100%; height: auto; display: block; margin: 0 auto; }
    .mermaid-host {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 30px;
      transform-origin: center center;
      transition: transform 0.2s ease-out;
      cursor: grab;
    }
    .mermaid-host.grabbing { cursor: grabbing; }
    .mermaid-box {
      background: white;
      padding: 24px;
      border-radius: 6px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.1);
    }
    .mermaid-host svg { display: block; }
    .diagram-layout { display: flex; flex-direction: column; }
    .diagram-pre, .diagram-post {
      max-width: 960px;
      margin: 0 auto;
      padding: 24px 40px;
      width: 100%;
    }
    .diagram-pre { padding-bottom: 8px; }
    .diagram-post { padding-top: 8px; }
    .diagram-viewport {
      position: relative;
      height: 60vh;
      min-height: 380px;
      background: #fff;
      border-top: 1px solid #e0d8f0;
      border-bottom: 1px solid #e0d8f0;
      overflow: hidden;
      margin: 8px 0;
    }
    .mockup-iframe {
      border: 1px solid #ccc;
      box-shadow: 0 4px 20px rgba(0,0,0,0.15);
      background: black;
      transform-origin: center center;
      width: 800px;
      height: 600px;
    }
    .controls {
      background: #f5f5f7;
      padding: 8px 20px;
      display: flex;
      gap: 8px;
      align-items: center;
      border-top: 1px solid #ddd;
      flex-shrink: 0;
    }
    .controls.hidden { display: none; }
    .controls button {
      background: #4a3f7a;
      color: #fff;
      border: none;
      padding: 6px 14px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 11px;
    }
    .controls button:hover { background: #2c3e50; }
    .controls .info {
      margin-left: auto;
      color: #666;
      font-size: 11px;
      font-family: monospace;
    }
    .empty {
      text-align: center;
      color: #888;
      padding: 60px 20px;
      font-style: italic;
    }
    .assets-view {
      padding: 24px 40px;
      max-width: 1100px;
      margin: 0 auto;
      color: #2c3e50;
    }
    .assets-view h2 {
      font-size: 13px;
      letter-spacing: 2px;
      text-transform: uppercase;
      color: #4a3f7a;
      margin: 28px 0 10px;
      border-bottom: 1px solid #e0d8f0;
      padding-bottom: 6px;
    }
    .assets-view h2:first-child { margin-top: 0; }
    .asset-pack-id {
      font-family: monospace;
      font-size: 11px;
      color: #888;
      margin-bottom: 18px;
    }
    .asset-row {
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      margin-bottom: 16px;
    }
    .asset-card {
      background: #fff;
      border: 1px solid #e0d8f0;
      border-radius: 6px;
      padding: 12px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.04);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
    }
    .asset-card .asset-label {
      font-size: 10px;
      letter-spacing: 1.5px;
      text-transform: uppercase;
      color: #4a3f7a;
      font-weight: 700;
    }
    .asset-card .asset-path {
      font-family: monospace;
      font-size: 10px;
      color: #888;
      word-break: break-all;
      max-width: 280px;
      text-align: center;
    }
    .asset-card img {
      display: block;
      image-rendering: pixelated;
      background:
        linear-gradient(45deg, #eee 25%, transparent 25%),
        linear-gradient(-45deg, #eee 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #eee 75%),
        linear-gradient(-45deg, transparent 75%, #eee 75%);
      background-size: 16px 16px;
      background-position: 0 0, 0 8px, 8px -8px, -8px 0;
      border: 1px solid #ccc;
    }
    .asset-card .asset-icon-img { width: 96px; height: 96px; }
    .asset-card .asset-portrait-img { width: 192px; height: 192px; }
    .asset-card .asset-sprite-img { max-width: 100%; height: auto; }
    .anim-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
      gap: 14px;
    }
    .anim-tile {
      background: #fff;
      border: 1px solid #e0d8f0;
      border-radius: 6px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.04);
    }
    .anim-tile canvas {
      image-rendering: pixelated;
      background:
        linear-gradient(45deg, #eee 25%, transparent 25%),
        linear-gradient(-45deg, #eee 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #eee 75%),
        linear-gradient(-45deg, transparent 75%, #eee 75%);
      background-size: 16px 16px;
      background-position: 0 0, 0 8px, 8px -8px, -8px 0;
      border: 1px solid #ccc;
    }
    .anim-tile .anim-name {
      font-weight: 700;
      color: #4a3f7a;
      letter-spacing: 1px;
      text-transform: uppercase;
      font-size: 12px;
    }
    .anim-tile .anim-meta {
      font-size: 10px;
      font-family: monospace;
      color: #888;
    }
    .anim-tile .anim-quality-row {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
    }
    .anim-tile .anim-quality-label {
      font-size: 9px;
      font-family: monospace;
      color: #998cc8;
      letter-spacing: 0.5px;
      text-transform: uppercase;
    }
    /* Hi-Q canvases are 2× runtime — give tiles more room when both render. */
    .anim-grid:has(canvas[data-quality="hiq"]) {
      grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    }
    /* ---- Assets overview gallery (Assets-tab landing page) ---- */
    .unit-gallery { padding: 24px 40px; max-width: 1680px; margin: 0 auto; color: #2c3e50; }
    .unit-gallery .gallery-intro {
      font-size: 12px; color: #6b6b8a; margin: 0 0 22px; line-height: 1.5;
      background: #faf8ff; border: 1px solid #ece6f7; border-radius: 6px; padding: 12px 14px;
    }
    .unit-gallery h2 {
      font-size: 13px; letter-spacing: 2px; text-transform: uppercase; color: #4a3f7a;
      margin: 30px 0 14px; border-bottom: 1px solid #e0d8f0; padding-bottom: 6px;
    }
    .unit-gallery h2:first-of-type { margin-top: 0; }
    .unit-gallery h2 .pack-count { float: right; font-size: 10px; color: #b3a4dd; letter-spacing: 1px; }
    /* Responsive grid of uniform pair-cells — several pairs per row on wide
       screens instead of one full-width row each. */
    .pack-units {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
      gap: 16px; align-items: start;
    }
    .unit-pair {
      display: flex; flex-direction: column; gap: 10px;
      background: #faf8ff; border: 1px solid #ece6f7; border-radius: 8px; padding: 12px;
    }
    .unit-pair-main { display: flex; align-items: stretch; justify-content: center; gap: 10px; }
    .unit-pair-main .unit-card { flex: 1 1 0; min-width: 0; }
    .unit-arrow { align-self: center; font-size: 20px; color: #b3a4dd; font-weight: 700; flex: 0 0 auto; }
    .unit-variants {
      display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap;
      margin-top: 2px; padding-top: 10px; border-top: 1px dashed #d8cfee;
    }
    .unit-variants-label {
      font-size: 8px; letter-spacing: 2px; text-transform: uppercase; color: #b3a4dd; align-self: center;
    }
    .unit-card {
      background: #fff; border: 1px solid #e0d8f0; border-radius: 6px; padding: 10px 12px 12px;
      display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 150px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.04);
    }
    .unit-card.is-upgrade { border-color: #d9c7a4; background: #fffdf7; }
    .unit-card.is-variant { padding: 8px; min-width: 116px; gap: 4px; }
    .unit-card canvas, .unit-card img.unit-still { cursor: pointer; display: block; }
    /* A fixed-height slot with the sprite bottom-aligned to a common ground
       line; per-size canvas heights make bigger creatures render bigger while
       every unit's feet sit on the same baseline. Width follows from height
       (sprites are height-normalized); the browser smooths the downscale. */
    .unit-anim-slot {
      height: 132px; width: 100%; display: flex; align-items: flex-end; justify-content: center;
      background:
        linear-gradient(45deg, #eee 25%, transparent 25%),
        linear-gradient(-45deg, #eee 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #eee 75%),
        linear-gradient(-45deg, transparent 75%, #eee 75%);
      background-size: 16px 16px; background-position: 0 0, 0 8px, 8px -8px, -8px 0;
      border: 1px solid #ccc; border-radius: 4px;
    }
    .unit-card.is-variant .unit-anim-slot { height: 108px; }
    .unit-card canvas, .unit-card img.unit-still {
      width: auto; max-width: 100%; image-rendering: auto;
    }
    .unit-card img.unit-still { object-fit: contain; }
    /* Presentation-size buckets (see sizeClassFor in the generator). */
    .unit-card[data-size="S"]  canvas, .unit-card[data-size="S"]  img.unit-still { height: 74px; }
    .unit-card[data-size="M"]  canvas, .unit-card[data-size="M"]  img.unit-still { height: 92px; }
    .unit-card[data-size="L"]  canvas, .unit-card[data-size="L"]  img.unit-still { height: 112px; }
    .unit-card[data-size="XL"] canvas, .unit-card[data-size="XL"] img.unit-still { height: 132px; }
    /* Variants render a step smaller so the base/upgrade pair stays the focus. */
    .unit-card.is-variant[data-size="S"]  canvas { height: 66px; }
    .unit-card.is-variant[data-size="M"]  canvas { height: 80px; }
    .unit-card.is-variant[data-size="L"]  canvas { height: 96px; }
    .unit-card.is-variant[data-size="XL"] canvas { height: 108px; }
    .unit-card .unit-name { font-weight: 700; color: #2c3e50; font-size: 12px; text-align: center; }
    .unit-card.is-variant .unit-name { font-size: 10px; }
    .unit-card .unit-tag {
      font-size: 8px; letter-spacing: 1.5px; text-transform: uppercase; font-weight: 700;
      color: #6f63a6; background: #efe9fb; border-radius: 10px; padding: 2px 8px;
    }
    .unit-card.is-upgrade .unit-tag { color: #9a7b2e; background: #f6edd6; }
    .unit-card.is-variant .unit-tag { color: #2e7d7a; background: #d9f0ef; }
    .unit-card .unit-info { font-size: 9px; font-family: monospace; color: #999; text-align: center; }
    .assets-empty {
      padding: 60px;
      color: #888;
      text-align: center;
      font-style: italic;
    }
    .anim-json-btn {
      background: #4a3f7a;
      color: #fff;
      border: none;
      padding: 6px 12px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 11px;
      font-family: monospace;
    }
    .anim-json-btn:hover { background: #2c3e50; }
    .json-modal {
      position: fixed;
      inset: 0;
      background: rgba(20, 18, 40, 0.7);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 28px;
    }
    .json-modal.hidden { display: none; }
    .json-modal-frame {
      background: #1e1e2e;
      color: #f0e8d8;
      width: 100%;
      max-width: 1100px;
      max-height: 100%;
      border-radius: 8px;
      box-shadow: 0 10px 40px rgba(0,0,0,0.5);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .json-modal-head {
      background: linear-gradient(135deg, #2c3e50, #4a3f7a);
      padding: 10px 16px;
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .json-modal-head h4 {
      color: #ffd97a;
      font-family: monospace;
      font-size: 12px;
      word-break: break-all;
      flex: 1;
    }
    .json-modal-actions { display: flex; gap: 6px; }
    .json-modal-actions button {
      background: rgba(255,255,255,0.15);
      color: #fff;
      border: none;
      padding: 5px 11px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 11px;
    }
    .json-modal-actions button:hover { background: rgba(255,255,255,0.3); }
    .json-modal-body {
      flex: 1;
      overflow: auto;
      padding: 0;
      font-family: "SF Mono", Monaco, monospace;
      font-size: 12.5px;
      line-height: 1.55;
      display: flex;
      align-items: stretch;
    }
    .json-modal-body .gutter {
      padding: 14px 12px 14px 18px;
      background: #181822;
      color: #4d4d68;
      text-align: right;
      user-select: none;
      white-space: pre;
      border-right: 1px solid #2a2a3a;
      position: sticky;
      left: 0;
      flex-shrink: 0;
    }
    .json-modal-body .code {
      padding: 14px 20px 14px 16px;
      flex: 1;
      white-space: pre;
      min-width: 0;
    }
    .json-modal-body .jk { color: #9cdcfe; }
    .json-modal-body .js { color: #ce9178; }
    .json-modal-body .jn { color: #b5cea8; }
    .json-modal-body .jb { color: #569cd6; }
    .json-modal-body .jnull { color: #808080; }
    .json-modal-body .jerr { color: #f48771; }
    .json-modal-body .kw { color: #c586c0; }
    .json-modal-body .ty { color: #4ec9b0; }
    .json-modal-body .fn { color: #dcdcaa; }
    .json-modal-body .cm { color: #6a9955; font-style: italic; }
  </style>
</head>
<body>
  <div class="mode-bar">
    <div class="history-nav">
      <button id="back-btn" title="Go back to previous page" disabled>←</button>
      <button id="forward-btn" title="Go forward to next page" disabled>→</button>
    </div>
    <h1>Architecture Wiki</h1>
    <div class="mode-tabs">
      <button class="mode-tab active" data-mode="docs">Docs <span class="count" id="count-docs">0</span></button>
      <button class="mode-tab" data-mode="diagrams">General Diagrams <span class="count" id="count-diagrams">0</span></button>
      <button class="mode-tab" data-mode="screens">UI Screens <span class="count" id="count-screens">0</span></button>
      <button class="mode-tab" data-mode="tasks">Tasks <span class="count" id="count-tasks">0</span></button>
      <button class="mode-tab" data-mode="assets">Assets <span class="count" id="count-assets">0</span></button>
    </div>
    <div class="build-info">heroes-reforged - architecture-wiki</div>
  </div>

  <div class="workspace">
    <aside class="sidebar">
      <h2 id="sidebar-title">Architecture</h2>
      <div id="nav"></div>
    </aside>

    <main class="main">
      <header class="main-header">
        <div>
          <h3 id="title">Heroes Reforged Architecture</h3>
          <p id="subtitle">Pick an item from the sidebar</p>
        </div>
        <a id="source-link" class="source-link" target="_blank" style="display:none">source</a>
      </header>

      <div class="sub-tabs hidden" id="sub-tabs">
        <button class="sub-tab active" data-screen-tab="mockup">Mockup</button>
        <button class="sub-tab" data-screen-tab="spec">Spec</button>
        <button class="sub-tab" data-screen-tab="interactions">Interactions</button>
        <button class="sub-tab" data-screen-tab="data-contracts">Data Contracts</button>
        <button class="sub-tab" data-screen-tab="architecture">Architecture Diagrams</button>
      </div>

      <div class="content" id="content">
        <div class="empty">Loading...</div>
      </div>

      <div class="controls hidden" id="controls">
        <button onclick="window.app.zoomFit()">Fit</button>
        <button onclick="window.app.zoom100()">1:1</button>
        <button onclick="window.app.zoomFill()">Fill</button>
        <span class="info" id="zoom-info">-</span>
      </div>
    </main>
  </div>

  <div class="json-modal hidden" id="json-modal">
    <div class="json-modal-frame">
      <div class="json-modal-head">
        <h4 id="json-modal-path">-</h4>
        <div class="json-modal-actions">
          <button id="json-modal-copy">Copy</button>
          <button id="json-modal-close">Close</button>
        </div>
      </div>
      <div class="json-modal-body" id="json-modal-body"></div>
    </div>
  </div>

  <script>
    const PAYLOAD = __PAYLOAD_PLACEHOLDER__;

    function escHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function escAttr(s) {
      return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    }
    function parseFrontmatter(text) {
      const meta = {};
      let body = text;
      const m = text.match(/^---\\n([\\s\\S]*?)\\n---\\n([\\s\\S]*)$/);
      if (m) {
        m[1].split('\\n').forEach((line) => {
          const kv = line.match(/^(\\w+):\\s*"?([^"]*)"?$/);
          if (kv) meta[kv[1]] = kv[2];
        });
        body = m[2];
      }
      return { meta, body };
    }
    function inlineMd(text) {
      const codeSpans = [];
      text = String(text).replace(/\`([^\`]+)\`/g, (m, c) => {
        codeSpans.push(c);
        return '\\u0001CS' + (codeSpans.length - 1) + '\\u0002';
      });
      text = escHtml(text);
      text = text.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
      text = text.replace(/(^|[^*])\\*([^*]+)\\*/g, '$1<em>$2</em>');
      text = text.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (m, label, url) => {
        if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('mailto:')) {
          return '<a href="' + escAttr(url) + '" target="_blank">' + label + '</a>';
        }
        if (url.startsWith('#')) {
          return '<a href="' + escAttr(url) + '">' + label + '</a>';
        }
        const cleanUrl = url.split('#')[0];
        const screenMd = cleanUrl.match(/^wiki\\/screens\\/([^/]+)\\/(spec|interactions|data-contracts|architecture)\\.md$/);
        if (screenMd) {
          return '<a href="#" data-screen-link="' + escAttr(screenMd[1]) + '" data-screen-tab="' + escAttr(screenMd[2]) + '">' + label + '</a>';
        }
        const screenMockup = cleanUrl.match(/^wiki\\/screens\\/([^/]+)\\/mockup\\.html$/);
        if (screenMockup) {
          return '<a href="#" data-screen-link="' + escAttr(screenMockup[1]) + '" data-screen-tab="mockup">' + label + '</a>';
        }
        const screenFolder = cleanUrl.match(/^wiki\\/screens\\/([^/]+)\\/?$/);
        if (screenFolder) {
          return '<a href="#" data-screen-link="' + escAttr(screenFolder[1]) + '" data-screen-tab="mockup">' + label + '</a>';
        }
        const diagramMatch = cleanUrl.match(/^diagrams\\/([^/]+)\\.md$/);
        if (diagramMatch) {
          return '<a href="#" data-diagram-link="' + escAttr(diagramMatch[1]) + '">' + label + '</a>';
        }
        const taskMatch = cleanUrl.match(/^\\.\\.\\/\\.\\.\\/tasks\\/(.+)\\.md$/);
        if (taskMatch) {
          return '<a href="#" data-task-link="' + escAttr(taskMatch[1]) + '">' + label + '</a>';
        }
        if (/^[^/]+\\.md$/.test(cleanUrl)) {
          return '<a href="#" data-md-link="' + escAttr(cleanUrl) + '">' + label + '</a>';
        }
        if (/\\.json$/.test(cleanUrl) && PAYLOAD.jsonFiles && PAYLOAD.jsonFiles[cleanUrl]) {
          const jsonAnchor = url.split('#')[1] || '';
          return '<a href="#" data-json-link="' + escAttr(cleanUrl) + '" data-json-anchor="' + escAttr(jsonAnchor) + '">' + label + '</a>';
        }
        if (/\\.(ts|tsx|js|mjs)$/.test(cleanUrl) && PAYLOAD.sourceFiles && PAYLOAD.sourceFiles[cleanUrl]) {
          return '<a href="#" data-src-link="' + escAttr(cleanUrl) + '">' + label + '</a>';
        }
        return '<a href="' + escAttr(url) + '" target="_blank">' + label + '</a>';
      });
      text = text.replace(/\\u0001CS(\\d+)\\u0002/g, (m, i) => '<code>' + escHtml(codeSpans[+i]) + '</code>');
      return text;
    }
    function mdToHtml(md) {
      const lines = String(md).split('\\n');
      const out = [];
      let i = 0;
      const listStack = [];
      const closeListsTo = (indent) => {
        while (listStack.length && listStack[listStack.length - 1].indent >= indent) {
          out.push(listStack.pop().type === 'ul' ? '</ul>' : '</ol>');
        }
      };
      const closeAllLists = () => closeListsTo(-1);

      while (i < lines.length) {
        const line = lines[i];
        if (line.startsWith('\`\`\`')) {
          closeAllLists();
          const lang = line.slice(3).trim();
          const codeLines = [];
          i++;
          while (i < lines.length && !lines[i].startsWith('\`\`\`')) {
            codeLines.push(lines[i]);
            i++;
          }
          out.push('<pre><code class="lang-' + escAttr(lang) + '">' + escHtml(codeLines.join('\\n')) + '</code></pre>');
          i++;
          continue;
        }
        const hMatch = line.match(/^(#{1,6})\\s+(.*)$/);
        if (hMatch) {
          closeAllLists();
          const level = hMatch[1].length;
          out.push('<h' + level + '>' + inlineMd(hMatch[2]) + '</h' + level + '>');
          i++;
          continue;
        }
        if (/^---+$/.test(line.trim())) {
          closeAllLists();
          out.push('<hr>');
          i++;
          continue;
        }
        if (line.startsWith('|') && i + 1 < lines.length && /^\\|[-:\\s|]+\\|$/.test(lines[i + 1].trim())) {
          closeAllLists();
          const headers = line.split('|').slice(1, -1).map((c) => c.trim());
          out.push('<table><tr>' + headers.map((h) => '<th>' + inlineMd(h) + '</th>').join('') + '</tr>');
          i += 2;
          while (i < lines.length && lines[i].startsWith('|')) {
            const cells = lines[i].split('|').slice(1, -1).map((c) => c.trim());
            out.push('<tr>' + cells.map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>');
            i++;
          }
          out.push('</table>');
          continue;
        }
        if (line.startsWith('> ')) {
          closeAllLists();
          const quoteLines = [];
          while (i < lines.length && lines[i].startsWith('> ')) {
            quoteLines.push(lines[i].slice(2));
            i++;
          }
          out.push('<blockquote>' + inlineMd(quoteLines.join(' ')) + '</blockquote>');
          continue;
        }
        const ulMatch = line.match(/^(\\s*)[-*+]\\s+(.*)$/);
        if (ulMatch) {
          const indent = ulMatch[1].length;
          const contentCol = line.length - ulMatch[2].length;
          closeListsTo(indent + 1);
          if (!listStack.length || listStack[listStack.length - 1].indent < indent) {
            out.push('<ul>');
            listStack.push({ type: 'ul', indent });
          }
          const buf = [ulMatch[2]];
          i++;
          while (i < lines.length) {
            const next = lines[i];
            if (next.trim() === '') break;
            if (next.match(/^(\\s*)([-*+]|\\d+\\.)\\s/)) break;
            if (next.match(/^(#{1,6}\\s|\`\`\`|>\\s|\\|)/)) break;
            const lead = next.match(/^(\\s*)/)[0].length;
            if (lead < contentCol) break;
            buf.push(next.slice(contentCol));
            i++;
          }
          out.push('<li>' + inlineMd(buf.join(' ')) + '</li>');
          continue;
        }
        const olMatch = line.match(/^(\\s*)\\d+\\.\\s+(.*)$/);
        if (olMatch) {
          const indent = olMatch[1].length;
          const contentCol = line.length - olMatch[2].length;
          closeListsTo(indent + 1);
          if (!listStack.length || listStack[listStack.length - 1].indent < indent) {
            out.push('<ol>');
            listStack.push({ type: 'ol', indent });
          }
          const buf = [olMatch[2]];
          i++;
          while (i < lines.length) {
            const next = lines[i];
            if (next.trim() === '') break;
            if (next.match(/^(\\s*)([-*+]|\\d+\\.)\\s/)) break;
            if (next.match(/^(#{1,6}\\s|\`\`\`|>\\s|\\|)/)) break;
            const lead = next.match(/^(\\s*)/)[0].length;
            if (lead < contentCol) break;
            buf.push(next.slice(contentCol));
            i++;
          }
          out.push('<li>' + inlineMd(buf.join(' ')) + '</li>');
          continue;
        }
        if (line.trim() === '') {
          closeAllLists();
          i++;
          continue;
        }
        closeAllLists();
        const paraLines = [line];
        i++;
        while (
          i < lines.length &&
          lines[i].trim() !== '' &&
          !lines[i].match(/^(#{1,6}\\s|\`\`\`|>\\s|\\|)/) &&
          !lines[i].match(/^(\\s*)([-*+]|\\d+\\.)\\s/)
        ) {
          paraLines.push(lines[i]);
          i++;
        }
        out.push('<p>' + inlineMd(paraLines.join(' ')) + '</p>');
      }
      closeAllLists();
      return out.join('\\n');
    }

    class App {
      constructor() {
        this.mode = 'docs';
        this.currentId = null;
        this.screenTab = 'mockup';
        this.scale = 1;
        this.panX = 0;
        this.panY = 0;
        this.dragging = false;
        this.startX = 0;
        this.startY = 0;
        this.renderCount = 0;
        this.history = [];
        this.historyIndex = -1;
        // Monotonic view token: every stopAnimations() bumps it so async
        // image.onload callbacks from a torn-down view abort instead of
        // resurrecting a stale ticker. Increment-only → no nondeterminism.
        this._viewGen = 0;
        // Set only while replaying a history entry, so the seed-default view
        // that switchMode() shows does not push a spurious history record.
        this._restoring = false;
      }
      init() {
        document.getElementById('count-docs').textContent = PAYLOAD.docOrder.length;
        let diagramCount = 0;
        if (PAYLOAD.diagramsIndex) {
          PAYLOAD.diagramsIndex.categories.forEach((c) => { diagramCount += c.diagrams.length; });
        }
        document.getElementById('count-diagrams').textContent = diagramCount;
        document.getElementById('count-screens').textContent = PAYLOAD.screens.length;
        document.getElementById('count-tasks').textContent = PAYLOAD.tasks ? Object.keys(PAYLOAD.tasks).length : 0;
        let assetCount = 0;
        if (PAYLOAD.assetPacks) {
          PAYLOAD.assetPacks.forEach((p) => { assetCount += p.subjects.length; });
        }
        document.getElementById('count-assets').textContent = assetCount;

        document.querySelectorAll('.mode-tab').forEach((btn) => {
          btn.onclick = () => this.switchMode(btn.dataset.mode);
        });
        document.querySelectorAll('.sub-tab').forEach((btn) => {
          btn.onclick = () => this.switchScreenTab(btn.dataset.screenTab);
        });
        document.getElementById('back-btn').onclick = () => this.goBack();
        document.getElementById('forward-btn').onclick = () => this.goForward();
        this.attachPanZoom();
        window.addEventListener('resize', () => {
          if (this.mode !== 'docs') setTimeout(() => this.zoomFit(), 100);
        });
        this.attachJsonModal();
        this.switchMode('docs');
      }
      attachJsonModal() {
        const modal = document.getElementById('json-modal');
        const closeBtn = document.getElementById('json-modal-close');
        const copyBtn = document.getElementById('json-modal-copy');
        const close = () => modal.classList.add('hidden');
        closeBtn.onclick = close;
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) close(); });
        copyBtn.onclick = async () => {
          const text = this.currentJsonText || '';
          try { await navigator.clipboard.writeText(text); copyBtn.textContent = 'Copied'; setTimeout(() => copyBtn.textContent = 'Copy', 1200); } catch (_) {}
        };
      }
      openCodeModal(path, lang, rawOverride) {
        let raw = rawOverride;
        if (raw == null) {
          if (lang === 'json') raw = PAYLOAD.jsonFiles && PAYLOAD.jsonFiles[path];
          else raw = PAYLOAD.sourceFiles && PAYLOAD.sourceFiles[path];
        }
        if (raw == null) return;

        const body = document.getElementById('json-modal-body');
        let formatted = raw;
        let highlighted;
        let errorPrefix = '';
        if (lang === 'json') {
          try {
            formatted = JSON.stringify(JSON.parse(raw), null, 2);
          } catch (e) {
            errorPrefix = '<span class="jerr">Failed to parse JSON: ' + escHtml(e.message) + '</span>\\n';
            formatted = raw;
          }
          highlighted = this.highlightJson(formatted);
        } else {
          highlighted = this.highlightTs(formatted);
        }

        this.currentJsonText = formatted;
        const lines = formatted.split('\\n');
        const gutter = lines.map((_, i) => i + 1).join('\\n');
        body.innerHTML =
          '<div class="gutter">' + gutter + '</div>' +
          '<div class="code">' + errorPrefix + highlighted + '</div>';
        document.getElementById('json-modal-path').textContent = path;
        document.getElementById('json-modal').classList.remove('hidden');
        body.scrollTop = 0;
        body.scrollLeft = 0;
      }
      openJsonModal(path) { this.openCodeModal(path, 'json'); }
      highlightJson(pretty) {
        const escaped = escHtml(pretty);
        return escaped.replace(/("(?:\\\\.|[^"\\\\])*")(\\s*:)?|\\b(true|false)\\b|\\bnull\\b|(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)/g, (m, str, colon, bool, num) => {
          if (str) return '<span class="' + (colon ? 'jk' : 'js') + '">' + str + '</span>' + (colon || '');
          if (bool) return '<span class="jb">' + bool + '</span>';
          if (num) return '<span class="jn">' + num + '</span>';
          return '<span class="jnull">null</span>';
        });
      }
      highlightTs(src) {
        const tokens = [];
        const TOKEN_RE = /(\\/\\*[\\s\\S]*?\\*\\/)|(\\/\\/[^\\n]*)|('(?:\\\\.|[^'\\\\])*')|("(?:\\\\.|[^"\\\\])*")|(\`(?:\\\\.|[^\`\\\\])*\`)|\\b(import|export|from|default|const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|interface|type|enum|namespace|public|private|protected|static|readonly|async|await|yield|throw|try|catch|finally|typeof|instanceof|in|of|void|null|undefined|true|false|this|super|as|satisfies|keyof|infer|never|unknown|any|string|number|boolean|symbol|bigint|object)\\b|(\\b[A-Z][A-Za-z0-9_]*\\b)|(\\b[a-zA-Z_$][\\w$]*)(?=\\s*\\()|(-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)/g;
        let lastIndex = 0;
        let out = '';
        for (const m of src.matchAll(TOKEN_RE)) {
          out += escHtml(src.slice(lastIndex, m.index));
          if (m[1] || m[2]) out += '<span class="cm">' + escHtml(m[0]) + '</span>';
          else if (m[3] || m[4] || m[5]) out += '<span class="js">' + escHtml(m[0]) + '</span>';
          else if (m[6]) {
            if (/^(true|false)$/.test(m[6])) out += '<span class="jb">' + m[6] + '</span>';
            else if (/^(null|undefined)$/.test(m[6])) out += '<span class="jnull">' + m[6] + '</span>';
            else if (/^(string|number|boolean|symbol|bigint|object|void|any|never|unknown)$/.test(m[6])) out += '<span class="ty">' + m[6] + '</span>';
            else out += '<span class="kw">' + m[6] + '</span>';
          } else if (m[7]) out += '<span class="ty">' + escHtml(m[7]) + '</span>';
          else if (m[8]) out += '<span class="fn">' + escHtml(m[8]) + '</span>';
          else if (m[9]) out += '<span class="jn">' + m[9] + '</span>';
          lastIndex = m.index + m[0].length;
        }
        out += escHtml(src.slice(lastIndex));
        return out;
      }
      pushHistory(mode, id) {
        // While replaying history, switchMode() shows a seed-default view whose
        // show*() would otherwise inject a bogus entry and corrupt the stack.
        if (this._restoring) return;
        this.historyIndex++;
        this.history = this.history.slice(0, this.historyIndex);
        this.history.push({ mode, id });
        this.updateHistoryBtns();
      }
      goBack() {
        if (this.historyIndex <= 0) return;
        this.historyIndex--;
        const entry = this.history[this.historyIndex];
        this.navigateToHistoryEntry(entry);
        this.updateHistoryBtns();
      }
      goForward() {
        if (this.historyIndex >= this.history.length - 1) return;
        this.historyIndex++;
        const entry = this.history[this.historyIndex];
        this.navigateToHistoryEntry(entry);
        this.updateHistoryBtns();
      }
      navigateToHistoryEntry(entry) {
        // Guard the whole replay: any switchMode() seeding below must not push.
        this._restoring = true;
        try {
          this._navigateToHistoryEntry(entry);
        } finally {
          this._restoring = false;
        }
      }
      _navigateToHistoryEntry(entry) {
        if (entry.mode === 'docs') {
          if (this.mode !== 'docs') this.switchMode('docs');
          this.showDocDirect(entry.id);
        } else if (entry.mode === 'diagrams') {
          if (this.mode !== 'diagrams') this.switchMode('diagrams');
          this.showDiagramDirect(entry.id);
        } else if (entry.mode === 'screens') {
          if (this.mode !== 'screens') this.switchMode('screens');
          this.showScreenDirect(entry.id);
        } else if (entry.mode === 'tasks') {
          if (this.mode !== 'tasks') this.switchMode('tasks');
          this.showTaskDirect(entry.id);
        } else if (entry.mode === 'assets') {
          if (this.mode !== 'assets') this.switchMode('assets');
          if (entry.id === '__index__') this.showAssetIndexDirect();
          else if (entry.id === '__pipeline__') this.showAssetPipelineDirect();
          else this.showAssetDirect(entry.id);
        }
      }
      updateHistoryBtns() {
        const backBtn = document.getElementById('back-btn');
        const fwdBtn = document.getElementById('forward-btn');
        backBtn.disabled = this.historyIndex <= 0;
        fwdBtn.disabled = this.historyIndex >= this.history.length - 1;
      }
      switchMode(mode) {
        this.mode = mode;
        this.cleanupDescription();
        this.stopAnimations();
        document.querySelectorAll('.mode-tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
        document.getElementById('sidebar-title').textContent =
          mode === 'docs' ? 'Architecture Docs' :
          mode === 'diagrams' ? 'General Architecture Diagrams' :
          mode === 'tasks' ? 'Tasks' :
          mode === 'assets' ? 'Resource Packs' :
          'UI Screen Packages';
        const noZoomMode = mode === 'docs' || mode === 'tasks' || mode === 'assets';
        document.getElementById('controls').classList.toggle('hidden', noZoomMode || (mode === 'screens' && this.screenTab !== 'mockup'));
        document.getElementById('sub-tabs').classList.toggle('hidden', mode !== 'screens');
        this.buildSidebar();

        if (mode === 'docs') {
          this.showDoc(PAYLOAD.docOrder[0] || null);
        } else if (mode === 'diagrams') {
          const first = PAYLOAD.diagramsIndex?.categories[0]?.diagrams[0];
          if (first) this.showDiagram(first);
        } else if (mode === 'tasks') {
          const first = PAYLOAD.tasksIndex?.categories[0]?.tasks[0];
          if (first) this.showTask(first);
        } else if (mode === 'assets') {
          if (PAYLOAD.assetPacks && PAYLOAD.assetPacks.length) this.showAssetIndex();
          else document.getElementById('content').innerHTML = '<div class="assets-empty">No asset packs found</div>';
        } else {
          const first = PAYLOAD.screens[0]?.id;
          if (first) this.showScreen(first);
        }
      }
      switchScreenTab(tab) {
        this.screenTab = tab;
        document.querySelectorAll('.sub-tab').forEach((b) => b.classList.toggle('active', b.dataset.screenTab === tab));
        document.getElementById('controls').classList.toggle('hidden', this.mode !== 'screens' || tab !== 'mockup');
        if (this.mode === 'screens' && this.currentId) this.renderScreen();
      }
      buildSidebar() {
        const nav = document.getElementById('nav');
        nav.innerHTML = '';

        if (this.mode === 'docs') {
          PAYLOAD.docOrder.forEach((name, idx) => {
            const btn = document.createElement('button');
            btn.className = 'nav-btn';
            btn.dataset.docName = name;
            const titleMatch = PAYLOAD.docs[name]?.match(/^#\\s+(.+)$/m);
            const title = titleMatch ? titleMatch[1] : name;
            btn.innerHTML = '<span class="nav-id">' + String(idx + 1).padStart(2, '0') + '</span>' + title;
            btn.onclick = () => this.showDoc(name);
            nav.appendChild(btn);
          });
          return;
        }

        if (this.mode === 'diagrams') {
          if (!PAYLOAD.diagramsIndex) {
            nav.innerHTML = '<div class="empty">No diagrams found</div>';
            return;
          }
          PAYLOAD.diagramsIndex.categories.forEach((cat) => {
            const t = document.createElement('div');
            t.className = 'nav-section-title';
            t.textContent = cat.title;
            nav.appendChild(t);
            cat.diagrams.forEach((id) => {
              const raw = PAYLOAD.diagrams[id];
              const fm = raw ? parseFrontmatter(raw) : { meta: {} };
              const label = fm.meta.short || fm.meta.title || id;
              const btn = document.createElement('button');
              btn.className = 'nav-btn';
              btn.dataset.diagramId = id;
              btn.textContent = label;
              btn.onclick = () => this.showDiagram(id);
              nav.appendChild(btn);
            });
          });
          return;
        }

        if (this.mode === 'assets') {
          const packs = PAYLOAD.assetPacks || [];
          if (packs.length === 0) {
            nav.innerHTML = '<div class="empty">No asset packs found</div>';
            return;
          }
          // Top-of-nav: overview (landing) + pipeline entries (not real assets).
          const overviewTitle = document.createElement('div');
          overviewTitle.className = 'nav-section-title';
          overviewTitle.textContent = 'Overview';
          nav.appendChild(overviewTitle);
          const overviewBtn = document.createElement('button');
          overviewBtn.className = 'nav-btn';
          overviewBtn.dataset.assetId = '__index__';
          overviewBtn.textContent = 'All units (animated)';
          overviewBtn.onclick = () => this.showAssetIndex();
          nav.appendChild(overviewBtn);

          const pipelineTitle = document.createElement('div');
          pipelineTitle.className = 'nav-section-title';
          pipelineTitle.textContent = 'Reference';
          nav.appendChild(pipelineTitle);
          const pipelineBtn = document.createElement('button');
          pipelineBtn.className = 'nav-btn';
          pipelineBtn.dataset.assetId = '__pipeline__';
          pipelineBtn.textContent = 'Asset-gen pipeline';
          pipelineBtn.onclick = () => this.showAssetPipeline();
          nav.appendChild(pipelineBtn);

          packs.forEach((pack) => {
            const t = document.createElement('div');
            t.className = 'nav-section-title';
            t.textContent = pack.title;
            nav.appendChild(t);
            pack.subjects.forEach((subj) => {
              const id = pack.id + '/' + subj.id;
              const btn = document.createElement('button');
              btn.className = 'nav-btn';
              btn.dataset.assetId = id;
              btn.textContent = subj.title;
              btn.onclick = () => this.showAsset(id);
              nav.appendChild(btn);
            });
          });
          return;
        }

        if (this.mode === 'tasks') {
          if (!PAYLOAD.tasksIndex || PAYLOAD.tasksIndex.categories.length === 0) {
            nav.innerHTML = '<div class="empty">No tasks found</div>';
            return;
          }
          PAYLOAD.tasksIndex.categories.forEach((cat) => {
            const t = document.createElement('div');
            t.className = 'nav-section-title';
            t.textContent = cat.title;
            nav.appendChild(t);
            cat.tasks.forEach((id) => {
              const raw = PAYLOAD.tasks[id];
              const titleMatch = raw && raw.match(/^#\\s+(.+)$/m);
              const label = titleMatch ? titleMatch[1] : id.split('/').pop();
              const btn = document.createElement('button');
              btn.className = 'nav-btn';
              btn.dataset.taskId = id;
              btn.textContent = label;
              btn.onclick = () => this.showTask(id);
              nav.appendChild(btn);
            });
          });
          return;
        }

        const screenById = new Map(PAYLOAD.screens.map((screen) => [screen.id, screen]));
        const categories = PAYLOAD.screensIndex?.categories || [
          { id: 'all-screens', title: 'All UI Screens', screens: PAYLOAD.screens.map((screen) => screen.id) }
        ];

        categories.forEach((cat) => {
          const t = document.createElement('div');
          t.className = 'nav-section-title';
          t.textContent = cat.title;
          nav.appendChild(t);

          cat.screens.forEach((id) => {
            const screen = screenById.get(id);
            if (!screen) return;
            const btn = document.createElement('button');
            btn.className = 'nav-btn';
            btn.dataset.screenId = screen.id;
            btn.innerHTML =
              '<span class="nav-id">' + String(screen.order).padStart(2, '0') + '</span>' +
              escHtml(screen.title) +
              '<span class="nav-system">' + escHtml(screen.system) + '</span>';
            btn.onclick = () => this.showScreen(screen.id);
            nav.appendChild(btn);
          });
        });
      }
      markActive(attr, value) {
        document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
        const el = Array.from(document.querySelectorAll('.nav-btn')).find((btn) => btn.getAttribute(attr) === value);
        if (el) el.classList.add('active');
      }
      showDoc(name) {
        if (!name) return;
        this.pushHistory('docs', name);
        this.showDocDirect(name);
      }
      showDocDirect(name) {
        if (!name) return;
        this.currentId = name;
        this.cleanupDescription();
        this.markActive('data-doc-name', name);
        const raw = PAYLOAD.docs[name];
        if (!raw) {
          document.getElementById('content').innerHTML = '<div class="empty">Doc not found: ' + escHtml(name) + '</div>';
          return;
        }
        const titleMatch = raw.match(/^#\\s+(.+)$/m);
        const title = titleMatch ? titleMatch[1] : name;
        document.getElementById('title').textContent = title;
        document.getElementById('subtitle').textContent = 'docs/architecture/' + name;
        const link = document.getElementById('source-link');
        link.href = name;
        link.style.display = 'inline-block';
        link.textContent = name;
        const content = document.getElementById('content');
        content.classList.remove('has-mockup');
        content.innerHTML = '<div class="md-rendered">' + mdToHtml(raw) + '</div>';
        this.attachInternalLinks(content);
      }
      attachInternalLinks(root) {
        root.querySelectorAll('a[data-md-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            const target = a.dataset.mdLink;
            if (PAYLOAD.docs[target]) {
              if (this.mode !== 'docs') this.switchMode('docs');
              this.showDoc(target);
            }
          };
        });
        root.querySelectorAll('a[data-diagram-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            const id = a.dataset.diagramLink;
            if (PAYLOAD.diagrams[id]) {
              if (this.mode !== 'diagrams') this.switchMode('diagrams');
              this.showDiagram(id);
            }
          };
        });
        root.querySelectorAll('a[data-screen-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            const id = a.dataset.screenLink;
            const tab = a.dataset.screenTab;
            if (!this.findScreen(id)) return;
            if (this.mode !== 'screens') this.switchMode('screens');
            this.screenTab = tab;
            document.querySelectorAll('.sub-tab').forEach((b) => b.classList.toggle('active', b.dataset.screenTab === tab));
            document.getElementById('controls').classList.toggle('hidden', tab !== 'mockup');
            this.showScreen(id);
          };
        });
        root.querySelectorAll('a[data-task-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            const id = a.dataset.taskLink;
            if (PAYLOAD.tasks && PAYLOAD.tasks[id]) {
              if (this.mode !== 'tasks') this.switchMode('tasks');
              this.showTask(id);
            }
          };
        });
        root.querySelectorAll('a[data-json-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            this.openJsonModal(a.dataset.jsonLink);
          };
        });
        root.querySelectorAll('a[data-src-link]').forEach((a) => {
          a.onclick = (e) => {
            e.preventDefault();
            this.openCodeModal(a.dataset.srcLink, 'ts');
          };
        });
      }
      showTask(id) {
        if (!id) return;
        this.pushHistory('tasks', id);
        this.showTaskDirect(id);
      }
      showTaskDirect(id) {
        if (!id) return;
        this.currentId = id;
        this.cleanupDescription();
        this.markActive('data-task-id', id);
        const raw = PAYLOAD.tasks && PAYLOAD.tasks[id];
        if (!raw) {
          document.getElementById('content').innerHTML = '<div class="empty">Task not found: ' + escHtml(id) + '</div>';
          return;
        }
        const titleMatch = raw.match(/^#\\s+(.+)$/m);
        const title = titleMatch ? titleMatch[1] : id;
        document.getElementById('title').textContent = title;
        document.getElementById('subtitle').textContent = 'tasks/' + id + '.md';
        const link = document.getElementById('source-link');
        link.href = '../../tasks/' + id + '.md';
        link.style.display = 'inline-block';
        link.textContent = id.split('/').pop() + '.md';
        const content = document.getElementById('content');
        content.classList.remove('has-mockup');
        content.innerHTML = '<div class="md-rendered">' + mdToHtml(raw) + '</div>';
        this.attachInternalLinks(content);
      }
      stopAnimations() {
        // Invalidate any in-flight image.onload callbacks from the view being
        // torn down (they compare against this token and bail if it moved).
        this._viewGen++;
        if (this._animTimers) {
          for (const id of this._animTimers) cancelAnimationFrame(id);
          this._animTimers = [];
        }
        // Halt the shared overview-gallery ticker and drop its players.
        this._galleryTicking = false;
        if (this._galleryRaf) { cancelAnimationFrame(this._galleryRaf); this._galleryRaf = 0; }
        this._galleryPlayers = [];
      }
      findAssetSubject(id) {
        if (!id || !PAYLOAD.assetPacks) return null;
        const slash = id.indexOf('/');
        if (slash < 0) return null;
        const packId = id.slice(0, slash);
        const subjId = id.slice(slash + 1);
        const pack = PAYLOAD.assetPacks.find((p) => p.id === packId);
        if (!pack) return null;
        const subject = pack.subjects.find((s) => s.id === subjId);
        return subject ? { pack, subject } : null;
      }
      showAsset(id) {
        if (!id) return;
        this.pushHistory('assets', id);
        if (id === '__index__') {
          this.showAssetIndexDirect();
          return;
        }
        if (id === '__pipeline__') {
          this.showAssetPipelineDirect();
          return;
        }
        this.showAssetDirect(id);
      }
      showAssetIndex() {
        this.pushHistory('assets', '__index__');
        this.showAssetIndexDirect();
      }
      showAssetIndexDirect() {
        this.stopAnimations();
        this.currentId = '__index__';
        this.cleanupDescription();
        this.markActive('data-asset-id', '__index__');
        document.getElementById('title').textContent = 'All units';
        document.getElementById('subtitle').textContent = 'combined all-frames loop per unit · base → upgrade';
        document.getElementById('source-link').style.display = 'none';
        const content = document.getElementById('content');
        content.classList.remove('has-mockup');

        const packs = PAYLOAD.assetPacks || [];
        const totalUnits = packs.reduce((n, p) => n + p.subjects.length, 0);
        const parts = [];
        parts.push('<div class="unit-gallery">');
        parts.push(
          '<div class="gallery-intro">' +
          '<strong>' + totalUnits + ' units</strong> across ' + packs.length + ' faction pack(s). ' +
          'Each card loops every frame of its sprite sheet end-to-end ' +
          '(idle → move → attack → hit → death). Pairs read ' +
          '<strong>base → upgrade</strong>; multi-color variants sit below, and ' +
          'creatures are scaled by their in-world size. Click any unit to open its full asset page.' +
          '</div>'
        );

        // Collect every canvas spec so a single shared ticker drives them all.
        const specs = [];
        for (const pack of packs) {
          const subjById = new Map(pack.subjects.map((s) => [s.id, s]));
          const groups = (pack.unitGroups && pack.unitGroups.length)
            ? pack.unitGroups
            : pack.subjects.map((s) => ({ tier: null, base: s.id, upgrade: null, variants: [] }));
          parts.push(
            '<h2>' + escHtml(pack.title) +
            '<span class="pack-count">' + pack.subjects.length + ' units</span></h2>'
          );
          parts.push('<div class="pack-units">');
          for (const g of groups) {
            const base = subjById.get(g.base);
            if (!base) continue;
            const upgrade = g.upgrade ? subjById.get(g.upgrade) : null;
            parts.push('<div class="unit-pair">');
            parts.push('<div class="unit-pair-main">');
            parts.push(this.renderUnitCard(pack.id, base, 'base', specs));
            if (upgrade) {
              parts.push('<div class="unit-arrow" title="upgrades to">→</div>');
              parts.push(this.renderUnitCard(pack.id, upgrade, 'upgrade', specs));
            }
            parts.push('</div>');
            const variants = (g.variants || []).map((v) => subjById.get(v)).filter(Boolean);
            if (variants.length) {
              parts.push('<div class="unit-variants">');
              parts.push('<div class="unit-variants-label">variants</div>');
              for (const vsub of variants) parts.push(this.renderUnitCard(pack.id, vsub, 'variant', specs));
              parts.push('</div>');
            }
            parts.push('</div>');
          }
          parts.push('</div>');
        }
        parts.push('</div>');
        content.innerHTML = parts.join('');

        // Wire click-through to each unit's detail page.
        content.querySelectorAll('.unit-card[data-open]').forEach((card) => {
          card.onclick = () => this.showAsset(card.dataset.open);
        });
        this.startGalleryPlayback(specs);
      }
      renderUnitCard(packId, subject, klass, specs) {
        const fullId = packId + '/' + subject.id;
        const name = subject.unitName || subject.title || subject.id;
        const tag = klass === 'upgrade' ? 'Upgrade' : klass === 'variant' ? 'Variant' : 'Base';
        // Animation metadata line (real per-unit data — never gameplay stats).
        let info = '';
        let canPlay = false;
        if (subject.animationText && subject.spriteDataUrl) {
          try {
            const anim = JSON.parse(subject.animationText);
            const fw = anim.frameSize?.width || 0;
            const fh = anim.frameSize?.height || 0;
            const seqs = anim.sequences || {};
            const seqNames = Object.keys(seqs);
            const totalFrames = seqNames.reduce((n, k) => n + (Array.isArray(seqs[k].frames) ? seqs[k].frames.length : 0), 0);
            info = fw + '×' + fh + ' · ' + totalFrames + 'f · ' + seqNames.length + ' anims';
            canPlay = totalFrames > 0;
          } catch (_) { info = ''; }
        }
        const visual = canPlay
          ? '<canvas data-anim-for="' + escAttr(fullId) + '"></canvas>'
          : (subject.iconDataUrl || subject.portraitDataUrl || subject.spriteDataUrl)
            ? '<img class="unit-still" src="' + escAttr(subject.iconDataUrl || subject.portraitDataUrl || subject.spriteDataUrl) + '" alt="' + escAttr(name) + '">'
            : '<div class="unit-info">no sprite</div>';
        if (canPlay) specs.push({ id: fullId, subject });
        const size = subject.sizeClass || 'M';
        return (
          '<div class="unit-card is-' + klass + '" data-size="' + escAttr(size) + '" data-open="' + escAttr(fullId) + '" title="open ' + escAttr(name) + '">' +
          '<div class="unit-anim-slot">' + visual + '</div>' +
          '<div class="unit-name">' + escHtml(name) + '</div>' +
          '<div class="unit-tag">' + escHtml(tag) + '</div>' +
          (info ? '<div class="unit-info">' + escHtml(info) + '</div>' : '') +
          '</div>'
        );
      }
      showAssetPipeline() {
        this.pushHistory('assets', '__pipeline__');
        this.showAssetPipelineDirect();
      }
      async showAssetPipelineDirect() {
        this.stopAnimations();
        this.currentId = '__pipeline__';
        this.cleanupDescription();
        this.markActive('data-asset-id', '__pipeline__');
        document.getElementById('title').textContent = 'Asset-generation pipeline';
        document.getElementById('subtitle').textContent = 'flow + module dependencies for the codex asset-gen loop';
        const link = document.getElementById('source-link');
        link.href = '../../.agents/skills/asset-gen-loop/SKILL.md';
        link.style.display = 'inline-block';
        link.textContent = 'SKILL.md';
        const content = document.getElementById('content');
        content.classList.remove('has-mockup');
        await this.renderMarkdownWithMermaid(PAYLOAD.assetPipelineDoc || '', 'No diagrams');
      }
      showAssetDirect(id) {
        if (!id) return;
        this.stopAnimations();
        this.currentId = id;
        this.cleanupDescription();
        this.markActive('data-asset-id', id);
        const found = this.findAssetSubject(id);
        const content = document.getElementById('content');
        content.classList.remove('has-mockup');
        if (!found) {
          content.innerHTML = '<div class="assets-empty">Asset not found: ' + escHtml(id) + '</div>';
          return;
        }
        const { pack, subject } = found;
        document.getElementById('title').textContent = subject.title;
        document.getElementById('subtitle').textContent = 'resources/packs/' + pack.id + '/ - ' + subject.id;
        const link = document.getElementById('source-link');
        if (subject.animationPath) {
          link.href = '../../' + subject.animationPath;
          link.style.display = 'inline-block';
          link.textContent = subject.id + '.anim.json';
        } else {
          link.style.display = 'none';
        }

        const parts = [];
        parts.push('<div class="assets-view">');
        parts.push('<div class="asset-pack-id">pack: ' + escHtml(pack.id) + ' / subject: ' + escHtml(subject.id) + '</div>');

        const imageCards = [];
        if (subject.iconDataUrl) {
          imageCards.push(
            '<div class="asset-card">' +
            '<div class="asset-label">Icon</div>' +
            '<img class="asset-icon-img" src="' + escAttr(subject.iconDataUrl) + '" alt="icon">' +
            '<div class="asset-path">' + escHtml(subject.iconPath) + '</div>' +
            '</div>'
          );
        }
        if (subject.portraitDataUrl) {
          imageCards.push(
            '<div class="asset-card">' +
            '<div class="asset-label">Portrait</div>' +
            '<img class="asset-portrait-img" src="' + escAttr(subject.portraitDataUrl) + '" alt="portrait">' +
            '<div class="asset-path">' + escHtml(subject.portraitPath) + '</div>' +
            '</div>'
          );
        }
        if (imageCards.length) {
          parts.push('<h2>Stills</h2>');
          parts.push('<div class="asset-row">' + imageCards.join('') + '</div>');
        }

        let anim = null;
        if (subject.animationText) {
          try { anim = JSON.parse(subject.animationText); } catch (_) { anim = null; }
        }
        if (anim && anim.sequences) {
          const hasHiq = Boolean(subject.spriteHiqDataUrl);
          parts.push('<h2>Animations <button class="anim-json-btn" id="anim-json-btn">View JSON</button></h2>');
          parts.push('<div class="anim-grid" id="anim-grid">');
          for (const name of Object.keys(anim.sequences)) {
            const seq = anim.sequences[name];
            const fcount = Array.isArray(seq.frames) ? seq.frames.length : 0;
            const loop = seq.loop ? 'loop' : 'once';
            // Each tile has one canvas per available sprite quality —
            // runtime + hi-Q stack vertically inside the tile with a
            // small quality label so the operator sees both playing
            // the same animation step in lockstep.
            const canvases = [];
            if (subject.spriteDataUrl) {
              canvases.push(
                '<div class="anim-quality-row">' +
                (hasHiq ? '<div class="anim-quality-label">Runtime</div>' : '') +
                '<canvas data-seq="' + escAttr(name) + '" data-quality="runtime"></canvas>' +
                '</div>'
              );
            }
            if (hasHiq) {
              canvases.push(
                '<div class="anim-quality-row">' +
                '<div class="anim-quality-label">Hi-Q</div>' +
                '<canvas data-seq="' + escAttr(name) + '" data-quality="hiq"></canvas>' +
                '</div>'
              );
            }
            parts.push(
              '<div class="anim-tile">' +
              '<div class="anim-name">' + escHtml(name) + '</div>' +
              canvases.join('') +
              '<div class="anim-meta">' + escHtml(seq.fps + 'fps - ' + fcount + 'f - ' + loop) + '</div>' +
              '</div>'
            );
          }
          parts.push('</div>');
        } else if (subject.animationText) {
          parts.push('<h2>Animation JSON <button class="anim-json-btn" id="anim-json-btn">View JSON</button></h2>');
          parts.push('<div class="assets-empty">Could not parse anim.json (open the JSON viewer for raw text)</div>');
        }

        if (subject.spriteDataUrl || subject.spriteHiqDataUrl) {
          parts.push('<h2>Sprite sheets</h2>');
          const spriteCards = [];
          if (subject.spriteDataUrl) {
            spriteCards.push(
              '<div class="asset-card">' +
              '<div class="asset-label">Runtime</div>' +
              '<img class="asset-sprite-img" src="' + escAttr(subject.spriteDataUrl) + '" alt="runtime sprite sheet">' +
              '<div class="asset-path">' + escHtml(subject.spritePath) + '</div>' +
              '</div>'
            );
          }
          if (subject.spriteHiqDataUrl) {
            spriteCards.push(
              '<div class="asset-card">' +
              '<div class="asset-label">Hi-Q (2&times; master)</div>' +
              '<img class="asset-sprite-img" src="' + escAttr(subject.spriteHiqDataUrl) + '" alt="hi-Q sprite sheet">' +
              '<div class="asset-path">' + escHtml(subject.spriteHiqPath) + '</div>' +
              '</div>'
            );
          }
          parts.push('<div class="asset-row">' + spriteCards.join('') + '</div>');
        }

        parts.push('</div>');
        content.innerHTML = parts.join('');

        if (subject.animationText) {
          const btn = document.getElementById('anim-json-btn');
          if (btn) btn.onclick = () => this.openCodeModal(subject.animationPath, 'json', subject.animationText);
        }

        if (anim && anim.sequences && (subject.spriteDataUrl || subject.spriteHiqDataUrl)) {
          this.startSequencePlayback(anim, subject.spriteDataUrl, subject.spriteHiqDataUrl);
        }
      }
      buildCompositeQueue(anim, tileName) {
        // Each tile plays a composite story so motion reads in context:
        //   idle   → idle (looped)
        //   move   → idle lead-in + move (×2)
        //   attack → idle lead-in + attack
        //   hit    → idle lead-in + hit
        //   death  → idle lead-in + hit + death
        // The whole composite then holds and auto-restarts.
        const queue = [];
        const seqs = (anim && anim.sequences) || {};
        const idle = seqs.idle;
        const IDLE_LEAD_COUNT = 4;
        const pushSeq = (seq) => {
          if (!seq || !Array.isArray(seq.frames)) return;
          const dur = 1000 / Math.max(1, seq.fps || 8);
          for (const f of seq.frames) queue.push({ frame: f, duration: dur });
        };
        const pushIdleLead = () => {
          if (!idle || !Array.isArray(idle.frames)) return;
          const dur = 1000 / Math.max(1, idle.fps || 6);
          const lead = idle.frames.slice(0, IDLE_LEAD_COUNT);
          for (const f of lead) queue.push({ frame: f, duration: dur });
        };
        const main = seqs[tileName];
        if (!main) return queue;
        switch (tileName) {
          case 'idle':
            pushSeq(main);
            break;
          case 'move':
            pushIdleLead();
            pushSeq(main);
            pushSeq(main);
            break;
          case 'attack':
            pushIdleLead();
            pushSeq(main);
            break;
          case 'hit':
            pushIdleLead();
            pushSeq(main);
            break;
          case 'death':
            pushIdleLead();
            if (seqs.hit) pushSeq(seqs.hit);
            pushSeq(main);
            break;
          default:
            pushSeq(main);
        }
        return queue;
      }
      startSequencePlayback(anim, runtimeUrl, hiqUrl) {
        // Viewer plays at a fraction of the canonical fps so motion is inspectable,
        // and auto-restarts the whole composite after a hold on the final frame.
        // Renders both runtime AND hi-Q canvases per animation tile when both
        // sprites exist — each canvas binds to its quality's image + per-frame
        // dim. Hi-Q frameSize is derived from sheet dim / grid cols (always
        // an integer multiple of runtime per the assemble validator).
        const DISPLAY_FPS_SCALE = 0.5;
        const RESTART_HOLD_MS = 800;
        const runtimeFw = anim.frameSize?.width || 64;
        const runtimeFh = anim.frameSize?.height || 64;
        const gen = this._viewGen; // abort late onloads if the view changed

        const animateOnImage = (img, quality) => {
          if (gen !== this._viewGen) return; // navigated away while decoding
          // Hi-Q sprites are 2× runtime per the uniform-downscale invariant
          // enforced by assets:assemble (ratio_w == ratio_h, integer).
          // Runtime canvas uses animset.frameSize directly; hi-Q doubles it.
          const fw = quality === 'hiq' ? runtimeFw * 2 : runtimeFw;
          const fh = quality === 'hiq' ? runtimeFh * 2 : runtimeFh;
          const cols = Math.max(1, Math.floor(img.width / fw));
          const selector = '#anim-grid canvas[data-quality="' + quality + '"]';
          const canvases = document.querySelectorAll(selector);
          canvases.forEach((canvas) => {
            const seqName = canvas.dataset.seq;
            const queue = this.buildCompositeQueue(anim, seqName);
            if (queue.length === 0) return;
            const scale = Math.max(1, Math.min(3, Math.floor(160 / Math.max(fw, fh))));
            canvas.width = fw;
            canvas.height = fh;
            canvas.style.width = (fw * scale) + 'px';
            canvas.style.height = (fh * scale) + 'px';
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            const draw = (f) => {
              const sx = (f % cols) * fw;
              const sy = Math.floor(f / cols) * fh;
              ctx.clearRect(0, 0, fw, fh);
              ctx.drawImage(img, sx, sy, fw, fh, 0, 0, fw, fh);
            };
            let queueIdx = 0;
            let lastSwap = 0;
            let holdUntil = 0;
            draw(queue[0].frame);
            queueIdx = 1;
            const tick = (t) => {
              if (holdUntil) {
                if (t < holdUntil) {
                  const idH = requestAnimationFrame(tick);
                  if (this._animTimers) this._animTimers.push(idH);
                  return;
                }
                holdUntil = 0;
                queueIdx = 0;
                draw(queue[0].frame);
                queueIdx = 1;
                lastSwap = t;
                const id0 = requestAnimationFrame(tick);
                if (this._animTimers) this._animTimers.push(id0);
                return;
              }
              if (!lastSwap) lastSwap = t;
              if (queueIdx < queue.length) {
                const prevDur = queue[queueIdx - 1].duration / DISPLAY_FPS_SCALE;
                if (t - lastSwap >= prevDur) {
                  lastSwap = t;
                  draw(queue[queueIdx].frame);
                  queueIdx++;
                }
              } else {
                holdUntil = t + RESTART_HOLD_MS;
              }
              const id = requestAnimationFrame(tick);
              if (this._animTimers) this._animTimers.push(id);
            };
            const startId = requestAnimationFrame(tick);
            if (!this._animTimers) this._animTimers = [];
            this._animTimers.push(startId);
          });
        };

        if (runtimeUrl) {
          const img = new Image();
          img.onload = () => animateOnImage(img, 'runtime');
          img.src = runtimeUrl;
        }
        if (hiqUrl) {
          const imgHiq = new Image();
          imgHiq.onload = () => animateOnImage(imgHiq, 'hiq');
          imgHiq.src = hiqUrl;
        }
      }
      buildFullQueue(anim) {
        // One continuous loop over EVERY frame of the sheet, in playable order:
        // idle → move → attack → hit → death (then any extra sequences). Each
        // frame holds for its own sequence's fps so the combined clip reads as
        // the unit's whole animation set on a seamless loop.
        const queue = [];
        const seqs = (anim && anim.sequences) || {};
        const ORDER = ['idle', 'move', 'attack', 'hit', 'death'];
        const names = Object.keys(seqs);
        const ordered = ORDER.filter((n) => seqs[n]).concat(names.filter((n) => !ORDER.includes(n)));
        for (const n of ordered) {
          const seq = seqs[n];
          if (!seq || !Array.isArray(seq.frames)) continue;
          const dur = 1000 / Math.max(1, seq.fps || 8);
          for (const f of seq.frames) queue.push({ frame: f, duration: dur });
        }
        return queue;
      }
      _drawGalleryFrame(p, qi) {
        const f = p.queue[qi].frame;
        const sx = (f % p.cols) * p.fw;
        const sy = Math.floor(f / p.cols) * p.fh;
        p.ctx.clearRect(0, 0, p.fw, p.fh);
        p.ctx.drawImage(p.img, sx, sy, p.fw, p.fh, 0, 0, p.fw, p.fh);
      }
      _ensureGalleryTicker(scale, gen) {
        if (gen !== this._viewGen) return; // view was torn down mid-load
        if (this._galleryTicking) return;
        this._galleryTicking = true;
        const tick = (t) => {
          if (!this._galleryTicking || gen !== this._viewGen) return;
          for (const p of this._galleryPlayers) {
            if (!p.lastSwap) p.lastSwap = t;
            const prev = p.queue[(p.idx - 1 + p.queue.length) % p.queue.length];
            if (t - p.lastSwap >= prev.duration / scale) {
              p.lastSwap = t;
              this._drawGalleryFrame(p, p.idx);
              p.idx = (p.idx + 1) % p.queue.length;
            }
          }
          this._galleryRaf = requestAnimationFrame(tick);
        };
        this._galleryRaf = requestAnimationFrame(tick);
      }
      startGalleryPlayback(specs) {
        // All overview canvases share ONE rAF loop — 47 self-scheduling loops
        // would thrash; a single ticker advancing each player is far cheaper.
        // showAssetIndexDirect() called stopAnimations() first, so capture the
        // post-teardown token: late onloads from a PRIOR view see a newer token
        // (set by the next stopAnimations) and abort instead of resurrecting.
        this._galleryPlayers = [];
        const gen = this._viewGen;
        const GALLERY_FPS_SCALE = 0.9; // a hair under native so motion reads
        const content = document.getElementById('content');
        for (const spec of specs) {
          let anim;
          try { anim = JSON.parse(spec.subject.animationText); } catch (_) { continue; }
          const queue = this.buildFullQueue(anim);
          if (!queue.length) continue;
          const fw = anim.frameSize?.width || 64;
          const fh = anim.frameSize?.height || 64;
          const canvas = content.querySelector('canvas[data-anim-for="' + spec.id + '"]');
          if (!canvas) continue;
          const img = new Image();
          img.onload = () => {
            if (gen !== this._viewGen) return; // navigated away while decoding
            const cols = Math.max(1, Math.floor(img.width / fw));
            canvas.width = fw;
            canvas.height = fh;
            const ctx = canvas.getContext('2d');
            const player = { ctx, img, queue, fw, fh, cols, idx: 0, lastSwap: 0 };
            this._drawGalleryFrame(player, 0);
            player.idx = queue.length > 1 ? 1 : 0;
            this._galleryPlayers.push(player);
            this._ensureGalleryTicker(GALLERY_FPS_SCALE, gen);
          };
          img.src = spec.subject.spriteDataUrl;
        }
      }
      async showDiagram(id) {
        if (!id) return;
        this.pushHistory('diagrams', id);
        await this.showDiagramDirect(id);
      }
      async showDiagramDirect(id) {
        if (!id) return;
        this.currentId = id;
        this.cleanupDescription();
        this.markActive('data-diagram-id', id);
        const raw = PAYLOAD.diagrams[id];
        if (!raw) return;
        const fm = parseFrontmatter(raw);
        document.getElementById('title').textContent = fm.meta.title || id;
        document.getElementById('subtitle').textContent = 'docs/architecture/diagrams/' + id + '.md';
        const link = document.getElementById('source-link');
        link.href = 'diagrams/' + id + '.md';
        link.style.display = 'inline-block';
        link.textContent = id + '.md';

        const merMatch = fm.body.match(/\`\`\`mermaid\\n([\\s\\S]*?)\\n\`\`\`/);
        const mermaidCode = merMatch ? merMatch[1] : '';
        const preMd = merMatch ? fm.body.slice(0, merMatch.index).trim() : fm.body.trim();
        const postMd = merMatch ? fm.body.slice(merMatch.index + merMatch[0].length).trim() : '';

        const content = document.getElementById('content');
        content.classList.remove('has-mockup');
        content.innerHTML = '';
        this.scale = 1;
        this.panX = 0;
        this.panY = 0;

        const layout = document.createElement('div');
        layout.className = 'diagram-layout';

        if (preMd) {
          const preDiv = document.createElement('div');
          preDiv.className = 'md-rendered diagram-pre';
          preDiv.innerHTML = mdToHtml(preMd);
          layout.appendChild(preDiv);
        }

        if (mermaidCode) {
          const viewport = document.createElement('div');
          viewport.className = 'diagram-viewport';
          viewport.innerHTML = '<div class="mermaid-host" id="mermaid-host"><div class="mermaid-box"><div id="mermaid-container">Rendering...</div></div></div>';
          layout.appendChild(viewport);
        }

        if (postMd) {
          const postDiv = document.createElement('div');
          postDiv.className = 'md-rendered diagram-post';
          postDiv.innerHTML = mdToHtml(postMd);
          layout.appendChild(postDiv);
        }

        content.appendChild(layout);
        this.attachInternalLinks(content);

        if (!mermaidCode || !window.mermaidLib) return;
        try {
          this.renderCount++;
          const result = await window.mermaidLib.render('mer-' + this.renderCount, mermaidCode);
          document.getElementById('mermaid-container').innerHTML = result.svg;
          requestAnimationFrame(() => requestAnimationFrame(() => this.zoomFit()));
        } catch (e) {
          document.getElementById('mermaid-container').innerHTML =
            '<div class="empty" style="color:#d32f2f">Render error: ' + escHtml(e.message) + '</div>';
        }
      }
      cleanupDescription() {
        // Legacy: older diagram view inserted .mermaid-description outside .content.
        document.querySelectorAll('.mermaid-description').forEach((d) => d.remove());
      }
      findScreen(id) {
        return PAYLOAD.screens.find((screen) => screen.id === id);
      }
      showScreen(id) {
        if (!id) return;
        this.pushHistory('screens', id);
        this.showScreenDirect(id);
      }
      showScreenDirect(id) {
        if (!id) return;
        this.currentId = id;
        this.cleanupDescription();
        this.markActive('data-screen-id', id);
        const screen = this.findScreen(id);
        if (!screen) return;
        document.getElementById('title').textContent = String(screen.order).padStart(2, '0') + '. ' + screen.title;
        document.getElementById('subtitle').textContent = screen.mockupPath + ' + ' + screen.specPath + ' + ' + screen.interactionsPath + ' + ' + screen.dataContractsPath + ' + ' + screen.architecturePath;
        this.renderScreen();
      }
      renderScreen() {
        const screen = this.findScreen(this.currentId);
        if (!screen) return;
        const content = document.getElementById('content');
        const link = document.getElementById('source-link');
        link.style.display = 'inline-block';

        if (this.screenTab === 'mockup') {
          link.href = screen.mockupHref;
          link.textContent = 'mockup.html';
          content.classList.add('has-mockup');
          this.scale = 1;
          this.panX = 0;
          this.panY = 0;
          content.innerHTML = '<iframe class="mockup-iframe" id="mockup-iframe" srcdoc="' + escAttr(screen.mockupHtml) + '"></iframe>';
          setTimeout(() => this.zoomFit(), 60);
          return;
        }

        content.classList.remove('has-mockup');
        if (this.screenTab === 'spec') {
          link.href = screen.specHref;
          link.textContent = 'spec.md';
          content.innerHTML = '<div class="md-rendered">' + mdToHtml(screen.specMd) + '</div>';
          this.attachInternalLinks(content);
          return;
        }

        if (this.screenTab === 'interactions') {
          link.href = screen.interactionsHref;
          link.textContent = 'interactions.md';
          content.innerHTML = '<div class="md-rendered">' + mdToHtml(screen.interactionsMd) + '</div>';
          this.attachInternalLinks(content);
          return;
        }

        if (this.screenTab === 'data-contracts') {
          link.href = screen.dataContractsHref;
          link.textContent = 'data-contracts.md';
          content.innerHTML = '<div class="md-rendered">' + mdToHtml(screen.dataContractsMd) + '</div>';
          this.attachInternalLinks(content);
          return;
        }

        link.href = screen.architectureHref;
        link.textContent = 'architecture.md';
        this.renderScreenArchitecture(screen);
      }
      async renderMarkdownWithMermaid(markdown, emptyMessage) {
        const content = document.getElementById('content');
        const diagrams = [];
        const body = String(markdown).replace(/\`\`\`mermaid\\n([\\s\\S]*?)\\n\`\`\`/g, (match, code) => {
          const idx = diagrams.length;
          diagrams.push(code);
          return 'MERMAID_DIAGRAM_' + idx;
        });

        let html = mdToHtml(body);
        const ids = diagrams.map((_, idx) => 'screen-diagram-' + this.renderCount + '-' + idx);
        ids.forEach((id, idx) => {
          const diagramHtml = '<div class="screen-diagram" id="' + id + '">Rendering diagram...</div>';
          html = html.replace('<p>MERMAID_DIAGRAM_' + idx + '</p>', diagramHtml);
          html = html.replace('MERMAID_DIAGRAM_' + idx, diagramHtml);
        });
        content.innerHTML = '<div class="md-rendered">' + html + '</div>';
        this.attachInternalLinks(content);

        if (diagrams.length === 0 || !window.mermaidLib) {
          if (diagrams.length === 0) {
            content.innerHTML = '<div class="md-rendered">' + mdToHtml(markdown) + '<div class="empty">' + escHtml(emptyMessage) + '</div></div>';
            this.attachInternalLinks(content);
          }
          return;
        }

        for (let i = 0; i < diagrams.length; i++) {
          this.renderCount++;
          const target = document.getElementById(ids[i]);
          if (!target) continue;
          try {
            const result = await window.mermaidLib.render('screen-mer-' + this.renderCount, diagrams[i]);
            target.innerHTML = result.svg;
          } catch (e) {
            target.innerHTML = '<div class="empty" style="color:#d32f2f">Render error: ' + escHtml(e.message) + '</div>';
          }
        }
      }
      async renderScreenArchitecture(screen) {
        await this.renderMarkdownWithMermaid(screen.architectureMd, 'No screen diagrams');
      }
      attachPanZoom() {
        const content = document.getElementById('content');
        content.addEventListener('mousedown', (e) => {
          if (this.mode === 'docs') return;
          if (this.mode === 'tasks') return;
          if (this.mode === 'assets') return;
          if (this.mode === 'screens' && this.screenTab !== 'mockup') return;
          if (this.mode === 'diagrams' && !e.target.closest('.diagram-viewport')) return;
          const target = this.mode === 'diagrams'
            ? document.getElementById('mermaid-host')
            : document.getElementById('mockup-iframe');
          if (!target) return;
          this.dragging = true;
          this.startX = e.clientX - this.panX;
          this.startY = e.clientY - this.panY;
          if (target.classList) target.classList.add('grabbing');
          e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
          if (!this.dragging) return;
          this.panX = e.clientX - this.startX;
          this.panY = e.clientY - this.startY;
          this.applyTransform();
        });
        window.addEventListener('mouseup', () => {
          this.dragging = false;
          document.querySelectorAll('.grabbing').forEach((el) => el.classList.remove('grabbing'));
        });
        content.addEventListener('wheel', (e) => {
          if (this.mode === 'docs') return;
          if (this.mode === 'tasks') return;
          if (this.mode === 'assets') return;
          if (this.mode === 'screens' && this.screenTab !== 'mockup') return;
          if (this.mode === 'diagrams' && !e.target.closest('.diagram-viewport')) return;
          e.preventDefault();
          const delta = e.deltaY < 0 ? 1.15 : 0.87;
          this.scale = Math.max(0.2, Math.min(5, this.scale * delta));
          this.applyTransform();
        }, { passive: false });
      }
      currentPanTarget() {
        if (this.mode === 'diagrams') return document.getElementById('mermaid-host');
        if (this.mode === 'screens' && this.screenTab === 'mockup') return document.getElementById('mockup-iframe');
        return null;
      }
      applyTransform() {
        const target = this.currentPanTarget();
        if (!target) return;
        target.style.transform = 'translate(' + this.panX + 'px, ' + this.panY + 'px) scale(' + this.scale + ')';
        document.getElementById('zoom-info').textContent = Math.round(this.scale * 100) + '%';
      }
      zoomViewport() {
        if (this.mode === 'diagrams') {
          const vp = document.querySelector('.diagram-viewport');
          if (vp) return vp;
        }
        return document.getElementById('content');
      }
      zoomFit() {
        const target = this.currentPanTarget();
        const viewport = this.zoomViewport();
        if (!target || !viewport) return;
        target.style.transform = '';
        let w;
        let h;
        if (this.mode === 'screens') {
          w = Number(target.getAttribute('width')) || 800;
          h = Number(target.getAttribute('height')) || 600;
        } else {
          const r = target.querySelector('svg')?.getBoundingClientRect() || target.getBoundingClientRect();
          w = r.width;
          h = r.height;
        }
        if (!w || !h) return;
        const padding = 40;
        this.scale = Math.min((viewport.clientWidth - padding) / w, (viewport.clientHeight - padding) / h, 1.5);
        this.panX = 0;
        this.panY = 0;
        this.applyTransform();
      }
      zoom100() {
        this.scale = 1;
        this.panX = 0;
        this.panY = 0;
        this.applyTransform();
      }
      zoomFill() {
        const target = this.currentPanTarget();
        const viewport = this.zoomViewport();
        if (!target || !viewport) return;
        target.style.transform = '';
        let w;
        let h;
        if (this.mode === 'screens') {
          w = Number(target.getAttribute('width')) || 800;
          h = Number(target.getAttribute('height')) || 600;
        } else {
          const r = target.querySelector('svg')?.getBoundingClientRect() || target.getBoundingClientRect();
          w = r.width;
          h = r.height;
        }
        if (!w || !h) return;
        this.scale = Math.max(viewport.clientWidth / w, viewport.clientHeight / h);
        this.panX = 0;
        this.panY = 0;
        this.applyTransform();
      }
    }

    const app = new App();
    window.app = app;
    window.addEventListener('DOMContentLoaded', () => app.init());
  </script>
</body>
</html>
`;

async function main() {
  console.log("Building Heroes Reforged Architecture Wiki...");

  const docs = await readArchitectureDocs();
  const docOrder = orderedDocList(docs);
  console.log("  Loaded " + docOrder.length + " architecture docs");

  const { index: diagramsIndex, diagrams } = await readDiagrams();
  console.log("  Loaded " + Object.keys(diagrams).length + " general diagrams");

  const screens = await readScreenPackages();
  console.log("  Loaded " + screens.length + " UI screen packages");

  const screensIndex = await readScreenIndex(screens);
  console.log("  Loaded " + screensIndex.categories.length + " UI screen groups");

  const { tasks, tasksIndex } = await readTasks();
  console.log("  Loaded " + Object.keys(tasks).length + " task files in " + tasksIndex.categories.length + " modules");

  const jsonFiles = await readJsonFiles();
  console.log("  Loaded " + Object.keys(jsonFiles).length + " JSON files for in-wiki viewer");

  const sourceFiles = await readSourceFiles();
  console.log("  Loaded " + Object.keys(sourceFiles).length + " source files (TS/JS/MJS) for in-wiki viewer");

  const unitRoster = await readUnitRoster();
  console.log("  Loaded unit roster: " + unitRoster.byStem.size + " creature(s) from " + repoRelative(DELIVERABLES));

  const assetPacks = await readAssetPacks(unitRoster);
  const totalSubjects = assetPacks.reduce((n, p) => n + p.subjects.length, 0);
  const totalGroups = assetPacks.reduce((n, p) => n + (p.unitGroups ? p.unitGroups.length : 0), 0);
  console.log("  Loaded " + assetPacks.length + " asset pack(s) with " + totalSubjects + " subjects in " + totalGroups + " unit group(s)");

  // Asset-gen pipeline overview (renders in the Assets tab → "Asset-gen
  // pipeline" left-nav entry). Single source of truth — same .md is
  // linked from SKILL.md so AI agents can read it on demand without
  // bloating the skill load. Wiki embeds the rendered markdown +
  // mermaid SVGs; SKILL.md keeps just a pointer.
  const assetPipelineDocPath = join(REPO_ROOT, "docs/planning/asset-gen-pipeline-overview.md");
  let assetPipelineDoc = "";
  try {
    const raw = await readFile(assetPipelineDocPath, "utf8");
    // Rewrite the doc's relative links to be relative to docs/architecture/
    // (where the wiki HTML output lives). Same treatment all other ingested
    // markdown gets — without it, the mdToHtml inline-link handler can't
    // match script paths against PAYLOAD.sourceFiles to produce code-modal
    // links.
    assetPipelineDoc = rewriteRelativeLinks(raw, repoRelative(assetPipelineDocPath));
  } catch (_err) {
    console.warn("  WARN: missing " + repoRelative(assetPipelineDocPath) + " (pipeline tab will be empty)");
  }

  const html = buildHtml({ docs, docOrder, diagramsIndex, diagrams, screens, screensIndex, tasks, tasksIndex, jsonFiles, sourceFiles, assetPacks, assetPipelineDoc });
  await writeFile(OUTPUT, html, "utf8");

  const stats = await stat(OUTPUT);
  const sizeKb = (stats.size / 1024).toFixed(1);
  console.log("Built: " + repoRelative(OUTPUT) + " (" + sizeKb + " KB)");
}

main().catch((err) => {
  console.error("Build failed:", err.message);
  process.exit(1);
});
