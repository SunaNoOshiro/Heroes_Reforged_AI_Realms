import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot, pathExists, readUtf8 } from "./lib/repo-utils.mjs";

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

function magickAvailable() {
  const r = spawnSync("magick", ["-version"], { encoding: "utf8" });
  return r.status === 0;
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

async function cmdAssemble({ positional, flags }) {
  const id = positional[0];
  if (!id) {
    process.stderr.write("Usage: assets assemble <sprite-id> (--strip-a=<A.png> --strip-b=<B.png> | --candidates-a=<a1.png,a2.png> --candidates-b=<b1.png,b2.png> | --from=<dir>) [--out=<path>] [--no-validate] [--no-animset] [--strict] [--cell-size=WxH] [--cell-mode=heuristic|deterministic] [--contact-sheet=<path>] [--pick-report=<path>] [--ai-rejections=<json>]\n");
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
  const haveCandidates = Boolean(candidatesA) || Boolean(candidatesB);
  let haveStrips = Boolean(stripA) || Boolean(stripB);
  const haveExclusiveModes = [haveStrips, Boolean(fromDir), haveCandidates].filter(Boolean).length;
  if (haveExclusiveModes === 0) {
    process.stderr.write("Need ONE of: --strip-a=<A.png> --strip-b=<B.png>, --candidates-a=<csv> --candidates-b=<csv>, or --from=<dir>.\n");
    process.exit(2);
  }
  if (haveExclusiveModes > 1) {
    process.stderr.write("Use ONE of --strip-a/-b, --candidates-a/-b, or --from — not multiple.\n");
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

      // Compute shared scale: the tallest painted region across BOTH strips
      // becomes stripTargetH (=88) pixels; shorter poses (in either strip)
      // scale proportionally. Width overflow (wide poses like death-lying
      // exceeding cellSize.w after the height-locked scale) is handled
      // per-cell at the framing stage via `-resize cellSpec>` — that keeps
      // common tall poses at full cell height and only shrinks the wide
      // outliers, rather than dragging every pose down with them.
      const sharedTrimmedH = Math.max(...stripJobs.map((j) => j.trimmedH || 1));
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
