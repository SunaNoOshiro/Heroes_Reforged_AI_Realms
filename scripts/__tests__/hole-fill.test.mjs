// Unit tests for scripts/lib/hole-fill.mjs — interior-hole detection +
// grassfire inpaint (pure functions, no magick) plus a magick-gated
// round-trip of the repairImageHoles I/O wrapper.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";

import {
  computeHoleMask,
  fillInteriorHolesRGBA,
  repairImageHoles,
  DEFAULT_ALPHA_OPAQUE,
  DEFAULT_MAX_HOLE_AREA_FRAC,
} from "../lib/hole-fill.mjs";

function magickAvailable() {
  return spawnSync("magick", ["-version"], { encoding: "utf8" }).status === 0;
}
const HAS_MAGICK = magickAvailable();

// Build a width×height alpha buffer from a grid of 0/1 (1 = opaque).
function alphaFromGrid(grid) {
  const height = grid.length;
  const width = grid[0].length;
  const a = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      a[y * width + x] = grid[y][x] ? 255 : 0;
    }
  }
  return { a, width, height };
}

// Build an RGBA buffer: opaque solid `color` everywhere, transparent black
// at the listed [x,y] coords.
function rgbaSolid(width, height, color, transparentCoords = []) {
  const bytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    bytes[i * 4] = color[0];
    bytes[i * 4 + 1] = color[1];
    bytes[i * 4 + 2] = color[2];
    bytes[i * 4 + 3] = 255;
  }
  for (const [x, y] of transparentCoords) {
    const i = y * width + x;
    bytes[i * 4] = 0;
    bytes[i * 4 + 1] = 0;
    bytes[i * 4 + 2] = 0;
    bytes[i * 4 + 3] = 0;
  }
  return bytes;
}

describe("computeHoleMask", () => {
  test("detects a single enclosed interior hole", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 0, 1, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 1);
    assert.equal(r.bodyPx, 24);
    assert.equal(r.skippedRegions, 0);
    assert.equal(r.holes[2 * width + 2], 1);
  });

  test("a border-touching transparent pixel is exterior, not a hole", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
      [0, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 0);
    assert.equal(r.bodyPx, 24);
  });

  test("a transparent channel from the border to the centre is exterior", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 0, 1, 1],
      [1, 1, 0, 1, 1],
      [1, 1, 0, 1, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 0);
  });

  test("an oversized enclosed gap is left as a genuine gap (skipped)", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1, 1, 1],
      [1, 0, 0, 0, 1],
      [1, 0, 0, 0, 1],
      [1, 0, 0, 0, 1],
      [1, 1, 1, 1, 1],
    ]);
    // body = 16 px, hole = 9 px; default cap 0.12 × 16 = 1.92 → 9 > 1.92.
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 0);
    assert.equal(r.skippedRegions, 1);
    assert.equal(r.bodyPx, 16);
  });

  test("maxHoleAreaFrac = 0 disables the cap and fills any interior hole", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1, 1, 1],
      [1, 0, 0, 0, 1],
      [1, 0, 0, 0, 1],
      [1, 0, 0, 0, 1],
      [1, 1, 1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height, { maxHoleAreaFrac: 0 });
    assert.equal(r.holePx, 9);
    assert.equal(r.skippedRegions, 0);
  });

  test("two distinct interior holes are both counted", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1, 1, 1],
      [1, 0, 1, 0, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 2);
    assert.equal(r.skippedRegions, 0);
  });

  test("a fully opaque image has no holes", () => {
    const { a, width, height } = alphaFromGrid([
      [1, 1, 1],
      [1, 1, 1],
      [1, 1, 1],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 0);
    assert.equal(r.bodyPx, 9);
  });

  test("a fully transparent image has no body and no holes", () => {
    const { a, width, height } = alphaFromGrid([
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 0);
    assert.equal(r.bodyPx, 0);
  });

  test("alpha threshold: a mid-alpha pixel below DEFAULT_ALPHA_OPAQUE is a hole", () => {
    const width = 5;
    const height = 5;
    const a = new Uint8Array(width * height).fill(255);
    a[2 * width + 2] = 100; // below 128 → transparent → enclosed hole
    const r = computeHoleMask(a, width, height);
    assert.equal(r.holePx, 1);
    // raising the body threshold so 100 counts as body removes the hole
    const r2 = computeHoleMask(a, width, height, { alphaOpaque: 50 });
    assert.equal(r2.holePx, 0);
    assert.equal(r2.bodyPx, 25);
  });
});

describe("fillInteriorHolesRGBA", () => {
  test("fills an enclosed hole with the surrounding body colour", () => {
    const width = 5;
    const height = 5;
    const bytes = rgbaSolid(width, height, [255, 0, 0], [[2, 2]]);
    const res = fillInteriorHolesRGBA(bytes, width, height);
    assert.equal(res.holePx, 1);
    const c = (2 * width + 2) * 4; // centre pixel byte offset
    assert.equal(res.bytes[c], 255);
    assert.equal(res.bytes[c + 1], 0);
    assert.equal(res.bytes[c + 2], 0);
    assert.equal(res.bytes[c + 3], 255);
  });

  test("does not mutate the caller's buffer", () => {
    const width = 5;
    const height = 5;
    const bytes = rgbaSolid(width, height, [255, 0, 0], [[2, 2]]);
    const res = fillInteriorHolesRGBA(bytes, width, height);
    assert.equal(res.holePx, 1); // the returned copy was filled
    assert.equal(bytes[(2 * width + 2) * 4 + 3], 0); // original centre still transparent
  });

  test("leaves exterior (border) transparency untouched", () => {
    const width = 3;
    const height = 3;
    const bytes = rgbaSolid(width, height, [10, 200, 30], [[0, 0]]);
    const res = fillInteriorHolesRGBA(bytes, width, height);
    assert.equal(res.holePx, 0);
    assert.equal(res.bytes[0 * 4 + 3], 0); // corner stays transparent
    assert.equal(res.passes, 0);
  });

  test("a fully opaque image is a no-op (0 holes, 0 passes)", () => {
    const width = 4;
    const height = 4;
    const bytes = rgbaSolid(width, height, [1, 2, 3], []);
    const res = fillInteriorHolesRGBA(bytes, width, height);
    assert.equal(res.holePx, 0);
    assert.equal(res.passes, 0);
    assert.deepEqual([...res.bytes], [...bytes]);
  });

  test("grassfire fills a multi-pixel hole inward over several passes", () => {
    const width = 5;
    const height = 5;
    const inner = [[1, 1], [2, 1], [3, 1], [1, 2], [2, 2], [3, 2], [1, 3], [2, 3], [3, 3]];
    const bytes = rgbaSolid(width, height, [200, 100, 50], inner);
    const res = fillInteriorHolesRGBA(bytes, width, height, { maxHoleAreaFrac: 0 });
    assert.equal(res.holePx, 9);
    assert.ok(res.passes >= 2, `expected >= 2 passes, got ${res.passes}`);
    for (const [x, y] of inner) {
      const i = (y * width + x) * 4;
      assert.equal(res.bytes[i + 3], 255, `pixel ${x},${y} should be opaque`);
      assert.equal(res.bytes[i], 200);
      assert.equal(res.bytes[i + 1], 100);
      assert.equal(res.bytes[i + 2], 50);
    }
  });

  test("an oversized hole is NOT filled (default cap)", () => {
    const width = 5;
    const height = 5;
    const inner = [[1, 1], [2, 1], [3, 1], [1, 2], [2, 2], [3, 2], [1, 3], [2, 3], [3, 3]];
    const bytes = rgbaSolid(width, height, [255, 255, 255], inner);
    const res = fillInteriorHolesRGBA(bytes, width, height);
    assert.equal(res.holePx, 0);
    assert.equal(res.skippedRegions, 1);
    assert.equal(res.passes, 0);
    assert.equal(res.bytes[(2 * width + 2) * 4 + 3], 0); // centre still transparent
  });

  test("throws when the buffer is too small for the dimensions", () => {
    assert.throws(() => fillInteriorHolesRGBA(new Uint8Array(4), 2, 2), /buffer too small/);
  });
});

describe("module constants", () => {
  test("exports the documented defaults", () => {
    assert.equal(DEFAULT_ALPHA_OPAQUE, 128);
    assert.ok(DEFAULT_MAX_HOLE_AREA_FRAC > 0 && DEFAULT_MAX_HOLE_AREA_FRAC < 1);
  });
});

describe("repairImageHoles (magick I/O wrapper)", () => {
  test("returns identify-failed for a missing input", { skip: !HAS_MAGICK }, () => {
    const r = repairImageHoles("/no/such/file__hole.png", "/tmp/_unused_holefill.png");
    assert.equal(r.ok, false);
    assert.equal(r.reason, "identify-failed");
  });

  test("round-trips a real PNG and fills its interior hole", { skip: !HAS_MAGICK }, () => {
    const width = 5;
    const height = 5;
    const inner = [[2, 2]];
    const bytes = rgbaSolid(width, height, [123, 45, 67], inner);
    const inPng = `${process.env.TMPDIR || "/tmp"}/_holefill_in_${process.pid}.png`;
    const outPng = `${process.env.TMPDIR || "/tmp"}/_holefill_out_${process.pid}.png`;
    const enc = spawnSync(
      "magick",
      ["-depth", "8", "-size", `${width}x${height}`, "RGBA:-", inPng],
      { input: Buffer.from(bytes) },
    );
    assert.equal(enc.status, 0, "magick encode of fixture failed");
    const r = repairImageHoles(inPng, outPng);
    assert.equal(r.ok, true);
    assert.equal(r.holePx, 1);
    assert.equal(r.bodyPx, 24);
    // the repaired output reads back fully opaque (alpha extract avoids the
    // %[fx:mean.a] quirk on indexed PNGs, which reports 0 for opaque palettes).
    const probe = spawnSync(
      "magick",
      [outPng, "-alpha", "extract", "-format", "%[fx:mean]", "info:"],
      { encoding: "utf8" },
    );
    assert.equal(probe.status, 0);
    assert.equal(Number.parseFloat(probe.stdout.trim()), 1, "all pixels opaque after repair");
  });
});
