import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot, pathExists, readUtf8, dateTimeStamp, defaultDebugDir } from "./lib/repo-utils.mjs";
import { magickAvailable, identifyDimensions, trimBbox, silhouetteArea, bodyExtent } from "./lib/magick-bbox.mjs";
import {
  extractAlphaBuffer,
  sliceCellAlphas,
  evaluateGroup,
} from "./lib/animation-eval.mjs";
import {
  runQcLoop,
  autoDecide,
  DEFAULT_MAX_QC_RETRIES,
} from "./lib/qc-loop.mjs";
import {
  buildSheetEvalPrompt,
  parseSheetEvalResponse,
  evalSheetWithCodex,
  heuristicSheetActions,
  buildAnimationFlowPrompt,
  parseAnimationFlowResponse,
} from "./lib/sheet-vision.mjs";

function sanitizeForPath(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, "_");
}

const MANIFEST_REL = "docs/planning/mvp-asset-deliverables.json";
const LEDGER_REL = "docs/planning/mvp-asset-progress.json";
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const ATLAS_PAGE_MAX_PX = 4096;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZERO_HASH = "0".repeat(64);

function packRootCandidates() {
  const override = process.env.ASSETS_PACK_ROOT;
  if (override) return [override];
  return [
    path.join(repoRoot, "resources/packs"),
    path.join(repoRoot, "content-schema/examples/packs"),
  ];
}

function parsePngHeader(buffer) {
  if (buffer.length < 26) return null;
  for (let i = 0; i < 8; i += 1) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return null;
  }
  if (buffer.readUInt32BE(8) !== 13) return null;
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const bitDepth = buffer[24];
  const colorType = buffer[25];
  return {
    format: "PNG",
    width,
    height,
    bitDepth,
    colorType,
    hasAlpha: colorType === 4 || colorType === 6,
  };
}

function parseWebpHeader(buffer) {
  if (buffer.length < 30) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buffer.toString("ascii", 8, 12) !== "WEBP") return null;
  const fourCC = buffer.toString("ascii", 12, 16);
  if (fourCC === "VP8X") {
    const flags = buffer[20];
    const widthM1 = buffer.readUIntLE(24, 3);
    const heightM1 = buffer.readUIntLE(27, 3);
    return { format: "WebP/VP8X", width: widthM1 + 1, height: heightM1 + 1, hasAlpha: (flags & 0x10) !== 0 };
  }
  if (fourCC === "VP8L") {
    const b0 = buffer[21];
    const b1 = buffer[22];
    const b2 = buffer[23];
    const b3 = buffer[24];
    const widthM1 = (((b1 & 0x3f) << 8) | b0) & 0x3fff;
    const heightM1 = (((b3 & 0x0f) << 10) | (b2 << 2) | (b1 >> 6)) & 0x3fff;
    return { format: "WebP/VP8L", width: widthM1 + 1, height: heightM1 + 1, hasAlpha: (b3 & 0x10) !== 0 };
  }
  if (fourCC === "VP8 ") {
    return { format: "WebP/VP8", width: null, height: null, hasAlpha: false };
  }
  return { format: "WebP/unknown", width: null, height: null, hasAlpha: null };
}

function parseDimString(s) {
  if (typeof s !== "string") return null;
  const m = s.match(/(\d+)\s*x\s*(\d+)/);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

function expectedFileDimensions(role, asset) {
  if (!role) return null;
  // Per-asset `_cell_dim` override (humanoid 96x96, dragon 192x144, etc.)
  // rescales the sheet proportionally — same grid (cols × rows), just
  // resized cells. Validator must honor the override or it'll reject
  // every overridden asset for "dims don't match role default".
  const roleCell = parseDimString(role.dim_px);
  const roleSheet = parseDimString(role.sheet_dim_px);
  const overrideCell = asset?._cell_dim ? parseDimString(asset._cell_dim) : null;
  const resolvedCell = overrideCell ?? roleCell;
  if (role.uses_animation_template) {
    if (overrideCell && roleCell && roleSheet) {
      const cols = Math.max(1, Math.round(roleSheet.w / roleCell.w));
      const rows = Math.max(1, Math.round(roleSheet.h / roleCell.h));
      return { w: cols * overrideCell.w, h: rows * overrideCell.h };
    }
    return roleSheet ?? resolvedCell;
  }
  return resolvedCell;
}

async function resolveAssetFilePath(asset) {
  for (const root of packRootCandidates()) {
    const candidate = path.join(root, asset._pack, asset.path);
    if (await pathExists(candidate)) return { filePath: candidate, found: true };
  }
  const first = packRootCandidates()[0];
  return { filePath: path.join(first, asset._pack, asset.path), found: false };
}

async function validateAsset(asset, manifest) {
  const sg = manifest.style_guide ?? {};
  const role = sg.roles?.[asset._role];
  const errors = [];
  const warnings = [];
  const info = [];

  const { filePath, found } = await resolveAssetFilePath(asset);
  const rel = path.relative(repoRoot, filePath);
  info.push(`path: ${rel}`);

  if (!found) {
    return {
      ok: false,
      status: "missing",
      errors: [`file not found at ${rel} (search roots: ${packRootCandidates().map((r) => path.relative(repoRoot, r) || r).join(", ")})`],
      warnings,
      info,
    };
  }

  const stats = await fs.stat(filePath);
  info.push(`size: ${stats.size} bytes`);
  if (stats.size > MAX_ASSET_BYTES) {
    errors.push(`size ${stats.size} > 32 MB cap (asset-loading.md)`);
  }
  if (stats.size === 0) {
    errors.push("file is empty");
    return { ok: false, status: "invalid", errors, warnings, info };
  }

  const fileBuffer = await fs.readFile(filePath);

  if (asset.path.endsWith(".json")) {
    try {
      JSON.parse(fileBuffer.toString("utf8"));
      info.push("JSON: valid syntax");
    } catch (e) {
      errors.push(`invalid JSON: ${e.message}`);
    }
    return finalize(asset, fileBuffer, errors, warnings, info);
  }

  const isImageKind = ["image", "sprite", "atlas", "tile"].includes(asset.kind);
  const isAudioKind = ["audio", "audio-bank", "sound", "music", "ambient"].includes(asset.kind);

  if (isAudioKind && (asset.path.endsWith(".ogg") || asset.path.endsWith(".mp3"))) {
    const head = fileBuffer.subarray(0, 4);
    const isOgg = head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53;
    const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
    const isMp3Sync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    if (asset.path.endsWith(".ogg")) {
      if (!isOgg) errors.push("expected OGG (OggS magic) but file does not start with OggS");
      else info.push("OGG: magic bytes OK");
    } else if (asset.path.endsWith(".mp3")) {
      if (!(isId3 || isMp3Sync)) errors.push("expected MP3 (ID3 or sync) but file does not match");
      else info.push("MP3: magic bytes OK");
    }
    return finalize(asset, fileBuffer, errors, warnings, info);
  }

  if (!isImageKind) {
    info.push(`(no per-kind validation rules for kind=${asset.kind})`);
    return finalize(asset, fileBuffer, errors, warnings, info);
  }

  const header = fileBuffer.subarray(0, 64);
  let meta = null;
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    meta = parsePngHeader(header);
    if (!asset.path.endsWith(".png")) {
      errors.push(`PNG content but path extension is not .png`);
    }
  } else if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") {
    meta = parseWebpHeader(header);
    if (!asset.path.endsWith(".webp")) {
      errors.push(`WebP content but path extension is not .webp`);
    }
  } else {
    errors.push("not a PNG or WebP (magic bytes mismatch)");
    return finalize(asset, fileBuffer, errors, warnings, info);
  }

  if (!meta) {
    warnings.push("could not parse image header");
    return finalize(asset, fileBuffer, errors, warnings, info);
  }
  info.push(`format: ${meta.format}`);
  if (meta.width != null) info.push(`dimensions: ${meta.width}x${meta.height}`);

  if (meta.width != null && (meta.width > ATLAS_PAGE_MAX_PX || meta.height > ATLAS_PAGE_MAX_PX)) {
    errors.push(`dimensions ${meta.width}x${meta.height} exceed atlas page max ${ATLAS_PAGE_MAX_PX}x${ATLAS_PAGE_MAX_PX}`);
  }

  const expected = expectedFileDimensions(role, asset);
  if (expected && meta.width != null) {
    if (meta.width !== expected.w || meta.height !== expected.h) {
      const label = role?.uses_animation_template ? "sheet" : "image";
      errors.push(`${label} dimensions ${meta.width}x${meta.height} do not match expected ${expected.w}x${expected.h} for role ${asset._role}`);
    } else {
      info.push(`dimensions match role ${asset._role}`);
    }
  }

  if (role && meta.hasAlpha != null) {
    if (role.transparent_bg === true && !meta.hasAlpha) {
      errors.push(`role ${asset._role} requires alpha channel (transparent_bg=true) but image has no alpha (colorType=${meta.colorType ?? "?"})`);
    }
    if (role.transparent_bg === false && meta.hasAlpha) {
      warnings.push(`role ${asset._role} marks transparent_bg=false (no alpha expected) but image has an alpha channel`);
    }
  }

  // Uniform-downscale invariant for :hiq sprite masters. The runtime
  // sprite is produced by Lanczos-downscaling the hi-Q sheet, so the
  // hi-Q cell dims MUST be an integer multiple of the runtime cell
  // dims with the SAME factor on both axes. Asymmetric ratios (e.g.
  // 192×192 hi-Q ↔ 128×96 runtime, ×0.667 horizontal vs ×0.5 vertical)
  // visibly distort the character — caught the 2026-05-22 ash_hound
  // vertical-squash regression where the wolf came out 25 % shorter.
  if (typeof asset.id === "string" && asset.id.endsWith(":hiq")) {
    const runtimeId = asset.id.slice(0, -":hiq".length);
    const all = flattenAssets(manifest);
    const runtimeAsset = all.find((a) => a.id === runtimeId);
    if (!runtimeAsset) {
      warnings.push(`hi-Q asset ${asset.id} has no matching runtime asset at id ${runtimeId}`);
    } else {
      const hiqDim = parseDimString(asset._cell_dim);
      const rtDim = parseDimString(runtimeAsset._cell_dim);
      if (!hiqDim || !rtDim) {
        warnings.push(`uniform-downscale check skipped: missing _cell_dim on ${!hiqDim ? asset.id : runtimeAsset.id}`);
      } else if (
        hiqDim.w % rtDim.w !== 0
        || hiqDim.h % rtDim.h !== 0
        || hiqDim.w / rtDim.w !== hiqDim.h / rtDim.h
      ) {
        errors.push(
          `non-uniform downscale: hi-Q _cell_dim ${hiqDim.w}x${hiqDim.h} ↔ runtime _cell_dim ${rtDim.w}x${rtDim.h} gives ratios ×${(hiqDim.w / rtDim.w).toFixed(3)} horizontal and ×${(hiqDim.h / rtDim.h).toFixed(3)} vertical; both axes must scale by the same integer factor`,
        );
      }
    }
  }

  return finalize(asset, fileBuffer, errors, warnings, info);
}

function finalize(asset, fileBuffer, errors, warnings, info) {
  const actualSha = createHash("sha256").update(fileBuffer).digest("hex");
  info.push(`sha256: ${actualSha.slice(0, 16)}…`);
  if (asset.sha256 === actualSha) {
    info.push("sha256 matches manifest");
  } else if (!asset.sha256 || asset.sha256 === ZERO_HASH) {
    warnings.push("manifest sha256 is a placeholder; run `npm run generate:asset-index` to refresh");
  } else {
    warnings.push(`manifest sha256 (${asset.sha256.slice(0, 16)}…) does not match file; run \`npm run generate:asset-index\` to refresh`);
  }
  const ok = errors.length === 0;
  const status = !ok ? "invalid" : warnings.length > 0 ? "warned" : "valid";
  return { ok, status, errors, warnings, info };
}

function statusIcon(status) {
  if (status === "valid") return "OK";
  if (status === "warned") return "WARN";
  if (status === "missing") return "MISS";
  return "FAIL";
}

function parsePixelOffset(s) {
  if (typeof s !== "string") return null;
  const m = s.match(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

function buildAnimsetJson(spriteAsset, pattern, cellSize) {
  const animsetId = spriteAsset.id.replace(/:sprite$/, ":animset");
  const slug = spriteAsset.id.split(":")[1];
  const sequences = {};
  for (const seq of pattern.sequences ?? []) {
    sequences[seq.name] = {
      frames: seq.frames,
      fps: seq.fps,
      loop: Boolean(seq.loop),
      events: (seq.events ?? []).map((e) => ({
        frame: e.frame,
        kind: e.kind,
        ref: typeof e.ref === "string" ? e.ref.replace(/<entity>/g, slug) : e.ref,
      })),
    };
  }
  return {
    $schema: "heroes-reforged/animation.schema.json",
    schemaVersion: 1,
    id: animsetId,
    kind: "unit",
    spriteSheetAssetId: spriteAsset.id,
    frameSize: { width: cellSize.w, height: cellSize.h },
    anchor: { x: 0.5, y: 0.99 },
    sequences,
  };
}

// Parse `--groups=1=path1,2=path2,3=path3,4=path4` into an ordered list of
// { groupName, file } pairs. Group keys can be either ordinal (1..4) — in
// which case they're mapped to the painted-cells `group` field by first-
// seen order — or the group names themselves (e.g. `idle=path1,combat=path2`).
function parseGroupsArg(arg, orderedGroupNames) {
  const entries = String(arg).split(",").map((s) => s.trim()).filter(Boolean);
  const byOrdinal = new Map();
  const byName = new Map();
  for (const e of entries) {
    const eq = e.indexOf("=");
    if (eq <= 0) throw new Error(`bad --groups entry "${e}" (expected key=path)`);
    const key = e.slice(0, eq).trim();
    const value = e.slice(eq + 1).trim();
    if (!value) throw new Error(`bad --groups entry "${e}" (empty path)`);
    if (/^\d+$/.test(key)) {
      const ord = Number(key);
      if (ord < 1 || ord > orderedGroupNames.length) {
        throw new Error(`--groups ordinal ${ord} out of range 1..${orderedGroupNames.length}`);
      }
      byOrdinal.set(ord, value);
    } else {
      if (!orderedGroupNames.includes(key)) {
        throw new Error(`--groups name "${key}" not in painted_cells groups (${orderedGroupNames.join(", ")})`);
      }
      byName.set(key, value);
    }
  }
  const resolved = orderedGroupNames.map((name, i) => {
    const ord = i + 1;
    const file = byOrdinal.get(ord) ?? byName.get(name);
    if (!file) throw new Error(`--groups missing path for group ${ord} (${name})`);
    return { groupName: name, file };
  });
  return resolved;
}

async function cmdAssembleGroups({ asset, manifest, all, sg, flags, groupsArg }) {
  const role = sg.roles?.[asset._role];
  const hiqAssetId = `${asset.id}:hiq`;
  const hiqAsset = all.find((a) => a.id === hiqAssetId);
  if (!hiqAsset) {
    process.stderr.write(`--groups requires a sibling hi-Q manifest entry at id "${hiqAssetId}". Add it under the same pack with _role=creature-sprite-hiq.\n`);
    process.exit(1);
  }
  const hiqRole = sg.roles?.[hiqAsset._role];
  if (!hiqRole?.uses_animation_template) {
    process.stderr.write(`Hi-Q asset ${hiqAssetId} role ${hiqAsset._role} doesn't use the animation template.\n`);
    process.exit(1);
  }

  const budget = asset._frame_budget ?? "target";
  if (budget !== "minimum") {
    process.stderr.write(`--groups currently supports _frame_budget=minimum only (got "${budget}").\n`);
    process.exit(1);
  }
  const pattern = sg.animation_template?.minimum_viable_pattern;
  if (!pattern?.painted_cells?.length) {
    process.stderr.write("manifest.style_guide.animation_template.minimum_viable_pattern.painted_cells not found\n");
    process.exit(1);
  }

  // Collect unique group names in order of first appearance, then partition cells.
  const orderedGroupNames = [];
  const cellsByGroup = new Map();
  for (const c of pattern.painted_cells) {
    const g = c.group;
    if (!g) {
      process.stderr.write(`painted cell index ${c.index} is missing the "group" field; cannot use --groups mode.\n`);
      process.exit(1);
    }
    if (!cellsByGroup.has(g)) {
      orderedGroupNames.push(g);
      cellsByGroup.set(g, []);
    }
    cellsByGroup.get(g).push(c);
  }
  if (orderedGroupNames.length === 0) {
    process.stderr.write("painted_cells has no `group` annotations; cannot use --groups mode.\n");
    process.exit(1);
  }

  let groupResolutions;
  try {
    groupResolutions = parseGroupsArg(groupsArg, orderedGroupNames);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }

  // Auto-emit a validate-group-bbox debug bundle on every --groups
  // assembly so operators have inspectable per-cell measurements
  // (bbox heights, intra-group spread, cross-group spread) AND
  // visual overlays without remembering to invoke the validator
  // separately. Bundle lands under .tmp/debug/assets-assemble-groups/
  // <asset-id>-<isoTimestamp>/. Validation FAILURES are reported but
  // do NOT block assembly here — the assembler is downstream of the
  // QC loop in the codex driver; gating happens there. Operators
  // running `assets:assemble` directly still get the bundle for
  // post-mortem inspection.
  //
  // Toggle off with --no-debug-bundle for CI / batch runs that
  // don't want .tmp/ pollution.
  if (!flags["no-debug-bundle"]) {
    const stripsArg = groupResolutions
      .map(({ groupName, file }) => {
        const abs = path.isAbsolute(file) ? file : path.join(repoRoot, file);
        return `${groupName}=${abs}`;
      })
      .join(",");
    // Co-locate the debug bundle next to the source strips when they
    // live under .tmp/ (typical unit-driven flow). Falls back to
    // .tmp/debug/assets-assemble-groups/ for ad-hoc / non-.tmp inputs.
    const firstStripAbs = path.isAbsolute(groupResolutions[0].file)
      ? groupResolutions[0].file
      : path.join(repoRoot, groupResolutions[0].file);
    const validatorDebugDir = defaultDebugDir(
      firstStripAbs,
      "assets-assemble-groups",
      asset.id,
    );
    const validatorArgs = [
      path.join(repoRoot, "scripts", "validate-group-bbox.mjs"),
      `--groups=${stripsArg}`,
      `--debug-dir=${validatorDebugDir}`,
      "--debug-on-pass",
      `--label=${sanitizeForPath(asset.id)}`,
    ];
    const vRes = spawnSync(process.execPath, validatorArgs, { encoding: "utf8" });
    const rel = path.relative(repoRoot, validatorDebugDir) || validatorDebugDir;
    if (vRes.status === 0) {
      process.stdout.write(`[group-bbox] validation passed; debug bundle: ${rel}\n`);
    } else {
      process.stdout.write(`[group-bbox] validation FLAGGED issues (assembly proceeds anyway); debug bundle: ${rel}\n`);
      if (vRes.stderr) process.stdout.write(vRes.stderr);
    }
  }

  // Hi-Q cell dim resolution. Precedence: --cell-size flag > hiqAsset._cell_dim > hiq role default.
  // The runtime cell dim must be derived from the runtime asset (so the downscale lands on the right size).
  const hiqRoleCell = parseDimString(hiqRole.dim_px) ?? { w: 256, h: 192 };
  const hiqRoleSheet = parseDimString(hiqRole.sheet_dim_px) ?? { w: 1536, h: 960 };
  const roleCell = parseDimString(role.dim_px) ?? { w: 128, h: 96 };
  const roleSheet = parseDimString(role.sheet_dim_px) ?? { w: 768, h: 480 };
  let hiqCell = hiqRoleCell;
  let hiqCellSource = "hi-q role default";
  if (hiqAsset._cell_dim) {
    const parsed = parseDimString(hiqAsset._cell_dim);
    if (parsed) {
      hiqCell = parsed;
      hiqCellSource = `hi-q manifest _cell_dim (${hiqAsset._cell_dim})`;
    }
  }
  if (flags["cell-size"]) {
    const parsed = parseDimString(flags["cell-size"]);
    if (parsed) {
      hiqCell = parsed;
      hiqCellSource = `--cell-size flag (${flags["cell-size"]})`;
    } else {
      process.stderr.write(`invalid --cell-size: ${flags["cell-size"]} (expected WxH)\n`);
      process.exit(2);
    }
  }
  let runtimeCell = roleCell;
  if (asset._cell_dim) {
    const parsed = parseDimString(asset._cell_dim);
    if (parsed) runtimeCell = parsed;
  }

  // Grid dimensions are inherited from the runtime role's sheet/cell ratio.
  // Both hi-q and runtime sheets use the same (cols × rows) grid; only the cell scale differs.
  const gridCols = Math.max(1, Math.round(roleSheet.w / roleCell.w));
  const gridRows = Math.max(1, Math.round(roleSheet.h / roleCell.h));
  // hiqSheet / runtimeSheet / specs are recomputed after Pass 1.5
  // (responsive resize) if hiqCell changes. The initial values use the
  // manifest's _cell_dim (or role default); the responsive block may
  // grow them based on measured per-cell bboxes.
  let hiqSheet = { w: gridCols * hiqCell.w, h: gridRows * hiqCell.h };
  let runtimeSheet = { w: gridCols * runtimeCell.w, h: gridRows * runtimeCell.h };
  let hiqSheetSpec = `${hiqSheet.w}x${hiqSheet.h}`;
  let hiqCellSpec = `${hiqCell.w}x${hiqCell.h}`;
  process.stdout.write(`hi-Q cell: ${hiqCellSpec} from ${hiqCellSource}; hi-Q sheet: ${hiqSheetSpec} (${gridCols}x${gridRows} grid)\n`);
  process.stdout.write(`runtime cell: ${runtimeCell.w}x${runtimeCell.h}; runtime sheet: ${runtimeSheet.w}x${runtimeSheet.h}\n`);

  // Reproject painted_cells offsets into hi-Q coordinates. (col, row)
  // are derived from the role-default cell dim — they're a positional
  // grid coordinate, not a pixel offset, so they survive a responsive
  // resize unchanged. Pixel offsets are recomputed if hiqCell grows.
  const cells = [];
  for (const c of pattern.painted_cells) {
    const rawOffset = parsePixelOffset(c.pixel_offset);
    if (!rawOffset) {
      process.stderr.write(`cell ${c.index} has unparseable pixel_offset: ${c.pixel_offset}\n`);
      process.exit(1);
    }
    const col = Math.round(rawOffset.x / roleCell.w);
    const row = Math.round(rawOffset.y / roleCell.h);
    const offset = { x: col * hiqCell.w, y: row * hiqCell.h };
    cells.push({ index: c.index, col, row, offset, group: c.group });
  }
  const cellByIndex = new Map(cells.map((c) => [c.index, c]));

  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }

  const hiqTarget = await (async () => {
    const { filePath } = await resolveAssetFilePath(hiqAsset);
    return filePath;
  })();
  const runtimeTarget = await (async () => {
    if (flags.out) return path.isAbsolute(flags.out) ? flags.out : path.join(repoRoot, flags.out);
    const { filePath } = await resolveAssetFilePath(asset);
    return filePath;
  })();
  await fs.mkdir(path.dirname(hiqTarget), { recursive: true });
  await fs.mkdir(path.dirname(runtimeTarget), { recursive: true });

  // Per-cell normalization replaces the prior MAX-anchor shared-scale
  // step. Each painted cell is trimmed to its tight bbox and resized
  // independently so its bbox max-axis equals
  // `min(hiqCell.w, hiqCell.h) * target_fill` (default DEFAULT_CELL_FILL,
  // aspect ratio preserved per cell). Outcome: every cell in the final
  // sheet renders at a consistent pose scale regardless of how the AI
  // sized its source pose.
  //
  // Per-cell settings are layered. Resolution precedence (later wins):
  //   1. DEFAULT_CELL_FILL (0.92) / DEFAULT_CELL_PADDING (0).
  //   2. Shared template — `style_guide.animation_template.…painted_cells[i]`
  //      `target_fill` and `cell_padding_px` set globally for all
  //      creatures using the minimum-viable pattern.
  //   3. Per-asset overrides — `asset._painted_cells_overrides[i]`
  //      `target_fill` / `cell_padding_px` / `direction` set by
  //      `assets:override-cell` for THIS sprite only. Per-asset wins
  //      over template.
  // `direction` is an QC-only hint (used by `assets:eval-animation`
  // and the QC loop); it does not change assembly.
  const DEFAULT_CELL_FILL = 0.92;
  const DEFAULT_CELL_PADDING = 0;
  // Alpha-floor percentage applied to the source slice BEFORE trim.
  // 35% kills both chroma-tinted frame outlines (~26-30% alpha after
  // chroma-key) AND faint halos (~5-15% alpha). The previous 20%
  // floor preserved frame outlines as visible rectangular borders
  // around bottom-row cells in the assembled sheet (observed
  // 2026-05-25 on ash-hound). Operators can tune via
  // `--alpha-floor-pct=<N>` for noisy / clean chroma-key inputs.
  const DEFAULT_ALPHA_FLOOR_PCT = 35;
  const alphaFloorPct = flags["alpha-floor-pct"] !== undefined
    ? Number.parseInt(flags["alpha-floor-pct"], 10)
    : DEFAULT_ALPHA_FLOOR_PCT;
  if (!Number.isFinite(alphaFloorPct) || alphaFloorPct < 0 || alphaFloorPct > 95) {
    process.stderr.write(`--alpha-floor-pct must be in [0, 95] (got ${flags["alpha-floor-pct"]})\n`);
    process.exit(2);
  }
  const alphaFloorSpec = `${alphaFloorPct}%,100%`;
  const perAssetOverrides = (asset._painted_cells_overrides && typeof asset._painted_cells_overrides === "object")
    ? asset._painted_cells_overrides
    : {};
  function resolveCellSetting(cellIndex, field, defaultValue, validator) {
    const tpl = pattern.painted_cells.find((c) => c.index === cellIndex);
    const tplValue = tpl ? tpl[field] : undefined;
    const ovr = perAssetOverrides[String(cellIndex)] ?? perAssetOverrides[cellIndex];
    const ovrValue = ovr ? ovr[field] : undefined;
    for (const v of [ovrValue, tplValue]) {
      if (v !== undefined && validator(v)) return v;
    }
    return defaultValue;
  }
  const cellTargetFill = new Map();
  const cellPadding = new Map();
  for (const c of pattern.painted_cells) {
    cellTargetFill.set(
      c.index,
      // Upper bound 1.5 (raised from 1.0) lets the QC loop pin an
      // enlarged target_fill for under-sized cells. Under fixed-cell
      // assembly the south-extent will crop anything overflowing the
      // 96-px box; --responsive-cell expands the cell to accommodate.
      resolveCellSetting(c.index, "target_fill", DEFAULT_CELL_FILL, (v) => typeof v === "number" && v > 0 && v <= 1.5),
    );
    cellPadding.set(
      c.index,
      resolveCellSetting(c.index, "cell_padding_px", DEFAULT_CELL_PADDING, (v) => Number.isInteger(v) && v >= 0),
    );
  }

  const aspectWarnings = [];
  const clipWarnings = [];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-groups-"));
  try {
    const stripJobs = groupResolutions.map(({ groupName, file }) => ({
      label: groupName,
      file,
      cells: cellsByGroup.get(groupName),
    }));

    // Pass 1: identify + source-side clip detection (diagnostic only;
    // assembly itself no longer depends on a per-strip vertical trim).
    for (const job of stripJobs) {
      const stripPath = path.isAbsolute(job.file) ? job.file : path.join(repoRoot, job.file);
      if (!(await pathExists(stripPath))) {
        process.stderr.write(`group "${job.label}" file not found: ${stripPath}\n`);
        process.exit(1);
      }
      job.stripPath = stripPath;
      job.stripW = 0;
      job.stripH = 0;

      const id = spawnSync("magick", ["identify", "-format", "%w %h", stripPath], { encoding: "utf8" });
      if (id.status === 0) {
        const parts = id.stdout.trim().split(/\s+/).map(Number);
        if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
          job.stripW = parts[0];
          job.stripH = parts[1];
          const ar = parts[0] / parts[1];
          const expected = job.cells.length;
          // Expected ~3.0:1 for a 3-pose strip (1086x362 in the simple
          // layout). Tolerance ±0.4 (2.6..3.4). Pre-2026-05-22 nested-zones
          // strips were 1086x724 with ~1.5:1; the simple-layout strip is
          // half the height so the aspect ratio doubled.
          const expectedAr = expected;
          const tolerance = Math.max(0.4, expectedAr * 0.2);
          const idealAr = expectedAr * (LAYOUT_CELL_W / LAYOUT_STRIP_H);
          if (Math.abs(ar - idealAr) > tolerance) {
            aspectWarnings.push(
              `group "${job.label}" aspect ratio ${ar.toFixed(2)} (${parts[0]}x${parts[1]}); expected ~${idealAr.toFixed(2)}:1 for ${expected} poses across a ${expected}-cell strip. Pose cells may be misaligned during slice.`,
            );
          }
        }
      }

      if (job.stripW > 0 && job.stripH > 0) {
        const cw = Math.floor(job.stripW / job.cells.length);
        for (let i = 0; i < job.cells.length; i += 1) {
          const xOff = i * cw;
          const probe = spawnSync(
            "magick",
            [job.stripPath, "-crop", `${cw}x${job.stripH}+${xOff}+0`, "+repage", "-format", "%@", "info:"],
            { encoding: "utf8" },
          );
          if (probe.status !== 0) continue;
          const cm = probe.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
          if (!cm) continue;
          const ww = Number(cm[1]);
          const wh = Number(cm[2]);
          const cx = Number(cm[3]);
          if (ww <= 0 || wh <= 0) {
            clipWarnings.push(
              `cell ${job.cells[i].index}: content ${cw}px wide, padLeft=0px padRight=0px (character touched the cell boundary)`,
            );
            continue;
          }
          const padL = cx;
          const padR = cw - cx - ww;
          if (padL <= 1 || padR <= 1) {
            clipWarnings.push(
              `cell ${job.cells[i].index}: content ${ww}px wide, padLeft=${padL}px padRight=${padR}px (character touched the cell boundary)`,
            );
          }
        }
      }
    }

    // Pass 1.5 (responsive-cell mode only): measure the post-alpha-floor
    // bbox of every cell, project what its scaled size would be in the
    // CURRENT hi-Q cell, and grow hiqCell + runtimeCell if any cell's
    // scaled bbox would otherwise overflow (or be cropped by) the
    // south-extent at the current dim. Cells round up to the nearest
    // 16 px to keep the sheet alignment-friendly.
    //
    // The measurement uses the SAME magick pipeline the assembler will
    // use on its actual slice — crop → alpha-floor at 20% → trim — so
    // the bbox we measure here is what the resize step will see.
    //
    // Without --responsive-cell this block is a no-op; assembly proceeds
    // at the manifest's _cell_dim and any cell whose target_fill > 1.0
    // gets cropped by the south-extent (warning emitted).
    if (flags["responsive-cell"]) {
      const ROUND_TO = 16;
      // CRITICAL: project against the ROLE DEFAULT hi-Q cell, NOT the
      // current (possibly grown) `hiqCell`. Without this anchor the
      // grow is non-idempotent: each assemble call sees the previous
      // grown cell, projects a bigger bbox against it (because target_
      // fill scales with cellMin), and grows further. Anchoring on the
      // role default makes growth converge: e.g. tf=1.06 + role 192
      // always projects to 204 hi-Q → runtime cell of 112 — stable
      // across calls.
      //
      // The result: responsive-cell sizes the cell to fit the
      // POSE-AT-DESIRED-FILL relative to the role default, then locks
      // in. Subsequent assemble calls observe the same projection and
      // don't grow further.
      const baseHiQCellMin = Math.min(hiqRoleCell.w, hiqRoleCell.h);
      let needW = hiqRoleCell.w;
      let needH = hiqRoleCell.h;
      for (const job of stripJobs) {
        if (job.stripW <= 0 || job.stripH <= 0) continue;
        const cw = Math.floor(job.stripW / job.cells.length);
        for (let i = 0; i < job.cells.length; i += 1) {
          const cellSpec = job.cells[i];
          const xOff = i * cw;
          // Measure post-floor bbox: crop the slice, apply the same 20%
          // alpha-floor the assembler uses, ask magick for the page
          // geometry post-trim. Format %@ → "WxH+x+y".
          const probe = spawnSync(
            "magick",
            [
              job.stripPath,
              "-crop", `${cw}x${job.stripH}+${xOff}+0`, "+repage",
              "-channel", "A", "-level", alphaFloorSpec, "+channel",
              "-background", "none", "-trim", "+repage",
              "-format", "%w %h", "info:",
            ],
            { encoding: "utf8" },
          );
          if (probe.status !== 0) continue;
          const parts = probe.stdout.trim().split(/\s+/).map(Number);
          if (parts.length !== 2 || !(parts[0] > 0) || !(parts[1] > 0)) continue;
          const bboxW = parts[0];
          const bboxH = parts[1];
          const tf = cellTargetFill.get(cellSpec.index) ?? DEFAULT_CELL_FILL;
          const pad = cellPadding.get(cellSpec.index) ?? DEFAULT_CELL_PADDING;
          // Project against ROLE DEFAULT, not current cell — stable.
          const usableMin = Math.max(1, baseHiQCellMin - 2 * pad);
          const targetMax = Math.max(1, usableMin * tf);
          const scale = targetMax / Math.max(bboxW, bboxH);
          const projW = Math.ceil(bboxW * scale) + 2 * pad;
          const projH = Math.ceil(bboxH * scale) + 2 * pad;
          if (projW > needW) needW = projW;
          if (projH > needH) needH = projH;
        }
      }
      // Round to a multiple of 16 first, then derive hi-Q as 2× runtime.
      // Non-square cells ARE valid — the hi-Q ↔ runtime uniform-downscale
      // invariant only requires SAME integer ratio on both axes (e.g.
      // runtime 112×96 + hi-Q 224×192 → ratios 2, 2 = valid).
      //
      // 2026-05-26 v3: cells can grow non-uniformly so a wide pose
      // extends horizontally without disturbing height-fit for tall peers.
      // Bidirectional: SHRINK as well as grow. The cell is sized to fit
      // the current set of projected bboxes (anchored on role default),
      // with the ROLE DEFAULT cell as the FLOOR (never go smaller than
      // the role default). Bidirectional response means lowering a
      // per-cell target_fill on the next assemble call actually shrinks
      // the cell back — without this, cells ratchet up monotonically
      // and operators can't undo accidental over-bumps.
      const projectedRuntimeW = Math.ceil(needW / 2 / ROUND_TO) * ROUND_TO;
      const projectedRuntimeH = Math.ceil(needH / 2 / ROUND_TO) * ROUND_TO;
      const responsiveRuntimeW = Math.max(roleCell.w, projectedRuntimeW);
      const responsiveRuntimeH = Math.max(roleCell.h, projectedRuntimeH);
      const responsiveW = responsiveRuntimeW * 2;
      const responsiveH = responsiveRuntimeH * 2;
      if (responsiveW !== hiqCell.w || responsiveH !== hiqCell.h) {
        hiqCell = { w: responsiveW, h: responsiveH };
        runtimeCell = { w: responsiveRuntimeW, h: responsiveRuntimeH };
        // Recompute every derived value that depends on hiqCell /
        // runtimeCell. cells[].offset uses (col, row) from the
        // role-default grid; pixel offsets are simply col * new_cell_w.
        hiqSheet = { w: gridCols * hiqCell.w, h: gridRows * hiqCell.h };
        runtimeSheet = { w: gridCols * runtimeCell.w, h: gridRows * runtimeCell.h };
        hiqSheetSpec = `${hiqSheet.w}x${hiqSheet.h}`;
        hiqCellSpec = `${hiqCell.w}x${hiqCell.h}`;
        for (const c of cells) {
          c.offset = { x: c.col * hiqCell.w, y: c.row * hiqCell.h };
        }
        process.stdout.write(`[responsive-cell] grew hi-Q cell to ${hiqCell.w}x${hiqCell.h} (runtime ${runtimeCell.w}x${runtimeCell.h}); sheet ${hiqSheetSpec}\n`);
      } else {
        process.stdout.write(`[responsive-cell] no expansion needed; current cell ${hiqCell.w}x${hiqCell.h} fits every projected bbox\n`);
      }
    }

    // Pass 2: per-cell slice → trim → max-axis-fit normalize → frame.
    // Each cell is independent — no shared-scale across groups, no
    // shared-scale across cells within a group. The single magick
    // chain does: crop the strip slice → trim transparent padding →
    // Lanczos-resize so the LONGER of (bbox.w, bbox.h) equals
    // target_fill × min(hiqCell.w, hiqCell.h) → extent to the hi-Q
    // cell box, anchored to south gravity so the character's feet
    // sit on the cell baseline.
    //
    // Max-axis fit (vs. the prior height-only normalize) keeps the
    // wolf's longest-extent consistent across poses: a leaping wolf
    // (wide bbox) scales by width, a rearing wolf (tall bbox) scales
    // by height — the wolf body remains the same intrinsic size
    // across frames, which is what an animation actually needs for
    // smoothness. With height-only normalize, wide poses ended up
    // visually smaller than tall ones (bbox height matched, but the
    // wolf inside that bbox was less prominent for wider poses).
    for (const job of stripJobs) {
      if (job.stripW <= 0 || job.stripH <= 0) {
        process.stderr.write(`group "${job.label}" strip dimensions unknown — magick identify failed earlier\n`);
        process.exit(1);
      }
      const cw = Math.floor(job.stripW / job.cells.length);
      for (let i = 0; i < job.cells.length; i += 1) {
        const cellSpec = job.cells[i];
        const xOff = i * cw;
        const tf = cellTargetFill.get(cellSpec.index) ?? DEFAULT_CELL_FILL;
        const padding = cellPadding.get(cellSpec.index) ?? DEFAULT_CELL_PADDING;
        // Per-cell padding shrinks the available cell box on both axes
        // before applying target_fill. min ensures targetMax is at
        // least 1px even if padding > cell-min/2.
        //
        // 2026-05-26 v3: When --responsive-cell is active, the cell may
        // have grown beyond the role default. The scale target_max is
        // anchored on the ROLE DEFAULT cellMin (same anchor used in the
        // pass-1.5 responsive projection). This keeps tf > 1 from
        // re-scaling characters bigger every time the cell grows — the
        // grown cell PROVIDES the extra space (= padding around the
        // character at its desired enlargement), it doesn't re-amplify
        // the character. Without --responsive-cell, falls back to the
        // current cell dim (legacy behavior).
        const scaleAnchorMin = flags["responsive-cell"]
          ? Math.min(hiqRoleCell.w, hiqRoleCell.h)
          : Math.min(hiqCell.w, hiqCell.h);
        const usableMin = Math.max(1, scaleAnchorMin - 2 * padding);
        const targetMax = Math.max(1, Math.round(usableMin * tf));
        const framed = path.join(tmpDir, `cell-${job.label}-${i}.png`);
        // Alpha-floor on the source slice BEFORE trim+resize. Solves
        // two problems at once:
        //   (1) Chroma-tinted frame residue: the upstream chroma-key
        //       leaves frame lines around alpha 12-17 / 255 in the
        //       original strips. The floor wipes them so they don't
        //       become visible borders in the final sheet.
        //   (2) Faint wolf-edge halos (alpha 10-50 / 255) that the
        //       chroma-key didn't fully kill. If we don't strip these,
        //       trim picks them up and the bbox extends well past the
        //       wolf's actual silhouette. The subsequent Lanczos
        //       resize then blends the halo into sub-1-alpha edge
        //       pixels that round to zero, leaving an inset of empty
        //       pixels inside the resized canvas — so max-axis fit
        //       fails to scale the actual wolf to the target.
        //
        // 20% threshold is the safe range: it kills halos up to alpha
        // ~50 / 255 while preserving the wolf body (alpha 200-255 at
        // body, 100-200 at strong edges). Applied BEFORE Lanczos so
        // the resize creates its own clean anti-aliasing on a tight,
        // halo-free silhouette. Lower thresholds (8-15%) leave halos
        // that distort the trim bbox; higher thresholds (>40%) start
        // to over-erode the wolf's anti-aliased edges.
        // 2026-05-26 v4: optional body-center anchoring (default ON when
        // --responsive-cell is set). Standard south-extent centers the
        // BBOX horizontally — but a pose with an extended sword has a
        // wider bbox whose center is shifted vs the body. Across an
        // animation cycle, bbox-width variance (e.g. idle frame 0
        // width=66 vs frame 1 width=70) makes the BODY appear to wobble
        // horizontally by half the width-delta even though the body
        // itself is stable. Anchor on body-bbox center instead so the
        // character's torso is at a fixed cell-x across frames.
        const useBodyAnchor = flags["body-anchor"] !== false
          && (flags["body-anchor"] === true || flags["responsive-cell"]);
        if (!useBodyAnchor) {
          // Legacy single-chain path: trim → resize → south-extent.
          const r = spawnSync(
            "magick",
            [
              job.stripPath,
              "-crop", `${cw}x${job.stripH}+${xOff}+0`, "+repage",
              "-channel", "A", "-level", alphaFloorSpec, "+channel",
              "-background", "none", "-trim", "+repage",
              "-filter", "Lanczos", "-resize", `${targetMax}x${targetMax}`,
              "-gravity", "south", "-extent", hiqCellSpec,
              framed,
            ],
            { encoding: "utf8" },
          );
          if (r.status !== 0) {
            process.stderr.write(`magick cell ${job.label}-${i} (index ${cellSpec.index}) normalize+frame failed: ${r.stderr || r.stdout}\n`);
            process.exit(1);
          }
        } else {
          // Body-anchor path: prescale → measure body-bbox → composite
          // onto cell canvas at offset that puts body-center at cell.w/2.
          const prescalePath = path.join(tmpDir, `prescale-${job.label}-${i}.png`);
          const r1 = spawnSync(
            "magick",
            [
              job.stripPath,
              "-crop", `${cw}x${job.stripH}+${xOff}+0`, "+repage",
              "-channel", "A", "-level", alphaFloorSpec, "+channel",
              "-background", "none", "-trim", "+repage",
              "-filter", "Lanczos", "-resize", `${targetMax}x${targetMax}`,
              prescalePath,
            ],
            { encoding: "utf8" },
          );
          if (r1.status !== 0) {
            process.stderr.write(`magick cell ${job.label}-${i} (index ${cellSpec.index}) prescale failed: ${r1.stderr || r1.stdout}\n`);
            process.exit(1);
          }
          // Measure body-bbox of the prescaled cell. Erosion radius
          // scales with cell size: 2 px on hi-Q (192+), 1 px on tiny.
          const prescaleErosion = Math.max(1, Math.round(Math.min(hiqCell.w, hiqCell.h) / 96));
          const body = bodyExtent(prescalePath, null, {
            alphaThresholdPct: 50, erosionRadius: prescaleErosion,
          });
          const prescaleDims = identifyDimensions(prescalePath);
          const prescaleW = prescaleDims?.w ?? targetMax;
          let bodyCenterX = prescaleW / 2;
          if (body && body.w > 0) {
            bodyCenterX = body.x + body.w / 2;
          }
          // Compute the shift needed so the body-center lands at the
          // canvas south-center anchor (cell.w/2). South gravity places
          // the prescale's center at canvas.w/2 with +0+0 — i.e. the
          // prescale image's center.x sits at the south-center. So the
          // body offset RELATIVE to the prescale's center is what we
          // need to cancel out by shifting the composite.
          //   bodyOffsetInPrescale = bodyCenterX - prescaleW/2
          //   If body is right of prescale center (offset > 0), shift
          //   composite LEFT by that amount → magick "-N+0".
          //   If body is left  of prescale center (offset < 0), shift
          //   composite RIGHT by |offset| → magick "+|N|+0".
          // Either case: geometry-X = -bodyOffsetInPrescale (signed).
          const bodyOffsetInPrescale = Math.round(bodyCenterX - prescaleW / 2);
          const geomX = -bodyOffsetInPrescale; // negate so positive geomX = right
          const geomSign = geomX >= 0 ? "+" : "";
          const r2 = spawnSync(
            "magick",
            [
              "-size", hiqCellSpec, "xc:none",
              prescalePath,
              "-gravity", "south",
              "-geometry", `${geomSign}${geomX}+0`,
              "-composite",
              framed,
            ],
            { encoding: "utf8" },
          );
          if (r2.status !== 0) {
            process.stderr.write(`magick cell ${job.label}-${i} (index ${cellSpec.index}) body-anchor composite failed: ${r2.stderr || r2.stdout}\n`);
            process.exit(1);
          }
        }
        cellByIndex.get(cellSpec.index).resized = framed;
      }
    }

    // Hi-Q composite. No alpha-floor here — it would erode the wolf's
    // Lanczos-softened edges (the resize step creates new alpha
    // gradients). Frame-residue cleanup happens upstream in the
    // per-cell magick chain, before the trim.
    const compositeArgs = ["-size", hiqSheetSpec, "xc:none"];
    for (const c of cells) {
      compositeArgs.push(c.resized, "-geometry", `+${c.offset.x}+${c.offset.y}`, "-composite");
    }
    compositeArgs.push("-define", "png:color-type=6", "-alpha", "on", `PNG32:${hiqTarget}`);
    const compR = spawnSync("magick", compositeArgs, { encoding: "utf8" });
    if (compR.status !== 0) {
      process.stderr.write(`magick hi-Q composite failed: ${compR.stderr || compR.stdout}\n`);
      process.exit(1);
    }

    // Runtime downscale.
    const dsR = spawnSync(
      "magick",
      [
        hiqTarget,
        "-filter", "Lanczos",
        "-resize", `${runtimeSheet.w}x${runtimeSheet.h}`,
        "-define", "png:color-type=6",
        "-alpha", "on",
        `PNG32:${runtimeTarget}`,
      ],
      { encoding: "utf8" },
    );
    if (dsR.status !== 0) {
      process.stderr.write(`magick runtime downscale failed: ${dsR.stderr || dsR.stdout}\n`);
      process.exit(1);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  if (aspectWarnings.length > 0) {
    const label = flags.strict ? "FAIL" : "WARN";
    process.stdout.write(`\n[${label}] group strip aspect ratio off-target:\n`);
    for (const w of aspectWarnings) process.stdout.write(`   !  ${w}\n`);
    if (flags.strict) process.exit(1);
  }
  if (clipWarnings.length > 0) {
    const label = flags.strict ? "FAIL" : "WARN";
    process.stdout.write(`\n[${label}] slice-clipping detected — the AI's source strip didn't leave enough gutter between poses:\n`);
    for (const w of clipWarnings) process.stdout.write(`   !  ${w}\n`);
    if (flags.strict) process.exit(1);
  }

  const hiqStats = await fs.stat(hiqTarget);
  const rtStats = await fs.stat(runtimeTarget);
  process.stdout.write(`wrote hi-Q sheet: ${path.relative(repoRoot, hiqTarget)} (${hiqStats.size} bytes, ${hiqSheetSpec})\n`);
  process.stdout.write(`wrote runtime sheet: ${path.relative(repoRoot, runtimeTarget)} (${rtStats.size} bytes, ${runtimeSheet.w}x${runtimeSheet.h})\n`);

  // Sync the manifest entries' generation-hint dims (_dim, _cell_dim)
  // when --responsive-cell expanded the cell. These fields are GENERATION
  // HINTS (per the manifest's $comment), not runtime contracts; the
  // runtime reads animset.frameSize. Keeping the manifest hints
  // coherent prevents future re-assemblies from regressing to the old
  // dim and avoids "size mismatch" confusion when reading the manifest.
  // Suppress with --no-manifest-sync (for tests or CI runs that don't
  // want manifest churn).
  if (flags["responsive-cell"] && !flags["no-manifest-sync"]) {
    const expectedRuntimeDim = `${runtimeSheet.w}x${runtimeSheet.h}`;
    const expectedRuntimeCell = `${runtimeCell.w}x${runtimeCell.h}`;
    const expectedHiqDim = `${hiqSheet.w}x${hiqSheet.h}`;
    const expectedHiqCell = `${hiqCell.w}x${hiqCell.h}`;
    const needsSync = asset._dim !== expectedRuntimeDim
      || asset._cell_dim !== expectedRuntimeCell
      || hiqAsset._dim !== expectedHiqDim
      || hiqAsset._cell_dim !== expectedHiqCell;
    if (needsSync) {
      const manifestAbs = manifestPath();
      const manifestRaw = await readUtf8(manifestAbs);
      const manifestOnDisk = JSON.parse(manifestRaw);
      for (const pack of manifestOnDisk.packs ?? []) {
        for (const a of pack.assets ?? []) {
          if (a.id === asset.id) {
            a._dim = expectedRuntimeDim;
            a._cell_dim = expectedRuntimeCell;
          } else if (a.id === hiqAsset.id) {
            a._dim = expectedHiqDim;
            a._cell_dim = expectedHiqCell;
          }
        }
      }
      await fs.writeFile(manifestAbs, `${JSON.stringify(manifestOnDisk, null, 2)}\n`, "utf8");
      // Mutate in-memory copies too so downstream validate calls see
      // the new dims (asset/hiqAsset are references into `manifest`).
      asset._dim = expectedRuntimeDim;
      asset._cell_dim = expectedRuntimeCell;
      hiqAsset._dim = expectedHiqDim;
      hiqAsset._cell_dim = expectedHiqCell;
      process.stdout.write(`[responsive-cell] synced manifest: ${asset.id} → ${expectedRuntimeDim} (${expectedRuntimeCell}); ${hiqAsset.id} → ${expectedHiqDim} (${expectedHiqCell})\n`);
    }
  }

  let animsetPath = null;
  if (!flags["no-animset"]) {
    const animsetId = asset.id.replace(/:sprite$/, ":animset");
    const animsetAsset = all.find((a) => a.id === animsetId);
    if (animsetAsset) {
      const animsetJson = buildAnimsetJson(asset, pattern, runtimeCell);
      const { filePath } = await resolveAssetFilePath(animsetAsset);
      const out = flags["animset-out"]
        ? (path.isAbsolute(flags["animset-out"]) ? flags["animset-out"] : path.join(repoRoot, flags["animset-out"]))
        : filePath;
      await fs.mkdir(path.dirname(out), { recursive: true });
      await fs.writeFile(out, `${JSON.stringify(animsetJson, null, 2)}\n`, "utf8");
      animsetPath = out;
      const seqNames = Object.keys(animsetJson.sequences).join(", ");
      process.stdout.write(`wrote animset to ${path.relative(repoRoot, out)} (${seqNames})\n`);
    } else {
      process.stdout.write(`(no animset entry found for ${asset.id}; skipping animset write)\n`);
    }
  }

  if (flags["no-validate"]) return;
  for (const targetAsset of [hiqAsset, asset]) {
    const result = await validateAsset(targetAsset, manifest);
    process.stdout.write(`[${statusIcon(result.status)}] ${targetAsset.id} validation: ${result.status}\n`);
    for (const w of result.warnings) process.stdout.write(`   !  ${w}\n`);
    for (const e of result.errors) process.stdout.write(`   X  ${e}\n`);
    if (result.status === "invalid") process.exit(1);
  }
  if (animsetPath) {
    const animsetId = asset.id.replace(/:sprite$/, ":animset");
    const animsetAsset = all.find((a) => a.id === animsetId);
    if (animsetAsset) {
      const animResult = await validateAsset(animsetAsset, manifest);
      process.stdout.write(`[${statusIcon(animResult.status)}] animset validation: ${animResult.status}\n`);
      for (const w of animResult.warnings) process.stdout.write(`   !  ${w}\n`);
      for (const e of animResult.errors) process.stdout.write(`   X  ${e}\n`);
      if (animResult.status === "invalid") process.exit(1);
    }
  }
}

// Used by --groups aspect-ratio check. Mirrors seed-sprite-template.mjs LAYOUT
// constants (cellW=362, stripH=362 in the simple layout, 2026-05-22); the
// per-strip aspect ratio at 3 cells is 3*362/362 = 3.0. Kept inline so
// scripts/assets.mjs has no dependency on the seeder module.
const LAYOUT_CELL_W = 362;
const LAYOUT_STRIP_H = 362;

async function cmdAssemble({ positional, flags }) {
  const id = positional[0];
  if (!id) {
    process.stderr.write("Usage: assets assemble <sprite-id> (--strip-a=<A.png> --strip-b=<B.png> | --candidates-a=<a1.png,a2.png> --candidates-b=<b1.png,b2.png> | --groups=1=g1.png,2=g2.png,3=g3.png,4=g4.png | --from=<dir>) [--out=<path>] [--no-validate] [--no-animset] [--strict] [--cell-size=WxH] [--cell-mode=heuristic|deterministic] [--contact-sheet=<path>] [--pick-report=<path>] [--ai-rejections=<json>] [--no-debug-bundle]\n");
    process.exit(2);
  }
  if (flags.strip) {
    process.stderr.write("--strip is no longer supported. The minimum tier now uses 12 cells across 2 rows.\n");
    process.stderr.write("Use --strip-a=<strip-A.png> --strip-b=<strip-B.png> (each strip carries 6 of the 12 painted cells), or --from=<dir> with cell-0..cell-11.png.\n");
    process.exit(2);
  }
  let stripA = flags["strip-a"];
  let stripB = flags["strip-b"];
  const fromDir = flags.from;
  const candidatesA = flags["candidates-a"];
  const candidatesB = flags["candidates-b"];
  const groupsArg = flags.groups;
  const haveCandidates = Boolean(candidatesA) || Boolean(candidatesB);
  let haveStrips = Boolean(stripA) || Boolean(stripB);
  const haveGroups = Boolean(groupsArg);
  const haveExclusiveModes = [haveStrips, Boolean(fromDir), haveCandidates, haveGroups].filter(Boolean).length;
  if (haveExclusiveModes === 0) {
    process.stderr.write("Need ONE of: --strip-a=<A.png> --strip-b=<B.png>, --candidates-a=<csv> --candidates-b=<csv>, --groups=1=g1.png,2=g2.png,3=g3.png,4=g4.png, or --from=<dir>.\n");
    process.exit(2);
  }
  if (haveExclusiveModes > 1) {
    process.stderr.write("Use ONE of --strip-a/-b, --candidates-a/-b, --groups, or --from — not multiple.\n");
    process.exit(2);
  }
  if (haveStrips && !(stripA && stripB)) {
    process.stderr.write("Both --strip-a AND --strip-b are required.\n");
    process.exit(2);
  }
  if (haveCandidates && !(candidatesA && candidatesB)) {
    process.stderr.write("Both --candidates-a AND --candidates-b are required.\n");
    process.exit(2);
  }

  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  const asset = all.find((a) => a.id === id);
  if (!asset) {
    process.stderr.write(`Unknown asset id: ${id}\n`);
    process.exit(1);
  }

  const sg = manifest.style_guide ?? {};
  const role = sg.roles?.[asset._role];
  if (!role?.uses_animation_template) {
    process.stderr.write(`Asset ${id} role ${asset._role} doesn't use the animation template — nothing to assemble\n`);
    process.exit(1);
  }

  if (haveGroups) {
    await cmdAssembleGroups({ asset, manifest, all, sg, flags, groupsArg });
    return;
  }

  const budget = asset._frame_budget ?? "target";
  let pattern;
  if (budget === "minimum") {
    pattern = sg.animation_template?.minimum_viable_pattern;
  } else {
    process.stderr.write(`assemble currently supports _frame_budget=minimum only (got "${budget}"). target/polish need per-frame production pipelines (IP-Adapter / LoRA).\n`);
    process.exit(1);
  }
  if (!pattern?.painted_cells?.length) {
    process.stderr.write("manifest.style_guide.animation_template.minimum_viable_pattern.painted_cells not found\n");
    process.exit(1);
  }

  // Cell size resolution — precedence: CLI flag > manifest asset._cell_dim
  // > role default. The CLI flag lets the codex agent pick a size per
  // creature ("a dragon needs 192×144") at runtime. The asset._cell_dim
  // field lets a human author lock a specific size for a known unit.
  // Role default is the fallback when neither is set.
  const roleDim = parseDimString(role.dim_px) ?? { w: 96, h: 96 };
  const roleSheetDim = parseDimString(role.sheet_dim_px) ?? { w: 576, h: 480 };
  let cellSize = roleDim;
  let cellSizeSource = "role default";
  if (asset._cell_dim) {
    const parsed = parseDimString(asset._cell_dim);
    if (parsed) {
      cellSize = parsed;
      cellSizeSource = `manifest asset._cell_dim (${asset._cell_dim})`;
    }
  }
  if (flags["cell-size"]) {
    const parsed = parseDimString(flags["cell-size"]);
    if (parsed) {
      cellSize = parsed;
      cellSizeSource = `--cell-size flag (${flags["cell-size"]})`;
    } else {
      process.stderr.write(`invalid --cell-size: ${flags["cell-size"]} (expected WxH)\n`);
      process.exit(2);
    }
  }
  // Sheet dimensions scale proportionally with cell size: keep the same
  // grid (cols × rows) the role declared, just resize each cell.
  const gridCols = Math.max(1, Math.round(roleSheetDim.w / roleDim.w));
  const gridRows = Math.max(1, Math.round(roleSheetDim.h / roleDim.h));
  const sheetDim = { w: gridCols * cellSize.w, h: gridRows * cellSize.h };
  const sheetSpec = `${sheetDim.w}x${sheetDim.h}`;
  const cellSpec = `${cellSize.w}x${cellSize.h}`;
  process.stdout.write(`cell size: ${cellSpec} from ${cellSizeSource}; sheet: ${sheetSpec} (${gridCols}x${gridRows} grid)\n`);
  // Per-cell fit used only by the --from path (each cell is an independent PNG,
  // so per-cell normalization is the only sensible behavior there).
  const fitOps = [
    "-trim", "+repage",
    "-resize", cellSpec,
    "-background", "none",
    "-gravity", "south",
    "-extent", cellSpec,
  ];
  // Strip-mode framing: paste a pre-scaled column onto the cell canvas anchored
  // at bottom-center without re-trimming or re-resizing. Inter-cell size ratios
  // come from the uniform strip-wide resize done before slicing.
  const frameOps = ["-background", "none", "-gravity", "south", "-extent", cellSpec];
  // Target painted-region height (per strip). The strip's tallest pose reaches
  // this height after the uniform resize, leaving a small top gutter so the
  // composite doesn't bleed into row 0 above when packed into the sheet.
  const stripTargetH = Math.max(1, Math.floor(cellSize.h * 0.92));

  const cellsByStrip = { A: [], B: [] };
  const cells = [];
  for (const c of pattern.painted_cells) {
    const rawOffset = parsePixelOffset(c.pixel_offset);
    if (!rawOffset) {
      process.stderr.write(`cell ${c.index} has unparseable pixel_offset: ${c.pixel_offset}\n`);
      process.exit(1);
    }
    // Painted-cell pixel_offsets in the manifest are expressed in
    // role-default units. Convert to grid (col, row), then re-project into
    // the resolved cell size so per-asset cell-dim overrides land at
    // correct sheet positions.
    const col = Math.round(rawOffset.x / roleDim.w);
    const row = Math.round(rawOffset.y / roleDim.h);
    const offset = { x: col * cellSize.w, y: row * cellSize.h };
    const entry = { index: c.index, offset, strip: c.strip };
    cells.push(entry);
    if (c.strip === "A") cellsByStrip.A.push(entry);
    else if (c.strip === "B") cellsByStrip.B.push(entry);
  }
  if (haveStrips && (cellsByStrip.A.length === 0 || cellsByStrip.B.length === 0)) {
    process.stderr.write("manifest pattern.painted_cells must have a 'strip' field set to \"A\" or \"B\" for each cell when using --strip-a/--strip-b.\n");
    process.exit(1);
  }

  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }

  let target;
  if (flags.out) {
    target = path.isAbsolute(flags.out) ? flags.out : path.join(repoRoot, flags.out);
  } else {
    const { filePath } = await resolveAssetFilePath(asset);
    target = filePath;
  }
  await fs.mkdir(path.dirname(target), { recursive: true });

  const aspectWarnings = [];
  // Clip warnings live at this scope so the strip path can populate them
  // at the source-column level (before the uniform resize obscures tight
  // packing) and the --from path can populate them at the output-cell
  // level after assembly. Either way the same emit block reports them.
  const clipWarnings = [];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "assets-assemble-"));
  try {
    // --candidates mode: run pick-poses on K attempts per strip group to
    // produce 12 final-sized cell PNGs (shared cross-strip height scale +
    // per-cell width-fit for outlier wide poses), then route through the
    // standard --from flow with fitOps disabled. Phase 2 hook:
    // --ai-rejections=<json> excludes specific picks (e.g. AI review
    // flagged a clipped weapon).
    let useNoFitCells = Boolean(flags["no-fit-cells"]);
    let pickerCellsDir = null;
    if (haveCandidates) {
      const pickerOut = path.join(tmpDir, "picked");
      pickerCellsDir = path.join(pickerOut, "cells");
      await fs.mkdir(pickerOut, { recursive: true });
      const cellMode = flags["cell-mode"] || "heuristic";
      if (cellMode !== "heuristic" && cellMode !== "deterministic") {
        process.stderr.write(`invalid --cell-mode: ${cellMode} (expected heuristic|deterministic)\n`);
        process.exit(2);
      }
      const pickerArgs = [
        path.join(repoRoot, "scripts", "pick-poses.mjs"),
        `--strip-a=${candidatesA}`,
        `--strip-b=${candidatesB}`,
        `--cells-per-strip=${cellsByStrip.A.length}`,
        `--cell-size=${cellSize.w}x${cellSize.h}`,
        `--cell-mode=${cellMode}`,
        `--cells-out=${pickerCellsDir}`,
      ];
      if (flags["contact-sheet"]) {
        const cs = flags["contact-sheet"];
        pickerArgs.push(`--contact-sheet=${path.isAbsolute(cs) ? cs : path.join(repoRoot, cs)}`);
      }
      if (flags["pick-report"]) {
        const rep = flags["pick-report"];
        pickerArgs.push(`--report=${path.isAbsolute(rep) ? rep : path.join(repoRoot, rep)}`);
      }
      if (flags["ai-rejections"]) {
        const rej = flags["ai-rejections"];
        pickerArgs.push(`--rejections=${path.isAbsolute(rej) ? rej : path.join(repoRoot, rej)}`);
      }
      const pickR = spawnSync("node", pickerArgs, { encoding: "utf8" });
      process.stdout.write(pickR.stdout || "");
      if (pickR.status !== 0) {
        process.stderr.write(`pick-poses failed: ${pickR.stderr || pickR.stdout}\n`);
        process.exit(1);
      }
      // Route to --from path: cell PNGs are already at final cellSize with
      // per-cell sizing applied; tell the composite step to skip fitOps.
      useNoFitCells = true;
      haveStrips = false;
    }
    const fromDirEffective = pickerCellsDir || fromDir;
    if (haveStrips) {
      const stripJobs = [
        { label: "A", file: stripA, cells: cellsByStrip.A },
        { label: "B", file: stripB, cells: cellsByStrip.B },
      ];

      // Pass 1: identify, source-side clip detection, vertical trim.
      // Captures each strip's trimmed painted-region height so Pass 2 can
      // compute a SHARED scale factor across both strips — preserving
      // cross-strip pose-size relationships (a rearing pose in B and a
      // standing pose in A render at proportionally correct sizes in
      // the final sheet, instead of each strip independently flattening
      // its tallest pose to the cell ceiling).
      for (const job of stripJobs) {
        const stripPath = path.isAbsolute(job.file) ? job.file : path.join(repoRoot, job.file);
        if (!(await pathExists(stripPath))) {
          process.stderr.write(`strip-${job.label} file not found: ${stripPath}\n`);
          process.exit(1);
        }
        job.stripPath = stripPath;

        let stripW = 0;
        let stripH = 0;
        const id = spawnSync("magick", ["identify", "-format", "%w %h", stripPath], { encoding: "utf8" });
        if (id.status === 0) {
          const parts = id.stdout.trim().split(/\s+/).map(Number);
          if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
            stripW = parts[0];
            stripH = parts[1];
            const ar = parts[0] / parts[1];
            const expected = job.cells.length;
            const tolerance = 0.5;
            if (Math.abs(ar - 3.0) > tolerance) {
              aspectWarnings.push(
                `strip-${job.label} aspect ratio ${ar.toFixed(2)} (${parts[0]}x${parts[1]}); expected ~3:1 for ${expected} poses across a 3:1 strip. Pose cells may be misaligned during slice.`,
              );
            }
          }
        }

        if (stripW > 0 && stripH > 0) {
          const cw = Math.floor(stripW / job.cells.length);
          for (let i = 0; i < job.cells.length; i += 1) {
            const xOff = i * cw;
            const probe = spawnSync(
              "magick",
              [stripPath, "-crop", `${cw}x${stripH}+${xOff}+0`, "+repage", "-format", "%@", "info:"],
              { encoding: "utf8" },
            );
            if (probe.status !== 0) continue;
            const cm = probe.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
            if (!cm) continue;
            const ww = Number(cm[1]);
            const wh = Number(cm[2]);
            const cx = Number(cm[3]);
            if (ww <= 0 || wh <= 0) {
              clipWarnings.push(
                `cell ${job.cells[i].index}: content ${cw}px wide, padLeft=0px padRight=0px (character touched the cell boundary — AI packed too tight in the source strip)`,
              );
              continue;
            }
            const padL = cx;
            const padR = cw - cx - ww;
            if (padL <= 1 || padR <= 1) {
              clipWarnings.push(
                `cell ${job.cells[i].index}: content ${ww}px wide, padLeft=${padL}px padRight=${padR}px (character touched the cell boundary — AI packed too tight in the source strip)`,
              );
            }
          }
        }

        job.verticallyTrimmed = stripPath;
        job.trimmedH = stripH;
        job.trimmedW = stripW; // vertical trim keeps width; record for width constraint
        const bboxR = spawnSync(
          "magick",
          [stripPath, "-background", "none", "-format", "%@", "info:"],
          { encoding: "utf8" },
        );
        if (bboxR.status === 0 && stripW > 0) {
          const bboxMatch = bboxR.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
          if (bboxMatch) {
            const bboxH = Number(bboxMatch[2]);
            const bboxY = Number(bboxMatch[4]);
            if (bboxH > 0) {
              const vTrimmed = path.join(tmpDir, `strip-${job.label}-vtrim.png`);
              const vR = spawnSync(
                "magick",
                [stripPath, "-crop", `${stripW}x${bboxH}+0+${bboxY}`, "+repage", vTrimmed],
                { encoding: "utf8" },
              );
              if (vR.status === 0) {
                job.verticallyTrimmed = vTrimmed;
                job.trimmedH = bboxH;
              }
            }
          }
        }
      }

      // Compute shared scale. The strip-mode path only has 2 trimmedH
      // values (one per strip), so MEDIAN doesn't help here — the right
      // proxy is MIN. If one strip's vertical trim spans the full strip
      // (contour-detection failure on a single bad cell extending the
      // bbox vertically), using MAX would scale every pose down by the
      // ratio of the bad-strip height to the good-strip height. MIN
      // anchors to the well-trimmed strip; the per-cell framing's
      // `-resize cellSpec>` clips any cell that overflows. Same outlier-
      // robustness intent as the picker's median anchor (line 593 of
      // pick-poses.mjs).
      const sharedTrimmedH = Math.min(...stripJobs.map((j) => j.trimmedH || 1));
      const sharedScale = stripTargetH / sharedTrimmedH;

      // Pass 2: per strip — uniform resize with the SHARED scale, then
      // slice into N equal columns, then frame each slice onto a 96x96
      // cell anchored bottom-center.
      for (const job of stripJobs) {
        const targetH = Math.max(1, Math.round(job.trimmedH * sharedScale));
        const uniformStrip = path.join(tmpDir, `strip-${job.label}-uniform.png`);
        const uniR = spawnSync(
          "magick",
          [job.verticallyTrimmed, "-resize", `x${targetH}`, uniformStrip],
          { encoding: "utf8" },
        );
        if (uniR.status !== 0) {
          process.stderr.write(`magick strip-${job.label} uniform resize failed: ${uniR.stderr || uniR.stdout}\n`);
          process.exit(1);
        }

        const sliceR = spawnSync(
          "magick",
          [uniformStrip, "-crop", `${job.cells.length}x1@`, "+repage", path.join(tmpDir, `cell-raw-${job.label}-%d.png`)],
          { encoding: "utf8" },
        );
        if (sliceR.status !== 0) {
          process.stderr.write(`magick strip-${job.label} slice failed: ${sliceR.stderr || sliceR.stdout}\n`);
          process.exit(1);
        }

        for (let i = 0; i < job.cells.length; i += 1) {
          const sliced = path.join(tmpDir, `cell-raw-${job.label}-${i}.png`);
          if (!(await pathExists(sliced))) {
            process.stderr.write(`magick produced no slice at ${sliced} (input strip aspect ratio may be too thin)\n`);
            process.exit(1);
          }
          const framed = path.join(tmpDir, `cell-${job.label}-${i}.png`);
          const frR = spawnSync("magick", [sliced, ...frameOps, framed], { encoding: "utf8" });
          if (frR.status !== 0) {
            process.stderr.write(`magick cell ${job.label}-${i} framing failed: ${frR.stderr || frR.stdout}\n`);
            process.exit(1);
          }
          job.cells[i].resized = framed;
        }
      }
    } else {
      // --from path: each cell is its own input PNG. When `useNoFitCells`
      // is true (pick-poses output, OR --no-fit-cells on a manual --from
      // invocation), the cells are already at final cellSize with their
      // content correctly placed — use frameOps (background + extent
      // only) so we don't re-trim/re-resize them. Otherwise use fitOps
      // which per-cell trims and rescales to fill cellSize.
      const fromRootAbs = path.isAbsolute(fromDirEffective) ? fromDirEffective : path.join(repoRoot, fromDirEffective);
      const opsForCell = useNoFitCells ? frameOps : fitOps;
      for (const c of cells) {
        const src = path.join(fromRootAbs, `cell-${c.index}.png`);
        if (!(await pathExists(src))) {
          process.stderr.write(`missing cell file: ${src}\n`);
          process.exit(1);
        }
        const resized = path.join(tmpDir, `cell-${c.index}-${cellSize.w}.png`);
        const r = spawnSync("magick", [src, ...opsForCell, resized], { encoding: "utf8" });
        if (r.status !== 0) {
          process.stderr.write(`magick resize failed for cell ${c.index}: ${r.stderr || r.stdout}\n`);
          process.exit(1);
        }
        c.resized = resized;
      }
    }

    const args = ["-size", sheetSpec, "xc:none"];
    for (const c of cells) {
      args.push(c.resized, "-geometry", `+${c.offset.x}+${c.offset.y}`, "-composite");
    }
    args.push("-define", "png:color-type=6", "-alpha", "on", `PNG32:${target}`);

    const r = spawnSync("magick", args, { encoding: "utf8" });
    if (r.status !== 0) {
      process.stderr.write(`magick composite failed: ${r.stderr || r.stdout}\n`);
      process.exit(1);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  if (aspectWarnings.length > 0) {
    const label = flags.strict ? "FAIL" : "WARN";
    process.stdout.write(`\n[${label}] strip aspect ratio off-target:\n`);
    for (const w of aspectWarnings) process.stdout.write(`   !  ${w}\n`);
    process.stdout.write(`        Expected each strip to be 3:1 (e.g. 3072x1024 or 2496x832). Re-generate with explicit size hints.\n`);
    if (flags.strict) {
      for (const w of aspectWarnings) {
        const m = w.match(/^strip-([AB])/);
        if (m) process.stdout.write(`   ASPECT_OFF_STRIP=${m[1]}\n`);
      }
      process.exit(1);
    }
  }

  const stats = await fs.stat(target);
  process.stdout.write(`assembled ${cells.length} cells into ${path.relative(repoRoot, target)} (${stats.size} bytes, ${sheetSpec})\n`);

  // For --from mode (each cell supplied as its own PNG) the clip check
  // looks at output-cell content. Strip mode populates clipWarnings at
  // the source-column level earlier, so the output-side scan is skipped
  // there — the uniform resize always leaves output-edge padding.
  if (!haveStrips) {
    for (let i = 0; i < cells.length; i += 1) {
      const x = cells[i].offset.x;
      const y = cells[i].offset.y;
      const probe = spawnSync(
        "magick",
        [target, "-crop", `${cellSize.w}x${cellSize.h}+${x}+${y}`, "+repage", "-format", "%@", "info:"],
        { encoding: "utf8" },
      );
      if (probe.status !== 0) continue;
      const m = probe.stdout.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
      if (!m) continue;
      const w = Number(m[1]);
      const cx = Number(m[3]);
      const padLeft = cx;
      const padRight = cellSize.w - cx - w;
      if (padLeft <= 1 || padRight <= 1) {
        clipWarnings.push(
          `cell ${cells[i].index}: content ${w}px wide, padLeft=${padLeft}px padRight=${padRight}px (character touched the cell boundary — AI packed too tight in the source strip)`,
        );
      }
    }
  }
  if (clipWarnings.length > 0) {
    const label = flags.strict ? "FAIL" : "WARN";
    process.stdout.write(`\n[${label}] slice-clipping detected — the AI's source strip didn't leave enough gutter between poses:\n`);
    for (const w of clipWarnings) process.stdout.write(`   !  ${w}\n`);
    process.stdout.write(`        Fix: re-generate the strip with the stricter LAYOUT CONTRACT prompt in\n`);
    process.stdout.write(`        docs/planning/codex-asset-generation-loop.md (requires the AI to leave 15%\n`);
    process.stdout.write(`        empty space on each side of every pose, no limbs crossing cell boundaries).\n`);
    if (flags.strict) {
      process.stdout.write(`\nclip-affected cells (machine-readable):\n`);
      for (const w of clipWarnings) {
        const m = w.match(/^cell (\d+):/);
        if (m) process.stdout.write(`   CLIP_CELL=${m[1]}\n`);
      }
      process.exit(1);
    }
  }

  let animsetPath = null;
  if (!flags["no-animset"]) {
    const animsetId = asset.id.replace(/:sprite$/, ":animset");
    const animsetAsset = all.find((a) => a.id === animsetId);
    if (!animsetAsset) {
      process.stdout.write(`(no animset entry found for ${asset.id}; expected id ${animsetId} — skipping animset write)\n`);
    } else {
      const animsetJson = buildAnimsetJson(asset, pattern, cellSize);
      const { filePath } = await resolveAssetFilePath(animsetAsset);
      const out = flags["animset-out"]
        ? (path.isAbsolute(flags["animset-out"]) ? flags["animset-out"] : path.join(repoRoot, flags["animset-out"]))
        : filePath;
      await fs.mkdir(path.dirname(out), { recursive: true });
      await fs.writeFile(out, `${JSON.stringify(animsetJson, null, 2)}\n`, "utf8");
      animsetPath = out;
      const seqNames = Object.keys(animsetJson.sequences).join(", ");
      process.stdout.write(`wrote animset to ${path.relative(repoRoot, out)} (${seqNames})\n`);
    }
  }

  if (flags["no-validate"]) return;
  const spriteResult = await validateAsset(asset, manifest);
  process.stdout.write(`[${statusIcon(spriteResult.status)}] sprite validation: ${spriteResult.status}\n`);
  for (const w of spriteResult.warnings) process.stdout.write(`   !  ${w}\n`);
  for (const e of spriteResult.errors) process.stdout.write(`   X  ${e}\n`);
  if (animsetPath) {
    const animsetId = asset.id.replace(/:sprite$/, ":animset");
    const animsetAsset = all.find((a) => a.id === animsetId);
    if (animsetAsset) {
      const animResult = await validateAsset(animsetAsset, manifest);
      process.stdout.write(`[${statusIcon(animResult.status)}] animset validation: ${animResult.status}\n`);
      for (const w of animResult.warnings) process.stdout.write(`   !  ${w}\n`);
      for (const e of animResult.errors) process.stdout.write(`   X  ${e}\n`);
      if (animResult.status === "invalid") process.exit(1);
    }
  }
  if (spriteResult.status === "invalid") process.exit(1);
}

// `assets:flip-cell <strip-path> --cell=<i> --out=<dst> [--cells=<N>]`
// Mirror a single cell of a group strip horizontally. Used by the QC
// loop when `eval-animation` reports a direction mismatch: Codex can
// flip that one cell in-place instead of regenerating the whole strip.
// Source strip is not mutated; result is written to `--out`.
async function cmdFlipCell({ positional, flags }) {
  const strip = positional[0];
  if (!strip) {
    process.stderr.write("Usage: assets flip-cell <strip-path> --cell=<index> --out=<dst-path> [--cells=<N>]\n");
    process.exit(2);
  }
  const cellIdx = Number.parseInt(flags.cell ?? "NaN", 10);
  if (!Number.isInteger(cellIdx) || cellIdx < 0) {
    process.stderr.write("--cell=<index> is required (non-negative integer)\n");
    process.exit(2);
  }
  const out = flags.out;
  if (!out) {
    process.stderr.write("--out=<dst-path> is required\n");
    process.exit(2);
  }
  const cells = Number.parseInt(flags.cells ?? "3", 10);
  if (!Number.isInteger(cells) || cells < 1) {
    process.stderr.write("--cells=<N> must be a positive integer (default 3)\n");
    process.exit(2);
  }
  const stripAbs = path.isAbsolute(strip) ? strip : path.resolve(process.cwd(), strip);
  if (!(await pathExists(stripAbs))) {
    process.stderr.write(`strip file not found: ${stripAbs}\n`);
    process.exit(1);
  }
  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }
  const dims = identifyDimensions(stripAbs);
  if (!dims) {
    process.stderr.write(`magick identify failed on ${stripAbs}\n`);
    process.exit(1);
  }
  if (cellIdx >= cells) {
    process.stderr.write(`--cell=${cellIdx} out of range for --cells=${cells} (0..${cells - 1})\n`);
    process.exit(2);
  }
  const cw = Math.floor(dims.w / cells);
  if (cw <= 0) {
    process.stderr.write(`strip width ${dims.w} too small for ${cells} cells\n`);
    process.exit(1);
  }
  const outAbs = path.isAbsolute(out) ? out : path.resolve(process.cwd(), out);
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  // Clone the strip, crop the target cell into a sub-image, flop it,
  // then composite back at the cell's x-offset with `-compose Src` so
  // the flipped sub-image FULLY REPLACES the original cell's pixels
  // (default `-compose Over` would let the original's opaque pixels
  // show through where the flipped sub-image is transparent, which
  // would leave a "ghost" of the un-flipped version visible).
  // Reset `-compose Over` after the composite for hygiene on
  // subsequent operations in the chain.
  const xOff = cellIdx * cw;
  const args = [
    stripAbs,
    "(", "-clone", "0", "-crop", `${cw}x${dims.h}+${xOff}+0`, "+repage", "-flop", ")",
    "-geometry", `+${xOff}+0`, "-compose", "Src", "-composite", "-compose", "Over",
    "-define", "png:color-type=6", "-alpha", "on",
    `PNG32:${outAbs}`,
  ];
  const r = spawnSync("magick", args, { encoding: "utf8" });
  if (r.status !== 0) {
    process.stderr.write(`magick flip-cell failed: ${r.stderr || r.stdout}\n`);
    process.exit(1);
  }
  process.stdout.write(`flipped cell ${cellIdx} of ${path.relative(repoRoot, stripAbs) || stripAbs} → ${path.relative(repoRoot, outAbs) || outAbs}\n`);
}

// `assets:override-cell <asset-id> --cell=<i> [--target-fill=<f>]
//                              [--multiply-target-fill=<factor>]
//                              [--padding-px=<n>] [--direction=left|right]`
// Append or update a per-cell override block on the asset in the
// manifest, under `asset._painted_cells_overrides[<i>]`. The assembler
// reads these and merges them over the shared painted_cells template,
// so a single creature can tune per-cell scale / padding / facing
// without affecting other creatures using the same template.
//
// --multiply-target-fill=<factor> reads the cell's current EFFECTIVE
// target_fill (per-asset override > template > DEFAULT_CELL_FILL),
// multiplies by <factor>, clamps to (0, 1.5], and writes the result.
// Used by the QC loop's `rescale` action when the vision LLM returns
// a `relative_size` multiplier instead of an absolute target.
async function cmdOverrideCell({ positional, flags }) {
  const assetId = positional[0];
  if (!assetId) {
    process.stderr.write("Usage: assets override-cell <asset-id> --cell=<index> [--target-fill=<f>] [--multiply-target-fill=<factor>] [--padding-px=<n>] [--direction=left|right]\n");
    process.exit(2);
  }
  const cellIdx = Number.parseInt(flags.cell ?? "NaN", 10);
  if (!Number.isInteger(cellIdx) || cellIdx < 0) {
    process.stderr.write("--cell=<index> is required (non-negative integer)\n");
    process.exit(2);
  }
  const update = {};
  if (flags["target-fill"] !== undefined) {
    const tf = Number.parseFloat(flags["target-fill"]);
    // Upper bound is 1.5 (not 1.0) so the QC loop can recommend
    // enlarging an under-sized cell (e.g. a too-small lying pose).
    // Values > 1.0 only render correctly when the assembler runs in
    // --responsive-cell mode (cell_dim grows to accommodate); under
    // fixed-cell mode the assembler clamps to 1.0 with a warning.
    if (!(tf > 0 && tf <= 1.5)) {
      process.stderr.write(`--target-fill must be in (0, 1.5] (got ${flags["target-fill"]})\n`);
      process.exit(2);
    }
    update.target_fill = tf;
  }
  if (flags["multiply-target-fill"] !== undefined) {
    const factor = Number.parseFloat(flags["multiply-target-fill"]);
    if (!(factor > 0 && factor < 10)) {
      process.stderr.write(`--multiply-target-fill must be a positive number < 10 (got ${flags["multiply-target-fill"]})\n`);
      process.exit(2);
    }
    update.__multiply_target_fill = factor; // applied below after manifest load
  }
  if (flags["padding-px"] !== undefined) {
    const px = Number.parseInt(flags["padding-px"], 10);
    if (!Number.isInteger(px) || px < 0) {
      process.stderr.write(`--padding-px must be a non-negative integer (got ${flags["padding-px"]})\n`);
      process.exit(2);
    }
    update.cell_padding_px = px;
  }
  if (flags.direction !== undefined) {
    if (flags.direction !== "left" && flags.direction !== "right") {
      process.stderr.write(`--direction must be "left" or "right" (got ${flags.direction})\n`);
      process.exit(2);
    }
    update.direction = flags.direction;
  }
  if (Object.keys(update).length === 0) {
    process.stderr.write("at least one of --target-fill, --multiply-target-fill, --padding-px, --direction must be set\n");
    process.exit(2);
  }
  const manifestAbs = manifestPath();
  if (!(await pathExists(manifestAbs))) {
    process.stderr.write(`Manifest not found at ${path.relative(repoRoot, manifestAbs) || manifestAbs}\n`);
    process.exit(1);
  }
  const manifestRaw = await readUtf8(manifestAbs);
  const manifest = JSON.parse(manifestRaw);
  let target = null;
  for (const pack of manifest.packs ?? []) {
    for (const asset of pack.assets ?? []) {
      if (asset.id === assetId) {
        target = asset;
        break;
      }
    }
    if (target) break;
  }
  if (!target) {
    process.stderr.write(`Unknown asset id: ${assetId}\n`);
    process.exit(1);
  }
  if (!target._painted_cells_overrides || typeof target._painted_cells_overrides !== "object") {
    target._painted_cells_overrides = {};
  }
  const existing = target._painted_cells_overrides[String(cellIdx)] ?? {};
  // Resolve --multiply-target-fill now that we have the manifest in hand.
  // The current effective target_fill is the first non-undefined value
  // among (existing per-asset override, template painted_cells[i],
  // DEFAULT_CELL_FILL); the multiplied result is clamped to (0, 1.5].
  if (update.__multiply_target_fill !== undefined) {
    const factor = update.__multiply_target_fill;
    delete update.__multiply_target_fill;
    const tpl = (manifest.style_guide?.animation_template?.minimum_viable_pattern?.painted_cells ?? [])
      .find((c) => c.index === cellIdx);
    const DEFAULT_CELL_FILL = 0.92;
    const current = (typeof existing.target_fill === "number" ? existing.target_fill : undefined)
      ?? (typeof tpl?.target_fill === "number" ? tpl.target_fill : undefined)
      ?? DEFAULT_CELL_FILL;
    const next = Math.min(1.5, Math.max(0.05, current * factor));
    update.target_fill = Number(next.toFixed(4));
  }
  const merged = { ...existing, ...update };
  target._painted_cells_overrides[String(cellIdx)] = merged;
  await fs.writeFile(manifestAbs, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(`override-cell ${assetId} cell ${cellIdx}: ${JSON.stringify(merged)}\n`);
}

// `assets:regen-group <asset-id> --group=<name> [--apply] [--dry-run]
//                              [--codex-bin=<path>] [--timeout=<s>]`
// Invokes the codex driver scoped to ONE group strip of an asset.
//
// Default mode (no flag, or --dry-run): prints the invocation that
// WOULD run — safe to call from tests / preview the side-effect.
// --apply: actually spawns the driver synchronously, waits for it to
// exit, propagates exit code. Costs one Codex session (~minutes).
//
// The driver's --only-group=<name> instructs Codex to render ONLY
// the named group's 3-pose strip, skip reference / portrait / icon,
// and skip assets:assemble. The QC loop reassembles after the strip
// returns.
async function cmdRegenGroup({ positional, flags }) {
  const assetId = positional[0];
  if (!assetId) {
    process.stderr.write("Usage: assets regen-group <asset-id> --group=<name> [--apply] [--codex-bin=<path>] [--timeout=<s>]\n");
    process.exit(2);
  }
  const group = flags.group;
  if (!group) {
    process.stderr.write("--group=<name> is required (e.g. idle, locomotion, combat, death)\n");
    process.exit(2);
  }
  if (!["idle", "locomotion", "combat", "death"].includes(group)) {
    process.stderr.write(`--group must be one of idle, locomotion, combat, death (got ${group})\n`);
    process.exit(2);
  }
  const parts = assetId.split(":");
  if (parts.length < 2) {
    process.stderr.write(`asset id "${assetId}" does not look like a namespaced id (e.g. unit:ash_hound:sprite)\n`);
    process.exit(2);
  }
  const slug = parts[1];
  const driverPath = path.join(repoRoot, "scripts", "assets-codex-driver.mjs");
  const driverArgs = [
    driverPath,
    "--unit", slug,
    "--only-group", group,
    "--skip-qc",
  ];
  if (flags["codex-bin"]) {
    driverArgs.push("--codex-bin", flags["codex-bin"]);
  }
  if (flags.timeout) {
    driverArgs.push("--timeout", String(flags.timeout));
  }
  const apply = flags.apply === true && flags["dry-run"] !== true;
  if (!apply) {
    const invocation = `${process.execPath} ${driverArgs.map((a) => /\s/.test(a) ? `"${a}"` : a).join(" ")}`;
    process.stdout.write(`[regen-group] dry-run for ${assetId} group=${group}:\n  ${invocation}\n`);
    process.stdout.write(`[regen-group] pass --apply to actually invoke the codex driver synchronously.\n`);
    return;
  }
  process.stdout.write(`[regen-group] applying regen for ${assetId} group=${group} via codex driver…\n`);
  const r = spawnSync(process.execPath, driverArgs, {
    stdio: "inherit",
    cwd: repoRoot,
  });
  if (r.status !== 0) {
    process.stderr.write(`[regen-group] codex driver exited with code ${r.status}\n`);
    process.exit(r.status ?? 1);
  }
  process.stdout.write(`[regen-group] codex driver exited OK; new strip should be at .tmp/<date>/${slug}/sprite/group-N-${group}.png\n`);
}

// `assets:eval-animation <strip-path> --group=<name> [--cells=<N>]
//                              [--facing=left|right] [--debug-dir=<path>]
//                              [--no-debug-bundle] [--json]`
// Heuristic animation-coherence evaluator for one group strip. Runs
// per-group checks: direction consistency, walk-cycle alternation
// (locomotion), attack-progression peak (combat), pose anatomy
// variance (all groups). Emits a JSON diagnostic to stdout AND a
// debug bundle to `.tmp/debug/assets-eval-animation/<label>-<ts>/`
// (unless --no-debug-bundle). Exit code: 0 if no flags, 1 if any.
async function cmdEvalAnimation({ positional, flags }) {
  const strip = positional[0];
  if (!strip) {
    process.stderr.write("Usage: assets eval-animation <strip-path> --group=<name> [--cells=<N>] [--facing=left|right] [--debug-dir=<path>] [--no-debug-bundle] [--json]\n");
    process.exit(2);
  }
  const groupName = flags.group;
  if (!groupName) {
    process.stderr.write("--group=<name> is required (e.g. idle, locomotion, combat, death)\n");
    process.exit(2);
  }
  const cells = Number.parseInt(flags.cells ?? "3", 10);
  if (!Number.isInteger(cells) || cells < 1) {
    process.stderr.write("--cells=<N> must be a positive integer (default 3)\n");
    process.exit(2);
  }
  const facing = flags.facing;
  if (facing !== undefined && facing !== "left" && facing !== "right") {
    process.stderr.write(`--facing must be "left" or "right" if set (got ${facing})\n`);
    process.exit(2);
  }
  const stripAbs = path.isAbsolute(strip) ? strip : path.resolve(process.cwd(), strip);
  if (!(await pathExists(stripAbs))) {
    process.stderr.write(`strip file not found: ${stripAbs}\n`);
    process.exit(1);
  }
  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }
  const dims = identifyDimensions(stripAbs);
  if (!dims) {
    process.stderr.write(`magick identify failed on ${stripAbs}\n`);
    process.exit(1);
  }
  const cellW = Math.floor(dims.w / cells);
  if (cellW <= 0) {
    process.stderr.write(`strip width ${dims.w} too small for ${cells} cells\n`);
    process.exit(1);
  }

  const cellBboxes = [];
  for (let i = 0; i < cells; i += 1) {
    const bb = trimBbox(stripAbs, `${cellW}x${dims.h}+${i * cellW}+0`);
    cellBboxes.push(bb);
  }
  const stripAlpha = extractAlphaBuffer(stripAbs);
  if (!stripAlpha || stripAlpha.length !== dims.w * dims.h) {
    process.stderr.write(`failed to extract alpha buffer (got ${stripAlpha?.length} bytes, expected ${dims.w * dims.h})\n`);
    process.exit(1);
  }
  const cellAlphaBuffers = sliceCellAlphas(stripAlpha, dims.w, dims.h, cells);
  if (!cellAlphaBuffers) {
    process.stderr.write("sliceCellAlphas failed\n");
    process.exit(1);
  }

  const evalResult = evaluateGroup({
    groupName,
    cellAlphaBuffers,
    cellBboxes,
    cellW,
    cellH: dims.h,
    facing,
  });

  const report = {
    generatedAt: new Date().toISOString(),
    strip: path.relative(process.cwd(), stripAbs) || stripAbs,
    dims,
    cellW,
    cells,
    ...evalResult,
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`[eval-animation] group=${groupName} cells=${cells} flags=${report.flags.length}\n`);
    for (const f of report.flags) process.stdout.write(`  ! ${f}\n`);
    for (const rec of report.recommendations) {
      process.stdout.write(`  → ${rec.action} ${rec.target}: ${rec.reason}\n`);
    }
  }

  if (!flags["no-debug-bundle"]) {
    const label = flags.label || `${sanitizeForPath(groupName)}-${sanitizeForPath(path.basename(stripAbs, path.extname(stripAbs)))}`;
    const debugDir = flags["debug-dir"]
      ? (path.isAbsolute(flags["debug-dir"]) ? flags["debug-dir"] : path.resolve(process.cwd(), flags["debug-dir"]))
      : defaultDebugDir(stripAbs, "assets-eval-animation", label);
    await fs.mkdir(debugDir, { recursive: true });
    await fs.writeFile(path.join(debugDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await fs.copyFile(stripAbs, path.join(debugDir, "strip.png"));
    process.stderr.write(`[debug bundle] ${path.relative(process.cwd(), debugDir) || debugDir}\n`);
  }

  if (report.flags.length > 0) process.exit(1);
}

// `assets:qc-group <asset-id> --group=<name> --strip=<path> [--cells=<N>]
//                       [--facing=left|right] [--max-retries=<N>]
//                       [--debug-dir=<path>] [--json]`
// Run the QC loop on one already-generated group strip. Evaluates the
// strip via eval-animation, derives actions from the heuristic
// recommendations (flip-cell, override-cell, regen-group), applies
// them, and re-evaluates up to --max-retries times (default 3).
//
// Phase 4 uses `autoDecide` — a deterministic mapping from heuristic
// recommendations to actions. The orchestration architecture supports
// swapping in a Codex-driven decision callback later for LLM judgment.
//
// Exit: 0 if accepted, 1 if not.
async function cmdQcGroup({ positional, flags }) {
  const assetId = positional[0];
  if (!assetId) {
    process.stderr.write("Usage: assets qc-group <asset-id> --group=<name> --strip=<path> [--cells=<N>] [--facing=left|right] [--max-retries=<N>] [--debug-dir=<path>] [--json]\n");
    process.exit(2);
  }
  if (!flags.group) {
    process.stderr.write("--group=<name> is required\n");
    process.exit(2);
  }
  if (!flags.strip) {
    process.stderr.write("--strip=<path> is required\n");
    process.exit(2);
  }
  const stripAbs = path.isAbsolute(flags.strip) ? flags.strip : path.resolve(process.cwd(), flags.strip);
  if (!(await pathExists(stripAbs))) {
    process.stderr.write(`strip file not found: ${stripAbs}\n`);
    process.exit(1);
  }
  const cells = Number.parseInt(flags.cells ?? "3", 10);
  if (!Number.isInteger(cells) || cells < 1) {
    process.stderr.write("--cells=<N> must be a positive integer\n");
    process.exit(2);
  }
  const maxRetries = Number.parseInt(flags["max-retries"] ?? String(DEFAULT_MAX_QC_RETRIES), 10);
  if (!Number.isInteger(maxRetries) || maxRetries < 1) {
    process.stderr.write(`--max-retries must be a positive integer (default ${DEFAULT_MAX_QC_RETRIES})\n`);
    process.exit(2);
  }
  const facing = flags.facing;
  if (facing !== undefined && facing !== "left" && facing !== "right") {
    process.stderr.write(`--facing must be "left" or "right" (got ${facing})\n`);
    process.exit(2);
  }
  const debugDir = flags["no-debug-bundle"]
    ? null
    : (flags["debug-dir"]
      ? (path.isAbsolute(flags["debug-dir"]) ? flags["debug-dir"] : path.resolve(process.cwd(), flags["debug-dir"]))
      : defaultDebugDir(stripAbs, "qc-loop", `${assetId}-${flags.group}`));

  const result = await runQcLoop({
    stripPath: stripAbs,
    groupName: flags.group,
    assetId,
    cellCount: cells,
    facing,
    maxRetries,
    onDecide: autoDecide,
    debugDir: debugDir ?? undefined,
  });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({
      accepted: result.accepted,
      attempts: result.attempts,
      acceptedStripPath: result.acceptedStripPath,
      reason: result.reason ?? null,
      finalFlags: result.diagnostic?.flags ?? [],
    }, null, 2)}\n`);
  } else {
    const verdict = result.accepted ? "ACCEPTED" : "REJECTED";
    process.stdout.write(`[qc-group] ${verdict} after ${result.attempts} attempt(s)\n`);
    process.stdout.write(`[qc-group] final strip: ${path.relative(process.cwd(), result.acceptedStripPath) || result.acceptedStripPath}\n`);
    if (result.reason) process.stdout.write(`[qc-group] reason: ${result.reason}\n`);
    if (result.diagnostic?.flags?.length) {
      for (const f of result.diagnostic.flags) process.stdout.write(`  ! ${f}\n`);
    }
  }
  if (debugDir) {
    process.stderr.write(`[debug bundle] ${path.relative(process.cwd(), debugDir) || debugDir}\n`);
  }
  if (!result.accepted) process.exit(1);
}

// Group the painted_cells by their phase (idle / locomotion / combat /
// death). Returns a Map<phaseName, cells[]> ordered by global index.
function groupCellsByPhase(paintedCells) {
  const byPhase = new Map();
  for (const c of paintedCells) {
    const phase = c.group ?? "unknown";
    if (!byPhase.has(phase)) byPhase.set(phase, []);
    byPhase.get(phase).push(c);
  }
  for (const cells of byPhase.values()) cells.sort((a, b) => a.index - b.index);
  return byPhase;
}

// Extract one phase's cells from the assembled sheet as a single
// horizontal strip image. Used by the animation-flow pass — the LLM
// only sees the 3 frames of the phase, so it focuses on flow rather
// than getting distracted by unrelated cells. Returns the absolute
// path to the strip PNG.
async function extractPhaseStrip({ sheetAbs, phaseCells, cellW, cellH, outDir, phaseName }) {
  if (phaseCells.length === 0) return null;
  await fs.mkdir(outDir, { recursive: true });
  const stripPath = path.join(outDir, `phase-${phaseName}-strip.png`);
  // magick can crop multiple regions and append them. We do it in two
  // steps for clarity: crop each cell to a temp file, then append.
  const tempCells = [];
  for (let i = 0; i < phaseCells.length; i += 1) {
    const c = phaseCells[i];
    const off = parsePixelOffset(c.pixel_offset);
    if (!off) throw new Error(`extractPhaseStrip: cell ${c.index} has unparseable pixel_offset`);
    // Reproject offset into runtime grid (same logic as cmdEvalSheet).
    const col = Math.round(off.x / 96); // role default
    const row = Math.round(off.y / 96);
    const x = col * cellW;
    const y = row * cellH;
    const tempPath = path.join(outDir, `phase-${phaseName}-cell-${c.index}.png`);
    const r = spawnSync("magick", [
      sheetAbs, "-crop", `${cellW}x${cellH}+${x}+${y}`, "+repage", tempPath,
    ], { encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(`extractPhaseStrip: magick crop failed for cell ${c.index}: ${r.stderr}`);
    }
    tempCells.push(tempPath);
  }
  const appendR = spawnSync("magick", [...tempCells, "+append", stripPath], { encoding: "utf8" });
  if (appendR.status !== 0) {
    throw new Error(`extractPhaseStrip: magick append failed: ${appendR.stderr}`);
  }
  // Clean up per-cell temps; keep only the appended strip.
  for (const p of tempCells) await fs.unlink(p).catch(() => {});
  return stripPath;
}

// Run the animation-flow review pass. For each phase that has ≥ 2
// cells, extract the per-phase strip, send to codex with the
// animation-flow prompt, parse actions. Returns aggregated actions
// across all phases.
async function runAnimationFlowPass({
  assetId, manifest, asset, pattern, sheetAbs, cellW, cellH, debugDir,
  codexBin, sandbox, bypassApprovals, timeoutSeconds,
}) {
  const byPhase = groupCellsByPhase(pattern.painted_cells);
  const allActions = [];
  const phaseResults = [];
  const stripOutDir = debugDir ? path.join(debugDir, "animation-flow") : await fs.mkdtemp(path.join(os.tmpdir(), "anim-flow-"));
  for (const [phaseName, phaseCells] of byPhase.entries()) {
    if (phaseCells.length < 2) continue;
    let stripPath;
    try {
      stripPath = await extractPhaseStrip({
        sheetAbs, phaseCells, cellW, cellH,
        outDir: stripOutDir, phaseName,
      });
    } catch (e) {
      phaseResults.push({ phase: phaseName, ok: false, reason: `strip extract failed: ${e.message}` });
      continue;
    }
    const cellIndices = phaseCells.map((c) => c.index);
    const cellDirectives = phaseCells.map((c) => ({
      intent: c.intent,
      ai_pose_directive: c.ai_pose_directive,
    }));
    const promptText = buildAnimationFlowPrompt({
      assetId, phaseName, cellIndices, cellDirectives, stripPath,
    });
    if (debugDir) {
      await fs.writeFile(path.join(stripOutDir, `phase-${phaseName}-prompt.txt`), promptText, "utf8");
    }
    const visionResult = await evalSheetWithCodex({
      promptText, sheetPath: stripPath,
      codexBin, sandbox, bypassApprovals, timeoutSeconds,
    });
    if (!visionResult.ok) {
      phaseResults.push({ phase: phaseName, ok: false, reason: visionResult.reason });
      if (debugDir) await fs.writeFile(path.join(stripOutDir, `phase-${phaseName}-response.txt`), `(vision FAILED: ${visionResult.reason})`, "utf8");
      continue;
    }
    if (debugDir) await fs.writeFile(path.join(stripOutDir, `phase-${phaseName}-response.txt`), visionResult.rawText, "utf8");
    let parsed;
    try {
      parsed = parseAnimationFlowResponse(visionResult.rawText);
    } catch (e) {
      phaseResults.push({ phase: phaseName, ok: false, reason: `parse failed: ${e.message}` });
      continue;
    }
    phaseResults.push({
      phase: phaseName, ok: true,
      frame_scores: parsed.frame_scores,
      actions: parsed.actions,
      notes: parsed.notes,
    });
    allActions.push(...parsed.actions);
  }
  if (debugDir) {
    await fs.writeFile(
      path.join(stripOutDir, "summary.json"),
      `${JSON.stringify({ phases: phaseResults }, null, 2)}\n`,
      "utf8",
    );
  }
  return { actions: allActions, phaseResults };
}

// `assets:eval-sheet <asset-id> --sheet=<path> [--codex-bin=<>] [--sandbox=<>]
//                          [--bypass-approvals] [--timeout=<s>]
//                          [--json] [--no-debug-bundle] [--debug-dir=<>]
//                          [--dry-prompt] [--out=<json-path>]`
//
// Vision-LLM QC pass over an ALREADY-ASSEMBLED sheet. Measures each
// cell's post-assembly bbox, builds a prompt that lists every cell's
// intent + measured size, asks Codex (with the sheet image attached) to
// flag visible-size / facing inconsistencies, parses the response into
// a list of QC actions that the codex driver can apply via the QC
// loop's rescale / flip / override handlers.
//
// `--dry-prompt` builds the prompt and prints it WITHOUT spawning Codex.
// Useful in tests and when debugging the prompt template.
async function cmdEvalSheet({ positional, flags }) {
  const assetId = positional[0];
  if (!assetId) {
    process.stderr.write("Usage: assets eval-sheet <asset-id> --sheet=<path> [--codex-bin=<path>] [--sandbox=<mode>] [--bypass-approvals] [--timeout=<s>] [--dry-prompt] [--json] [--no-debug-bundle] [--debug-dir=<path>] [--out=<json-path>]\n");
    process.exit(2);
  }
  const sheetFlag = flags.sheet;
  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  const asset = all.find((a) => a.id === assetId);
  if (!asset) {
    process.stderr.write(`Unknown asset id: ${assetId}\n`);
    process.exit(1);
  }
  const sg = manifest.style_guide ?? {};
  const role = sg.roles?.[asset._role];
  const pattern = sg.animation_template?.minimum_viable_pattern;
  if (!pattern?.painted_cells?.length) {
    process.stderr.write("manifest.style_guide.animation_template.minimum_viable_pattern.painted_cells not found\n");
    process.exit(1);
  }
  let sheetAbs;
  if (sheetFlag) {
    sheetAbs = path.isAbsolute(sheetFlag) ? sheetFlag : path.resolve(process.cwd(), sheetFlag);
  } else {
    const { filePath } = await resolveAssetFilePath(asset);
    sheetAbs = filePath;
  }
  if (!(await pathExists(sheetAbs))) {
    process.stderr.write(`sheet file not found: ${sheetAbs}\n`);
    process.exit(1);
  }
  if (!magickAvailable()) {
    process.stderr.write("ImageMagick (`magick` command) not found. Install: brew install imagemagick\n");
    process.exit(1);
  }
  const sheetDims = identifyDimensions(sheetAbs);
  if (!sheetDims) {
    process.stderr.write(`magick identify failed on ${sheetAbs}\n`);
    process.exit(1);
  }

  // Cell dim resolution mirrors cmdAssemble: per-asset _cell_dim wins
  // over role default. The sheet we're inspecting was assembled with
  // THIS cell_dim, so per-cell coordinates are deterministic.
  const roleCell = parseDimString(role?.dim_px) ?? { w: 96, h: 96 };
  const runtimeCell = asset._cell_dim ? (parseDimString(asset._cell_dim) ?? roleCell) : roleCell;
  const cellW = runtimeCell.w;
  const cellH = runtimeCell.h;

  // Measure each painted cell's actual bbox on the sheet. We threshold
  // at 1% to capture the full silhouette (the assembler's own alpha
  // floor of 20% already kicked in upstream, so anything ≥1% here is
  // the wolf body, not residue).
  const measurements = [];
  for (const c of pattern.painted_cells) {
    const rawOffset = parsePixelOffset(c.pixel_offset);
    if (!rawOffset) {
      process.stderr.write(`cell ${c.index} has unparseable pixel_offset: ${c.pixel_offset}\n`);
      process.exit(1);
    }
    // Painted_cells offsets are stated in the runtime-role's native
    // grid (96-px cells); reproject by dividing by the role default
    // and multiplying by our actual cell dim. For the standard
    // creature-sprite role both are 96, so this is a no-op there.
    const col = Math.round(rawOffset.x / roleCell.w);
    const row = Math.round(rawOffset.y / roleCell.h);
    const x = col * cellW;
    const y = row * cellH;
    // 50% alpha threshold trims out anti-aliased halos so the bbox we
    // measure matches the VISIBLE wolf silhouette (not the full halo
    // extent which can stretch to the cell edge and trick the
    // heuristic into thinking the cell is saturated).
    const cropSpec = `${cellW}x${cellH}+${x}+${y}`;
    const bb = trimBbox(sheetAbs, cropSpec, 50);
    // Silhouette area (opaque pixel count) is one character-scale
    // signal — a same-scale wolf in two poses has similar pixel counts.
    // But extended sword/bow tips inflate area without inflating
    // perceived character size, so area alone over-fires.
    const area = silhouetteArea(sheetAbs, cropSpec, 50);
    // Body-core extent: bbox after eroding thin extensions (sword
    // blades, bowstrings, extended arrows). bodyBbox.h is the
    // visually-dominant "character height" signal — robust to pose
    // variations that change the full silhouette extent but not the
    // body itself. See magick-bbox.mjs#bodyExtent for the math.
    //
    // Erosion radius scales with cell size: 2 px is right for hi-Q
    // (160-px) cells; smaller cells (96-px runtime, 48-px UI) need a
    // smaller radius or the body gets eaten too.
    const erosionRadius = Math.max(1, Math.round(Math.min(cellW, cellH) / 48));
    const body = bodyExtent(sheetAbs, cropSpec, { alphaThresholdPct: 50, erosionRadius });
    measurements.push({
      index: c.index,
      row,
      col,
      x,
      y,
      bbox: bb ? { w: bb.w, h: bb.h, x: bb.x, y: bb.y } : null,
      area: area ?? null,
      bodyBbox: body ? { w: body.w, h: body.h, x: body.x, y: body.y } : null,
    });
  }

  // Build the prompt regardless of mode (so --dry-prompt emits it
  // without spawning Codex).
  const promptText = buildSheetEvalPrompt({
    assetId,
    cells: pattern.painted_cells,
    measurements,
    sheetPath: sheetAbs,
    sheetDims: { w: sheetDims.w, h: sheetDims.h, cellW, cellH },
    role: asset._role,
  });

  // Default debug bundle dir (co-located near sheet when sheet is under
  // .tmp/, else .tmp/debug/sheet-eval/). Suppress with --no-debug-bundle.
  const debugDir = flags["no-debug-bundle"]
    ? null
    : (flags["debug-dir"]
      ? (path.isAbsolute(flags["debug-dir"]) ? flags["debug-dir"] : path.resolve(process.cwd(), flags["debug-dir"]))
      : defaultDebugDir(sheetAbs, "sheet-eval", sanitizeForPath(assetId)));
  if (debugDir) {
    await fs.mkdir(debugDir, { recursive: true });
    await fs.writeFile(path.join(debugDir, "sheet-eval-prompt.txt"), promptText, "utf8");
    await fs.copyFile(sheetAbs, path.join(debugDir, "sheet-snapshot.png"));
    await fs.writeFile(
      path.join(debugDir, "sheet-eval-measurements.json"),
      `${JSON.stringify({ sheet: sheetAbs, dims: { w: sheetDims.w, h: sheetDims.h, cellW, cellH }, measurements }, null, 2)}\n`,
      "utf8",
    );
  }

  if (flags["dry-prompt"]) {
    process.stdout.write(`${promptText}\n`);
    return;
  }

  // Fallback policy when the vision call doesn't return usable actions:
  //   heuristic (default): apply heuristicSheetActions from per-group
  //                        silhouette-area medians + cell-overflow checks
  //   none: leave actions=[] (sheet accepted)
  //   always: ALSO run the heuristic even after a successful vision
  //           response (union the two sets, vision wins on overlapping
  //           cells) — driver default since the LLM misses outliers.
  const fallbackMode = (flags.fallback ?? "heuristic").toLowerCase();
  if (!["heuristic", "none", "always"].includes(fallbackMode)) {
    process.stderr.write(`--fallback must be one of: heuristic, none, always (got ${fallbackMode})\n`);
    process.exit(2);
  }

  const timeoutSeconds = flags.timeout ? Number.parseInt(flags.timeout, 10) : 240;
  const visionResult = await evalSheetWithCodex({
    promptText,
    sheetPath: sheetAbs,
    codexBin: flags["codex-bin"] || "codex",
    sandbox: flags.sandbox || "read-only",
    bypassApprovals: Boolean(flags["bypass-approvals"]),
    timeoutSeconds,
  });

  let parsed = { actions: [], ok_cells: [], notes: "" };
  let parseError = null;
  if (visionResult.ok) {
    try {
      parsed = parseSheetEvalResponse(visionResult.rawText);
    } catch (e) {
      parseError = e.message;
    }
  }

  // Heuristic fallback. Runs when the vision call didn't produce usable
  // actions (failed OR parsed-but-empty AND mode=heuristic), OR
  // unconditionally when mode=always.
  const visionProducedActions = visionResult.ok && !parseError && parsed.actions.length > 0;
  let heuristic = null;
  let actions = parsed.actions;
  let actionsSource = "vision";
  const shouldRunHeuristic =
    fallbackMode === "always" ||
    (fallbackMode === "heuristic" && !visionProducedActions);
  if (shouldRunHeuristic) {
    // Per-group mode: pass cells + sheetDims so the heuristic computes
    // per-phase medians (idle / locomotion / combat / death) and
    // detects width-outliers + cell-overflow. The legacy sheet-wide
    // mode is unused here but kept in the function for back-compat.
    heuristic = heuristicSheetActions({
      measurements,
      cells: pattern.painted_cells,
      sheetDims: { w: sheetDims.w, h: sheetDims.h, cellW, cellH },
      options: { cellH },
    });
    if (heuristic.actions.length > 0) {
      if (fallbackMode === "always") {
        // Merge: vision actions take precedence per cell; heuristic
        // fills the gaps.
        const cellsCoveredByVision = new Set(parsed.actions.map((a) => a.cell));
        const merged = [...parsed.actions];
        for (const h of heuristic.actions) {
          if (!cellsCoveredByVision.has(h.cell)) merged.push(h);
        }
        actions = merged;
        actionsSource = parsed.actions.length > 0 ? "vision+heuristic" : "heuristic";
      } else {
        actions = heuristic.actions;
        actionsSource = "heuristic-fallback";
      }
    }
  }

  // Optional second-pass: ANIMATION-FLOW review. Extracts each phase
  // as a 3-cell strip from the assembled sheet and asks codex
  // "does this read as a smooth <phase> animation?". Per-phase LLM
  // calls focus the model on FLOW (sequence continuity) rather than
  // static measurements. Returns regen/rescale/flip actions; they're
  // MERGED with the geometric pass (regen wins over rescale on the
  // same cell since regen means the pose itself is wrong).
  let animationFlowResult = null;
  if (flags["check-animation-flow"] && !flags["dry-prompt"]) {
    animationFlowResult = await runAnimationFlowPass({
      assetId, manifest, asset, pattern, sheetAbs, cellW, cellH, debugDir,
      codexBin: flags["codex-bin"] || "codex",
      sandbox: flags.sandbox || "read-only",
      bypassApprovals: Boolean(flags["bypass-approvals"]),
      timeoutSeconds,
    });
    if (animationFlowResult.actions.length > 0) {
      // Merge into the main actions array. `regen` takes precedence over
      // any other action on the same cell (no point rescaling a cell
      // that needs to be redrawn).
      const regenCells = new Set(animationFlowResult.actions.filter((a) => a.type === "regen").map((a) => a.cell));
      const filtered = actions.filter((a) => !regenCells.has(a.cell));
      const combined = [...filtered, ...animationFlowResult.actions];
      // Dedupe: keep the strictest action per (cell, type).
      const seen = new Map();
      for (const a of combined) {
        const key = `${a.cell}:${a.type}`;
        if (!seen.has(key)) seen.set(key, a);
      }
      actions = [...seen.values()];
      actionsSource = `${actionsSource}+animation-flow`;
    }
  }

  if (debugDir) {
    await fs.writeFile(
      path.join(debugDir, "sheet-eval-response.txt"),
      visionResult.ok ? visionResult.rawText : `(vision call failed: ${visionResult.reason})\nstderr-tail:\n${visionResult.stderrTail ?? ""}`,
      "utf8",
    );
    await fs.writeFile(
      path.join(debugDir, "sheet-eval-final.json"),
      `${JSON.stringify({
        actions,
        actionsSource,
        vision: {
          ok: visionResult.ok,
          reason: visionResult.reason ?? null,
          exitStatus: visionResult.exitStatus ?? null,
          capability: visionResult.capability ?? null,
          parsedActionsCount: parsed.actions.length,
          parseError,
        },
        heuristic: heuristic
          ? {
              mode: heuristic.mode ?? "legacy-sheet",
              actionsCount: heuristic.actions.length,
              baselines: heuristic.baselines ?? null,
              outlierIndices: heuristic.outlierIndices ?? null,
              median: heuristic.median ?? null,
              ratioBounds: heuristic.ratioBounds ?? null,
            }
          : null,
      }, null, 2)}\n`,
      "utf8",
    );
  }

  const result = {
    assetId,
    sheet: path.relative(process.cwd(), sheetAbs) || sheetAbs,
    actions,
    actionsSource,
    ok_cells: parsed.ok_cells,
    notes: parsed.notes,
    parseError,
    hadResponse: visionResult.ok,
    visionFailureReason: visionResult.ok ? null : visionResult.reason,
    visionCapability: visionResult.capability ?? null,
    heuristicApplied: heuristic ? heuristic.actions.length > 0 : false,
    measurements,
  };

  if (flags.out) {
    const outAbs = path.isAbsolute(flags.out) ? flags.out : path.resolve(process.cwd(), flags.out);
    await fs.mkdir(path.dirname(outAbs), { recursive: true });
    await fs.writeFile(outAbs, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    if (!visionResult.ok) {
      process.stdout.write(`[eval-sheet] VISION FAILED: ${visionResult.reason}\n`);
      if (visionResult.stderrTail) process.stdout.write(`[eval-sheet] vision stderr tail:\n${visionResult.stderrTail}\n`);
    }
    if (parseError) {
      process.stdout.write(`[eval-sheet] response parse FAILED: ${parseError}\n`);
    }
    process.stdout.write(`[eval-sheet] ${actions.length} action(s) (source: ${actionsSource})\n`);
    for (const a of actions) {
      const detail = a.type === "rescale"
        ? `relative_size=${a.relative_size}`
        : (a.type === "override" ? `target_fill=${a.target_fill ?? "?"} padding=${a.padding_px ?? "?"} dir=${a.direction ?? "?"}` : "");
      process.stdout.write(`  → ${a.type} cell ${a.cell} ${detail} — ${a.reason}\n`);
    }
  }
  if (debugDir) {
    process.stderr.write(`[debug bundle] ${path.relative(process.cwd(), debugDir) || debugDir}\n`);
  }
  // Non-zero exit if the response was unparseable (operator should
  // investigate). Empty actions list with successful parse OR
  // successful heuristic fallback = exit 0 (sheet acceptable / actions
  // ready to apply).
  if (parseError) process.exit(1);
}

async function cmdValidate({ positional, flags }) {
  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  let targets;
  if (positional[0]) {
    const asset = all.find((a) => a.id === positional[0]);
    if (!asset) {
      process.stderr.write(`Unknown asset id: ${positional[0]}\n`);
      process.exit(1);
    }
    targets = [asset];
  } else if (flags.all) {
    targets = all;
  } else if (flags.pack) {
    targets = all.filter((a) => a._pack === flags.pack);
  } else {
    process.stderr.write("Usage: assets validate <id> | --all | --pack=<id>\n");
    process.exit(2);
  }
  targets = filterPool(targets, flags);

  const counts = { valid: 0, warned: 0, invalid: 0, missing: 0 };
  let nFatal = 0;
  for (const asset of targets) {
    const result = await validateAsset(asset, manifest);
    counts[result.status] = (counts[result.status] ?? 0) + 1;
    if (result.status === "invalid") nFatal += 1;

    const single = targets.length === 1;
    const showAll = flags.verbose || single;
    const showThis = showAll || result.status !== "missing";
    if (!showThis) continue;
    process.stdout.write(`[${statusIcon(result.status)}] ${asset.id}\n`);
    if (showAll || result.errors.length > 0 || result.warnings.length > 0) {
      for (const line of result.info) process.stdout.write(`        ${line}\n`);
    }
    for (const w of result.warnings) process.stdout.write(`   !    ${w}\n`);
    for (const e of result.errors) process.stdout.write(`   X    ${e}\n`);
  }
  if (targets.length > 1) {
    process.stdout.write(
      `\nSummary: ${counts.valid} valid, ${counts.warned} warned, ${counts.invalid} invalid, ${counts.missing} missing (of ${targets.length} checked)\n`,
    );
  }
  if (nFatal > 0) process.exit(1);
}

function isDirectRun() {
  return process.argv[1]
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

async function loadManifest() {
  const p = manifestPath();
  if (!(await pathExists(p))) {
    throw new Error(`Manifest not found at ${path.relative(repoRoot, p) || p}. Generate it first.`);
  }
  return JSON.parse(await readUtf8(p));
}

// Resolve the manifest path. Honors `ASSETS_MANIFEST_PATH` for test
// isolation; otherwise reads the canonical repo manifest.
function manifestPath() {
  const override = process.env.ASSETS_MANIFEST_PATH;
  if (override) return path.isAbsolute(override) ? override : path.join(repoRoot, override);
  return path.join(repoRoot, MANIFEST_REL);
}

// Resolve the ledger path. Honors `ASSETS_PROGRESS_PATH` for test
// isolation; otherwise reads/writes the canonical repo ledger.
function ledgerPath() {
  const override = process.env.ASSETS_PROGRESS_PATH;
  if (override) return path.isAbsolute(override) ? override : path.join(repoRoot, override);
  return path.join(repoRoot, LEDGER_REL);
}

async function loadLedger() {
  const p = ledgerPath();
  if (!(await pathExists(p))) {
    return { schemaVersion: 1, done: {} };
  }
  const raw = JSON.parse(await readUtf8(p));
  if (!raw.done || typeof raw.done !== "object") raw.done = {};
  return raw;
}

async function saveLedger(ledger) {
  await fs.writeFile(ledgerPath(), `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

function flattenAssets(manifest) {
  const out = [];
  for (const pack of manifest.packs ?? []) {
    const defaults = pack._defaults ?? {};
    for (const asset of pack.assets ?? []) {
      const merged = { ...defaults, ...asset, _pack: pack.packId };
      out.push(merged);
    }
  }
  return out;
}

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  const positional = [];
  for (const arg of argv.slice(1)) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq === -1) flags[arg.slice(2)] = true;
      else flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      positional.push(arg);
    }
  }
  return { cmd, flags, positional };
}

function classifyForPrompt(asset) {
  if (["image", "sprite", "atlas", "tile"].includes(asset.kind)) return "visual";
  if (asset.kind === "music") return "music";
  if (asset.kind === "audio" || asset.kind === "ambient") return "sfx";
  return null;
}

function formatList(items) {
  return items.filter((s) => s !== null && s !== undefined && s !== "").join("\n");
}

function buildPrompt(asset, manifest, allAssets) {
  const sg = manifest.style_guide ?? {};
  const category = classifyForPrompt(asset);
  if (!category) {
    return `# ${asset.id}\n# kind: ${asset.kind}\n# No prompt template for this kind (likely a JSON config — animation set, sound bank, or theme).`;
  }
  const tmpl = sg.prompt_template ?? {};
  const role = (sg.roles ?? {})[asset._role];
  const anchor = (sg.anchors ?? {})[asset._role];
  const palette = (sg.palettes ?? {})[asset._palette];

  const lines = [];
  lines.push(`# ${asset.id}`);
  lines.push(`# pack: ${asset._pack}  |  kind: ${asset.kind}  |  path: ${asset.path}`);
  lines.push("");

  if (category === "visual") {
    lines.push(tmpl.visual_prefix ?? "");
    lines.push("");
    if (sg.visual?.style_anchor) lines.push(`Style: ${sg.visual.style_anchor}`);
    if (sg.visual?.references?.length) lines.push(`Reference: ${sg.visual.references.slice(0, 2).join("; ")}`);
    if (sg.visual?.line_weight) lines.push(`Line: ${sg.visual.line_weight}`);
    if (sg.visual?.shading) lines.push(`Shading: ${sg.visual.shading}`);
    lines.push("");
    lines.push(`Role: ${asset._role ?? "(unspecified)"}`);
    if (role) {
      // Honor per-asset `_cell_dim` override: the assembler uses the
      // override at assembly time, and the prompt must report the same
      // resolved dimensions so the AI generates at the right scale.
      const roleCellRaw = parseDimString(role.dim_px);
      const roleSheetRaw = parseDimString(role.sheet_dim_px);
      const overrideCell = asset._cell_dim ? parseDimString(asset._cell_dim) : null;
      const resolvedCell = overrideCell ?? roleCellRaw;
      let resolvedSheet = roleSheetRaw;
      if (overrideCell && roleCellRaw && roleSheetRaw) {
        const cols = Math.max(1, Math.round(roleSheetRaw.w / roleCellRaw.w));
        const rows = Math.max(1, Math.round(roleSheetRaw.h / roleCellRaw.h));
        resolvedSheet = { w: cols * overrideCell.w, h: rows * overrideCell.h };
      }
      if (resolvedCell) {
        const tail = (role.dim_px || "").includes(" per frame") ? " per frame" : "";
        lines.push(`Dimensions: ${resolvedCell.w}x${resolvedCell.h}${tail}${overrideCell ? " (per-asset _cell_dim override)" : ""}`);
      }
      if (resolvedSheet) lines.push(`Sheet: ${resolvedSheet.w}x${resolvedSheet.h}`);
      if (role.format) lines.push(`Format: ${role.format}`);
      if (role.framing) lines.push(`Framing: ${role.framing}`);
      if (role.background) lines.push(`Background: ${role.background}`);
      if (role.transparent_bg === true) lines.push("Background: transparent alpha (no baked backdrop)");
      if (role.baked_shadow) lines.push(`Shadow: ${typeof role.baked_shadow === "string" ? role.baked_shadow : "small soft baked drop at base"}`);
      if (role.facing) lines.push(`Facing: ${role.facing}`);
      if (role.tileability) lines.push(`Tileability: ${role.tileability}`);
      if (role.negative_space) lines.push(`Negative space: ${role.negative_space}`);
      if (role.lighting) lines.push(`Lighting: ${role.lighting}`);
    }
    if (anchor) lines.push(`Anchor: ${typeof anchor.anchor_px === "string" ? anchor.anchor_px : `pixel (${anchor.anchor_px.join(",")})`} — ${anchor.rule}`);
    if (palette) {
      lines.push("");
      lines.push(`Palette (${asset._palette}, mood: ${palette.mood ?? ""}):`);
      for (const c of palette.primary ?? []) lines.push(`  - ${c.name} ${c.hex} — ${c.use}`);
      if (palette.secondary?.length) {
        lines.push("Palette (secondary):");
        for (const c of palette.secondary) lines.push(`  - ${c.name} ${c.hex} — ${c.use}`);
      }
      if (palette.forbidden) lines.push(`Forbidden colors: ${palette.forbidden}`);
    }
    // Chroma profile is locked at the pack/asset level (manifest
    // `_defaults._chroma` or per-asset `_chroma` override). The codex
    // agent MUST pass this value verbatim to `assets:seed-template
    // --chroma=...` and the `image_gen` background suffix; do not
    // re-derive it from the palette. The boundary color of each
    // profile chews the wrong palette under the 50 % flatten pass:
    //   green   → magenta boundary  (safe for warm palettes)
    //   magenta → yellow  boundary  (chews fire-yellow / gold / bright orange)
    //   blue    → yellow  boundary  (chews fire-yellow / gold / bright orange)
    if (asset._chroma) {
      lines.push("");
      lines.push(`Chroma profile: ${asset._chroma} (manifest-locked — pass verbatim to assets:seed-template --chroma=${asset._chroma})`);
    }
    if (role?.uses_animation_template && sg.animation_template) {
      const budget = asset._frame_budget ?? "target";
      const tpl = sg.animation_template;
      lines.push("");
      lines.push(`Frame budget: ${budget}`);
      if (budget === "minimum" && tpl.minimum_viable_pattern) {
        const pat = tpl.minimum_viable_pattern;
        lines.push(`(${pat.unique_painted_cells} painted cells produce ${pat.total_played_frames} played frames via cell-index reuse — engine plays whatever the unit's animset.json declares.)`);
        lines.push(`Sheet layout: ${pat.sheet_layout}`);
        lines.push(`Grid indexing: ${pat.grid_indexing}`);
        if (pat.generation_strategy) {
          lines.push(`Generation strategy: ${pat.generation_strategy}`);
        }
        lines.push("Paint ONLY these cells (the other 24 stay fully transparent):");
        for (const c of pat.painted_cells) {
          const where = c.pixel_offset ? c.pixel_offset : `(${c.row} row, col ${c.col})`;
          lines.push(`  - cell index ${c.index} ${where}: ${c.intent}`);
          if (c.ai_pose_directive) {
            lines.push(`      AI pose directive: ${c.ai_pose_directive}`);
          }
        }
        lines.push("Animation sequences (frame index arrays reuse painted cells):");
        for (const s of pat.sequences) {
          lines.push(`  - ${s.name}: frames ${JSON.stringify(s.frames)} @ ${s.fps} fps, loop=${s.loop} — ${s.intent}`);
        }
        if (pat.upgrade_path) {
          lines.push("");
          lines.push(`Upgrade path: ${pat.upgrade_path}`);
        }
      } else if (budget === "polish" && tpl.polish_pattern) {
        const pat = tpl.polish_pattern;
        lines.push(`(Polish tier — ${pat.guidance})`);
        lines.push(`Suggested per-sequence frame counts: ${JSON.stringify(pat.suggested_sequence_lengths)}`);
        lines.push(`Total played frames typical: ${pat.total_frames_typical}`);
        lines.push(`Baseline sheet layout (extend rows as needed for longer sequences): ${tpl.sheet_layout}`);
        lines.push("Baseline animation sequences (expand any with more frames):");
        for (const s of tpl.sequences) {
          lines.push(`  - ${s.name} (row ${s.row}, ${s.frames}+ frames @ ${s.fps} fps, loop=${s.loop}): ${s.pose_intent}`);
        }
        if (pat.added_sequences_optional?.length) {
          lines.push("Optional extra sequences for this unit:");
          for (const seq of pat.added_sequences_optional) {
            lines.push(`  - ${seq.name}: ${seq.purpose}`);
          }
        }
      } else {
        lines.push("Sprite sheet layout:");
        lines.push(`  ${tpl.sheet_layout}`);
        lines.push("Animation sequences:");
        for (const s of tpl.sequences) {
          lines.push(`  - ${s.name} (row ${s.row}, ${s.frames} frames @ ${s.fps} fps, loop=${s.loop}): ${s.pose_intent}`);
        }
      }
    }
  } else if (category === "music") {
    lines.push(tmpl.music_prefix ?? "");
    lines.push("");
    const m = sg.music?.global ?? {};
    if (m.instrumentation) lines.push(`Instrumentation: ${m.instrumentation}`);
    if (m.tempo_range_bpm) lines.push(`Tempo range: ${m.tempo_range_bpm} BPM`);
    if (m.key_target) lines.push(`Key: ${m.key_target}`);
    if (m.loop_technique) lines.push(`Loop: ${m.loop_technique}`);
    if (m.loudness_target) lines.push(`Loudness: ${m.loudness_target}`);
    const per = sg.music?.per_track_intent?.[asset.id];
    if (per) {
      lines.push("");
      lines.push(`This track:`);
      lines.push(`  mood:    ${per.mood ?? ""}`);
      lines.push(`  tempo:   ${per.tempo_bpm ?? ""} BPM`);
      lines.push(`  key:     ${per.key ?? ""}`);
      lines.push(`  lead:    ${per.lead ?? ""}`);
      lines.push(`  shape:   ${per.structure ?? ""}`);
      if (per.reference) lines.push(`  ref:     ${per.reference}`);
    }
    if (asset._durationMs) lines.push(`Duration target: ${asset._durationMs} ms (cap 60000 ms)`);
  } else if (category === "sfx") {
    lines.push(tmpl.sfx_prefix ?? "");
    lines.push("");
    const s = sg.audio_sfx?.global ?? {};
    if (s.style) lines.push(`Style: ${s.style}`);
    if (s.synthesis) lines.push(`Synthesis: ${s.synthesis}`);
    if (s.channels) lines.push(`Channels policy: ${s.channels}`);
    if (s.peak_dBFS) lines.push(`Peak: ${s.peak_dBFS}`);
    if (s.consistency_rule) lines.push(`Consistency: ${s.consistency_rule}`);
    if (asset.kind === "ambient" && sg.audio_sfx?.ambient_loops) {
      lines.push(`Ambient: ${sg.audio_sfx.ambient_loops.loop_technique}`);
    }
    if (asset._durationMs) lines.push(`Duration target: ${asset._durationMs} ms`);
    if (asset._channels) lines.push(`Channels: ${asset._channels}`);
    if (asset._sampleRate) lines.push(`Sample rate: ${asset._sampleRate} Hz`);
  }

  // Subject — explicit per-asset details
  if (asset._subject || asset._desc) {
    lines.push("");
    lines.push("Subject (what this specific asset depicts):");
    if (asset._subject && typeof asset._subject === "object") {
      for (const [k, v] of Object.entries(asset._subject)) lines.push(`  - ${k}: ${v}`);
    }
    if (asset._desc) lines.push(`  - description: ${asset._desc}`);
    if (asset._notes) lines.push(`  - notes: ${asset._notes}`);
  }

  // Cross-reference (icons that reuse a sprite's subject)
  if (asset._subject_ref) {
    const ref = allAssets.find((a) => a.id === asset._subject_ref);
    lines.push("");
    lines.push(`Subject inherited from: ${asset._subject_ref}`);
    if (ref?._subject) {
      lines.push("Inherited details:");
      for (const [k, v] of Object.entries(ref._subject)) lines.push(`  - ${k}: ${v}`);
    }
  }

  lines.push("");
  lines.push(category === "visual" ? tmpl.visual_suffix : category === "music" ? tmpl.music_suffix : tmpl.sfx_suffix);
  return formatList(lines);
}

function filterPool(pool, flags) {
  let out = pool;
  if (flags.pack) out = out.filter((a) => a._pack === flags.pack);
  if (flags.kind) out = out.filter((a) => a.kind === flags.kind);
  if (flags.role) out = out.filter((a) => a._role === flags.role);
  if (flags.tier !== undefined) out = out.filter((a) => String(a._tier) === String(flags.tier));
  if (flags.id) out = out.filter((a) => a.id === flags.id);
  return out;
}

function pad(s, n) {
  const str = String(s);
  return str.length >= n ? str : str + " ".repeat(n - str.length);
}

function printPretty(asset, totalRemaining) {
  const lines = [
    `Next asset to generate  (${totalRemaining - 1} more after this)`,
    `  id:        ${asset.id}`,
    `  pack:      ${asset._pack}`,
    `  kind:      ${asset.kind}`,
    `  path:      ${asset.path}`,
  ];
  if (asset._role) lines.push(`  role:      ${asset._role}`);
  if (asset._dim) lines.push(`  dim:       ${asset._dim}`);
  if (asset._frames) lines.push(`  frames:    ${asset._frames}`);
  if (asset._tier) lines.push(`  tier:      ${asset._tier}`);
  if (asset._template) lines.push(`  template:  ${asset._template}`);
  if (asset._durationMs) lines.push(`  duration:  ${asset._durationMs} ms`);
  if (asset._channels) lines.push(`  channels:  ${asset._channels}`);
  if (asset._sampleRate) lines.push(`  rate:      ${asset._sampleRate} Hz`);
  if (asset._desc) lines.push(`  desc:      ${asset._desc}`);
  if (asset._notes) lines.push(`  notes:     ${asset._notes}`);
  if (asset._events) lines.push(`  events:    ${asset._events.join(", ")}`);
  lines.push("");
  lines.push(`When generated: npm run assets:done -- ${asset.id}`);
  return lines.join("\n");
}

async function cmdNext({ flags }) {
  const manifest = await loadManifest();
  const ledger = await loadLedger();
  const all = flattenAssets(manifest);
  const pending = all.filter((a) => !ledger.done[a.id]);
  const pool = filterPool(pending, flags);
  if (pool.length === 0) {
    if (pending.length === 0) {
      process.stderr.write("All assets generated.\n");
    } else {
      process.stderr.write(`No assets match the filter (${pending.length} pending overall).\n`);
    }
    process.exit(0);
  }
  const next = pool[0];
  if (flags["id-only"]) {
    process.stdout.write(`${next.id}\n`);
    return;
  }
  if (flags.pretty) {
    process.stdout.write(`${printPretty(next, pool.length)}\n`);
    return;
  }
  if (flags.prompt) {
    process.stdout.write(`${buildPrompt(next, manifest, all)}\n`);
    return;
  }
  // Default: JSON on stdout, human summary on stderr.
  process.stderr.write(`[assets:next] ${next.id} (${next._pack}, ${next.kind}) -> ${next.path}\n`);
  if (next._desc) process.stderr.write(`  ${next._desc}\n`);
  process.stderr.write(`  pending in scope: ${pool.length}  |  overall: ${pending.length}/${all.length}\n`);
  process.stderr.write(`  when done: npm run assets:done -- ${next.id}\n`);
  process.stdout.write(`${JSON.stringify(next, null, 2)}\n`);
}

async function cmdDone({ positional, flags }) {
  const id = positional[0];
  if (!id) {
    process.stderr.write("Usage: assets done <id>\n");
    process.exit(2);
  }
  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  const asset = all.find((a) => a.id === id);
  if (!asset) {
    process.stderr.write(`Unknown asset id: ${id}\n`);
    process.exit(1);
  }
  const ledger = await loadLedger();
  if (ledger.done[id] && !flags.force) {
    process.stderr.write(`Already marked done: ${id}\n`);
  } else {
    ledger.done[id] = { at: new Date().toISOString() };
    if (flags.note) ledger.done[id].note = flags.note;
    await saveLedger(ledger);
    process.stderr.write(`done: ${id}\n`);
  }
  const pending = all.filter((a) => !ledger.done[a.id]);
  if (pending.length === 0) {
    process.stderr.write("All assets generated.\n");
    return;
  }
  process.stderr.write(`next: ${pending[0].id}  (${pending.length - 1} more after)\n`);
}

async function cmdReset({ positional }) {
  const id = positional[0];
  if (!id) {
    process.stderr.write("Usage: assets reset <id>\n");
    process.exit(2);
  }
  const ledger = await loadLedger();
  if (!ledger.done[id]) {
    process.stderr.write(`Not marked done: ${id}\n`);
    process.exit(1);
  }
  delete ledger.done[id];
  await saveLedger(ledger);
  process.stderr.write(`reset: ${id} (back to pending)\n`);
}

async function cmdShow({ positional }) {
  const id = positional[0];
  if (!id) {
    process.stderr.write("Usage: assets show <id>\n");
    process.exit(2);
  }
  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  const asset = all.find((a) => a.id === id);
  if (!asset) {
    process.stderr.write(`Unknown asset id: ${id}\n`);
    process.exit(1);
  }
  const ledger = await loadLedger();
  asset._status = ledger.done[id] ? "done" : "pending";
  if (ledger.done[id]) asset._doneAt = ledger.done[id].at;
  process.stdout.write(`${JSON.stringify(asset, null, 2)}\n`);
}

async function cmdPrompt({ positional, flags }) {
  const manifest = await loadManifest();
  const all = flattenAssets(manifest);
  let asset;
  if (positional[0]) {
    asset = all.find((a) => a.id === positional[0]);
    if (!asset) {
      process.stderr.write(`Unknown asset id: ${positional[0]}\n`);
      process.exit(1);
    }
  } else {
    const ledger = await loadLedger();
    const pending = filterPool(all.filter((a) => !ledger.done[a.id]), flags);
    if (pending.length === 0) {
      process.stderr.write("No pending assets match the filter.\n");
      process.exit(0);
    }
    asset = pending[0];
  }
  process.stdout.write(`${buildPrompt(asset, manifest, all)}\n`);
}

async function cmdStatus({ flags }) {
  const manifest = await loadManifest();
  const ledger = await loadLedger();
  const all = flattenAssets(manifest);
  const done = all.filter((a) => ledger.done[a.id]).length;
  const total = all.length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 1000) / 10;

  const perPack = new Map();
  const perKind = new Map();
  for (const a of all) {
    if (!perPack.has(a._pack)) perPack.set(a._pack, { total: 0, done: 0 });
    if (!perKind.has(a.kind)) perKind.set(a.kind, { total: 0, done: 0 });
    perPack.get(a._pack).total += 1;
    perKind.get(a.kind).total += 1;
    if (ledger.done[a.id]) {
      perPack.get(a._pack).done += 1;
      perKind.get(a.kind).done += 1;
    }
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({
      total, done, pending: total - done, pct,
      perPack: Object.fromEntries(perPack),
      perKind: Object.fromEntries(perKind),
    }, null, 2)}\n`);
    return;
  }

  process.stdout.write(`Overall: ${done} / ${total}  (${pct}%)\n\n`);
  process.stdout.write(`Per pack:\n`);
  for (const [pack, c] of perPack) {
    process.stdout.write(`  ${pad(pack, 22)} ${c.done} / ${c.total}\n`);
  }
  process.stdout.write(`\nPer kind:\n`);
  for (const [kind, c] of perKind) {
    process.stdout.write(`  ${pad(kind, 12)} ${c.done} / ${c.total}\n`);
  }
}

function help() {
  return [
    "assets.mjs - MVP asset generation workflow helper",
    "",
    "Subcommands:",
    "  next   [--pretty] [--id-only] [--prompt] [--pack=<id>] [--kind=<k>] [--role=<r>] [--tier=N]",
    "         Print the next pending asset. Default: JSON on stdout, summary on stderr.",
    "         --prompt: emit the assembled generation prompt instead of JSON.",
    "  prompt [<id>] [--pack=<id>] [--kind=<k>] [--role=<r>] [--tier=N]",
    "         Print the assembled text prompt for an asset (defaults to next pending).",
    "         Composes style_guide + role + palette + subject + suffix into one prompt.",
    "  validate <id> | --all | --pack=<id> [--kind=<k>] [--verbose]",
    "         Check the generated file against the manifest entry:",
    "         file exists, magic bytes, dimensions match role, alpha channel,",
    "         size cap (32 MB), atlas page cap (4096x4096), JSON syntax,",
    "         OGG/MP3 magic bytes, sha256 reconcile.",
    "         Search root: $ASSETS_PACK_ROOT, else resources/packs, then content-schema/examples/packs.",
    "  assemble <sprite-id> (--strip-a=<A.png> --strip-b=<B.png> | --from=<dir>) [--out=<path>] [--no-validate] [--no-animset] [--strict]",
    "         Build a complete unit animation set from AI-generated source frames.",
    "         Two input modes:",
    "           --strip-a + --strip-b  (recommended) Two horizontal strips of 6 poses each.",
    "                                  Strip A = idle + locomotion (cells 0-5, row 0).",
    "                                  Strip B = combat + death     (cells 6-11, row 1).",
    "                                  Each strip should be 3:1 aspect (gpt-image-2 max);",
    "                                  the assembler verifies and emits ASPECT_OFF_STRIP=<A|B>",
    "                                  warnings if off. Magick -crop 6x1@ slices each strip",
    "                                  into 6 equal cells.",
    "           --from=<dir>           One PNG per cell at <dir>/cell-<i>.png (12 cells).",
    "                                  Separate per-pose generation; better individual prompt",
    "                                  control, more character-identity drift between cells.",
    "         Currently supports _frame_budget=minimum on creature-sprite role (12 cells).",
    "         Outputs:",
    "           - <pack>/<sprite.path>      576x480 RGBA sheet (rows 0-1 = 12 painted cells)",
    "           - <pack>/<animset.path>     <unit>.anim.json with all 5 sequences",
    "                                       (idle/move/attack/hit/death) referencing those",
    "                                       12 cells, events with <entity> → unit slug.",
    "         Skip animset emission with --no-animset. Runs validate on both unless --no-validate.",
    "         With --strict: exit 1 if any cell's content touches the cell boundary (padLeft<=1",
    "         or padRight<=1 px) — signals the AI packed poses too tight and Codex should",
    "         re-generate the strip with stricter gutters. Emits CLIP_CELL=<i> lines that",
    "         the retry loop can parse to tell the AI which cells failed.",
    "         Requires `magick` (ImageMagick v7).",
    "  done   <id> [--note=<text>] [--force]",
    "         Mark an asset as generated; prints the new next-up.",
    "  reset  <id>",
    "         Undo a 'done' mark (back to pending).",
    "  show   <id>",
    "         Print one asset's full entry (with current status).",
    "  status [--json]",
    "         Overall progress, plus per-pack and per-kind breakdown.",
    "  flip-cell <strip-path> --cell=<i> --out=<dst> [--cells=<N>]",
    "         Mirror a single cell of a group strip horizontally (Codex-callable QC tool).",
    "  override-cell <asset-id> --cell=<i> [--target-fill=<f>] [--padding-px=<n>] [--direction=left|right]",
    "         Append/update a per-cell override on an asset's _painted_cells_overrides map.",
    "  regen-group <asset-id> --group=<name> [--dry-run]",
    "         Re-run the codex driver scoped to one group strip (Phase 1: dry-run only).",
    "  eval-animation <strip-path> --group=<name> [--cells=<N>] [--facing=left|right] [--json]",
    "         Heuristic animation evaluator: direction / walk-cycle / attack / anatomy variance.",
    "  qc-group <asset-id> --group=<name> --strip=<path> [--cells=<N>] [--facing=left|right]",
    "                       [--max-retries=<N>] [--debug-dir=<path>] [--json]",
    "         Per-group QC loop: eval-animation → auto-decide → flip/override/regen → re-eval. ",
    "  eval-sheet <asset-id> [--sheet=<path>] [--codex-bin=<path>] [--sandbox=<mode>]",
    "                       [--bypass-approvals] [--timeout=<s>] [--dry-prompt] [--json]",
    "                       [--no-debug-bundle] [--debug-dir=<path>] [--out=<json>]",
    "         Vision-LLM QC over the assembled sheet. Measures per-cell bboxes, sends",
    "         the sheet image + cell intents to Codex, parses rescale/flip/override",
    "         actions for the driver to apply. --dry-prompt builds the prompt without",
    "         spawning Codex (for prompt-debugging / tests).",
    "",
    "Examples:",
    "  npm run assets:status",
    "  npm run assets:next",
    "  npm run assets:next -- --pretty",
    "  npm run assets:next -- --pack=core --kind=tile",
    "  npm run assets:next -- --tier=1",
    "  npm run assets:done -- unit:ash_scout:sprite",
    "  npm run assets:done -- unit:ash_scout:sprite --note=\"gen via midjourney v6\"",
    "",
    `Manifest: ${MANIFEST_REL}`,
    `Ledger:   ${LEDGER_REL}`,
  ].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(`${help()}\n`);
    return;
  }
  const { cmd, flags, positional } = parseArgs(argv);
  switch (cmd) {
    case "next":     await cmdNext({ flags }); return;
    case "done":     await cmdDone({ positional, flags }); return;
    case "reset":    await cmdReset({ positional }); return;
    case "show":     await cmdShow({ positional }); return;
    case "status":   await cmdStatus({ flags }); return;
    case "prompt":   await cmdPrompt({ positional, flags }); return;
    case "validate": await cmdValidate({ positional, flags }); return;
    case "assemble": await cmdAssemble({ positional, flags }); return;
    case "flip-cell": await cmdFlipCell({ positional, flags }); return;
    case "override-cell": await cmdOverrideCell({ positional, flags }); return;
    case "regen-group": await cmdRegenGroup({ positional, flags }); return;
    case "eval-animation": await cmdEvalAnimation({ positional, flags }); return;
    case "qc-group": await cmdQcGroup({ positional, flags }); return;
    case "eval-sheet": await cmdEvalSheet({ positional, flags }); return;
    default:
      process.stderr.write(`Unknown subcommand: ${cmd}\n\n${help()}\n`);
      process.exit(2);
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    process.stderr.write(`${err.message ?? err}\n`);
    process.exit(1);
  });
}
