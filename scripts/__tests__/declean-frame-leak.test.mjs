import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { repoRoot } from "../lib/repo-utils.mjs";
import {
  LAYOUT,
  CELL_FRAME_THICKNESS,
  POSE_TARGET_FILL,
} from "../seed-sprite-template.mjs";
import { computeFrameBands } from "../declean-frame-leak.mjs";

function magickInstalled() {
  return spawnSync("magick", ["-version"], { encoding: "utf8" }).status === 0;
}

// Count opaque pixels (alpha >= 1%) in a PNG.
function opaquePixelCount(pngPath) {
  const r = spawnSync("magick", [pngPath, "-channel", "A", "-threshold", "1%", "+channel",
    "-format", "%[fx:int(mean.a*w*h)]", "info:"], { encoding: "utf8" });
  return Number.parseInt(r.stdout.trim(), 10);
}

// Count opaque pixels in a cropped region.
function opaquePixelCountInRegion(pngPath, region) {
  const r = spawnSync("magick", [pngPath, "-crop", region, "+repage",
    "-channel", "A", "-threshold", "1%", "+channel",
    "-format", "%[fx:int(mean.a*w*h)]", "info:"], { encoding: "utf8" });
  return Number.parseInt(r.stdout.trim(), 10);
}

function runDeclean(args) {
  return spawnSync(process.execPath, ["scripts/declean-frame-leak.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

describe("declean-frame-leak", () => {
  test("computeFrameBands: returns 8 bands per cell (4 outer + 4 inner) at expected positions", () => {
    const bands = computeFrameBands({
      cells: 3,
      cellW: LAYOUT.cellW,
      innerX: LAYOUT.innerX,
      innerY: LAYOUT.innerY,
      innerW: LAYOUT.innerW,
      innerH: LAYOUT.innerH,
      poseFill: POSE_TARGET_FILL,
      bandPx: 4,
    });
    assert.equal(bands.length, 24, "expected 8 bands × 3 cells = 24 total");
    // Outer top band of cell 0: starts at innerX-bandPx (= 41), y at innerY-bandPx (= 41)
    const cell0OuterTop = bands[0];
    assert.equal(cell0OuterTop.x, LAYOUT.innerX - 4);
    assert.equal(cell0OuterTop.y, LAYOUT.innerY - 4);
    // Cell 2 outer left band starts at 2 * cellW + innerX - bandPx.
    const cell2OuterLeft = bands[2 * 8 + 2];
    assert.equal(cell2OuterLeft.x, 2 * LAYOUT.cellW + LAYOUT.innerX - 4);
  });

  test("declean kills a fully-opaque gray frame leak inside the bands without touching a saturated blob outside", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "declean-test-"));
    try {
      const fixture = path.join(tmp, "leaked.png");
      // 1086×362 strip with: gray frame rectangles at v5 positions
      // (innerX..innerX+innerW; inner pose-target offset by 20 each side)
      // and a saturated orange blob in cell 0 (well outside the bands).
      const args = [
        "-size", `${LAYOUT.stripW}x${LAYOUT.stripH}`,
        "xc:transparent",
        "-colorspace", "sRGB",
        "-fill", "none",
        "-stroke", "#cccccc",   // neutral gray frame leak
        "-strokewidth", String(CELL_FRAME_THICKNESS),
      ];
      // Three cells, each with outer + inner pose-target rectangle in gray.
      const innerPoseW = Math.floor(LAYOUT.innerW * POSE_TARGET_FILL);
      const innerPoseInset = Math.floor((LAYOUT.innerW - innerPoseW) / 2);
      for (let c = 0; c < 3; c += 1) {
        const x1 = c * LAYOUT.cellW + LAYOUT.innerX;
        const y1 = LAYOUT.innerY;
        const x2 = x1 + LAYOUT.innerW;
        const y2 = y1 + LAYOUT.innerH;
        args.push("-draw", `rectangle ${x1},${y1} ${x2},${y2}`);
        const px1 = x1 + innerPoseInset;
        const py1 = y1 + innerPoseInset;
        const px2 = px1 + innerPoseW;
        const py2 = py1 + innerPoseW;
        args.push("-draw", `rectangle ${px1},${py1} ${px2},${py2}`);
      }
      // Saturated orange blob, centered in cell 0 well INSIDE both frames
      // (radius ~80 from center, frame-inner radius ~115). Survives declean.
      args.push("-fill", "#FF4400", "-stroke", "none",
        "-draw", `circle 181,181 181,261`);
      args.push(`PNG32:${fixture}`);
      const m = spawnSync("magick", args, { encoding: "utf8" });
      assert.equal(m.status, 0, m.stderr);

      const opaqueBefore = opaquePixelCount(fixture);
      // Blob is a circle r=80 → area ≈ 20106. Frame perimeter pixels per
      // cell ≈ 2 outlines × ~4 px stroke × ~544 perimeter ≈ 4350.
      // Three cells → ~13050 frame pixels + 20106 blob ≈ 33000+.
      assert.ok(opaqueBefore > 25000, `expected >25k opaque before declean, got ${opaqueBefore}`);

      // Run declean, output to a new file (preserve fixture for comparison).
      const cleaned = path.join(tmp, "cleaned.png");
      const r = runDeclean([`--in=${fixture}`, `--out=${cleaned}`, "--cells=3", "--json"]);
      assert.equal(r.status, 0, `declean failed: ${r.stderr}`);

      // Frame pixels gone.
      const opaqueAfter = opaquePixelCount(cleaned);
      assert.ok(opaqueAfter < opaqueBefore * 0.7,
        `expected ≥30% drop, got ${opaqueBefore} → ${opaqueAfter}`);

      // Blob area preserved: count opaque pixels in a 200x200 box centered
      // on the blob, comparing before vs after.
      const blobRegion = `160x160+101+101`;
      const blobBefore = opaquePixelCountInRegion(fixture, blobRegion);
      const blobAfter = opaquePixelCountInRegion(cleaned, blobRegion);
      assert.ok(blobAfter > blobBefore * 0.95,
        `blob area should be preserved within 5%; before=${blobBefore} after=${blobAfter}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("declean kills a low-alpha soft-matte halo in the band region", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "declean-halo-"));
    try {
      const fixture = path.join(tmp, "halo.png");
      // 1086×362 strip with a faint green rectangle outline (alpha ~25/255,
      // simulating chroma-key soft-matte residue) at the v5 frame positions.
      // No character — just halo.
      const haloAlpha = 25;
      const args = [
        "-size", `${LAYOUT.stripW}x${LAYOUT.stripH}`,
        "xc:transparent",
        "-colorspace", "sRGB",
        "-fill", "none",
        "-stroke", `rgba(0,229,0,${haloAlpha / 255})`,
        "-strokewidth", String(CELL_FRAME_THICKNESS),
      ];
      for (let c = 0; c < 3; c += 1) {
        const x1 = c * LAYOUT.cellW + LAYOUT.innerX;
        const y1 = LAYOUT.innerY;
        const x2 = x1 + LAYOUT.innerW;
        const y2 = y1 + LAYOUT.innerH;
        args.push("-draw", `rectangle ${x1},${y1} ${x2},${y2}`);
      }
      args.push(`PNG32:${fixture}`);
      const m = spawnSync("magick", args, { encoding: "utf8" });
      assert.equal(m.status, 0, m.stderr);

      const opaqueBefore = opaquePixelCount(fixture);
      assert.ok(opaqueBefore > 5000, `expected halo present, got ${opaqueBefore}`);

      const r = runDeclean([`--in=${fixture}`, "--in-place", "--cells=3"]);
      assert.equal(r.status, 0, `declean failed: ${r.stderr}`);

      const opaqueAfter = opaquePixelCount(fixture);
      assert.ok(opaqueAfter < opaqueBefore * 0.1,
        `expected ≥90% halo killed; before=${opaqueBefore} after=${opaqueAfter}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("declean is idempotent — re-running on a clean strip is a no-op", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "declean-idem-"));
    try {
      const fixture = path.join(tmp, "clean.png");
      // Clean strip — just a saturated orange blob inside each cell, well
      // away from the frame bands.
      const args = [
        "-size", `${LAYOUT.stripW}x${LAYOUT.stripH}`,
        "xc:transparent",
        "-colorspace", "sRGB",
        "-fill", "#FF4400",
      ];
      for (let c = 0; c < 3; c += 1) {
        const xCenter = c * LAYOUT.cellW + LAYOUT.cellW / 2;
        args.push("-draw", `circle ${xCenter},181 ${xCenter},241`);
      }
      args.push(`PNG32:${fixture}`);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const opaqueBefore = opaquePixelCount(fixture);
      const r1 = runDeclean([`--in=${fixture}`, "--in-place", "--cells=3"]);
      assert.equal(r1.status, 0, r1.stderr);
      const opaqueAfterRun1 = opaquePixelCount(fixture);
      const r2 = runDeclean([`--in=${fixture}`, "--in-place", "--cells=3"]);
      assert.equal(r2.status, 0, r2.stderr);
      const opaqueAfterRun2 = opaquePixelCount(fixture);

      assert.equal(opaqueAfterRun1, opaqueAfterRun2,
        "second declean run should not change pixel count");
      assert.ok(opaqueAfterRun1 > opaqueBefore * 0.95,
        `clean strip should be ≥95% preserved; before=${opaqueBefore} after=${opaqueAfterRun1}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("declean scales bands to a 2x strip (e.g. 2172×724 for 3 cells)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "declean-scale-"));
    try {
      const fixture = path.join(tmp, "hiq-leak.png");
      // 2× layout: cellW=724, innerX=90, innerY=90, innerW=544, innerH=544
      const args = [
        "-size", "2172x724",
        "xc:transparent",
        "-colorspace", "sRGB",
        "-fill", "none",
        "-stroke", "#cccccc",
        "-strokewidth", String(CELL_FRAME_THICKNESS * 2),
      ];
      for (let c = 0; c < 3; c += 1) {
        const x1 = c * 724 + 90;
        const y1 = 90;
        const x2 = x1 + 544;
        const y2 = y1 + 544;
        args.push("-draw", `rectangle ${x1},${y1} ${x2},${y2}`);
      }
      args.push(`PNG32:${fixture}`);
      assert.equal(spawnSync("magick", args, { encoding: "utf8" }).status, 0);

      const opaqueBefore = opaquePixelCount(fixture);
      const r = runDeclean([`--in=${fixture}`, "--in-place", "--cells=3", "--json"]);
      assert.equal(r.status, 0, `declean failed: ${r.stderr}`);
      const out = JSON.parse(r.stdout.trim());
      assert.equal(out.scale, 2, `expected scale=2 (2× layout), got ${out.scale}`);

      const opaqueAfter = opaquePixelCount(fixture);
      assert.ok(opaqueAfter < opaqueBefore * 0.3,
        `expected ≥70% halo killed at 2× scale; before=${opaqueBefore} after=${opaqueAfter}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("declean errors out without --in, without --cells, and on mutually-exclusive --out/--in-place", () => {
    let r = runDeclean(["--cells=3", "--in-place"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--in=<png> is required/);

    r = runDeclean(["--in=/tmp/nonexistent.png", "--in-place"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--cells=<N> is required/);

    r = runDeclean(["--in=/tmp/x.png", "--cells=3"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Specify --out=<png> or --in-place/);

    r = runDeclean(["--in=/tmp/x.png", "--cells=3", "--out=/tmp/o.png", "--in-place"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /mutually exclusive/);
  });
});
