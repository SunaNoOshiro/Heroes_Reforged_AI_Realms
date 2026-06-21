// Unit tests for scripts/lib/frame-gate.mjs — the deterministic
// pre-assembly frame gate. All fixtures are hand-crafted alpha byte
// buffers (length = W*H, row-major), so every check is exercised with no
// magick subprocess and a fully reproducible verdict.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  computeFrameKeypoints,
  silhouetteIoU,
  cosineSim,
  gateGroup,
} from "../lib/frame-gate.mjs";

const W = 40;
const H = 40;

const cell = () => Buffer.alloc(W * H);
function rect(buf, x, y, w, h, v = 255) {
  for (let j = y; j < y + h; j += 1) {
    for (let i = x; i < x + w; i += 1) {
      if (i >= 0 && i < W && j >= 0 && j < H) buf[j * W + i] = v;
    }
  }
  return buf;
}
const types = (g) => g.findings.map((f) => f.type);
const hasType = (g, t) => g.findings.some((f) => f.type === t);
const findingFor = (g, t) => g.findings.find((f) => f.type === t);

describe("computeFrameKeypoints", () => {
  test("measures mass, centroid, bbox, extent, leg-band, left/right split", () => {
    const k = computeFrameKeypoints(rect(cell(), 10, 10, 20, 20), W, H);
    assert.equal(k.mass, 400);
    assert.equal(k.centroid.x, 19.5);
    assert.equal(k.centroid.y, 19.5);
    assert.deepEqual(k.bbox, { x: 10, y: 10, w: 20, h: 20 });
    assert.equal(k.top, 10);
    assert.equal(k.bottom, 29);
    // bottom 30% = rows 28..39; the block covers rows 28,29 → 2*20 px.
    assert.equal(k.legBandMass, 40);
    // symmetric block straddling the x=20 midline → even split.
    assert.equal(k.leftMass, 200);
    assert.equal(k.rightMass, 200);
    // profile is a normalized distribution → sums to 1.
    const sum = k.profile.reduce((s, v) => s + v, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
  });

  test("empty buffer → zero mass, null centroid/bbox", () => {
    const k = computeFrameKeypoints(cell(), W, H);
    assert.equal(k.mass, 0);
    assert.equal(k.centroid, null);
    assert.equal(k.bbox, null);
  });
});

describe("silhouetteIoU + cosineSim", () => {
  test("IoU is 1 for identical, 0 for disjoint", () => {
    const a = rect(cell(), 10, 10, 10, 10);
    const b = rect(cell(), 10, 10, 10, 10);
    const c = rect(cell(), 25, 25, 10, 10);
    assert.equal(silhouetteIoU(a, b), 1);
    assert.equal(silhouetteIoU(a, c), 0);
  });

  test("cosineSim: identical→1, orthogonal→0, both-zero→1", () => {
    assert.ok(Math.abs(cosineSim([1, 2, 3], [1, 2, 3]) - 1) < 1e-9);
    assert.equal(cosineSim([1, 0], [0, 1]), 0);
    assert.equal(cosineSim([0, 0], [0, 0]), 1);
  });
});

describe("gateGroup — structural defects", () => {
  test("MISSING: a blank cell is flagged and blocks", () => {
    const g = gateGroup({
      groupName: "idle",
      cellAlphaBuffers: [
        rect(cell(), 10, 10, 20, 20),
        rect(cell(), 11, 10, 20, 20),
        cell(), // blank
      ],
      cellW: W, cellH: H,
    });
    const miss = findingFor(g, "MISSING");
    assert.ok(miss, `expected MISSING, got ${types(g)}`);
    assert.deepEqual(miss.cells, [2]);
    assert.equal(g.blocking, true);
  });

  test("SCALE_OUTLIER: a much-bigger pose is flagged", () => {
    const g = gateGroup({
      groupName: "idle",
      cellAlphaBuffers: [
        rect(cell(), 10, 10, 20, 20), // 400
        rect(cell(), 11, 10, 20, 20), // 400
        rect(cell(), 5, 5, 30, 30),   // 900 → 2.25× median
      ],
      cellW: W, cellH: H,
    });
    const sc = findingFor(g, "SCALE_OUTLIER");
    assert.ok(sc, `expected SCALE_OUTLIER, got ${types(g)}`);
    assert.deepEqual(sc.cells, [2]);
    assert.equal(g.blocking, true);
  });

  test("DUPLICATE (non-idle): identical adjacent frames flagged", () => {
    const g = gateGroup({
      groupName: "generic",
      cellAlphaBuffers: [
        rect(cell(), 10, 10, 20, 20),
        rect(cell(), 10, 10, 20, 20), // identical to cell 0
        rect(cell(), 5, 12, 28, 16),  // distinct
      ],
      cellW: W, cellH: H,
    });
    const dup = findingFor(g, "DUPLICATE");
    assert.ok(dup, `expected DUPLICATE, got ${types(g)}`);
    assert.deepEqual(dup.cells, [0, 1]);
    assert.equal(g.blocking, true);
  });

  test("idle: three pixel-identical cells flagged as duplicates", () => {
    const same = () => rect(cell(), 10, 10, 20, 20);
    const g = gateGroup({
      groupName: "idle",
      cellAlphaBuffers: [same(), same(), same()],
      cellW: W, cellH: H,
    });
    const dups = g.findings.filter((f) => f.type === "DUPLICATE");
    assert.equal(dups.length, 2, `expected 2 idle duplicates, got ${types(g)}`);
  });

  test("idle: subtly different cells are NOT flagged", () => {
    const g = gateGroup({
      groupName: "idle",
      cellAlphaBuffers: [
        rect(cell(), 10, 10, 20, 20),
        rect(cell(), 13, 10, 20, 20),
        rect(cell(), 16, 10, 20, 20),
      ],
      cellW: W, cellH: H,
    });
    assert.equal(g.findings.length, 0, `expected no findings, got ${types(g)}`);
    assert.equal(g.blocking, false);
  });
});

describe("gateGroup — phase motion", () => {
  test("death: progressive collapse passes", () => {
    const g = gateGroup({
      groupName: "death",
      cellAlphaBuffers: [
        rect(cell(), 14, 8, 12, 22),  // standing: top 8, tall+narrow
        rect(cell(), 10, 16, 20, 14), // falling: top 16, wider
        rect(cell(), 6, 24, 28, 10),  // lying: top 24, widest+flat
      ],
      cellW: W, cellH: H,
    });
    assert.ok(!hasType(g, "DEATH_NOT_PROGRESSIVE"), `unexpected: ${types(g)}`);
  });

  test("death: a frame rising back up breaks progression", () => {
    const g = gateGroup({
      groupName: "death",
      cellAlphaBuffers: [
        rect(cell(), 14, 8, 12, 22),  // top 8
        rect(cell(), 10, 20, 20, 12), // top 20 (sinking)
        rect(cell(), 13, 10, 14, 18), // top 10 — rises back up
      ],
      cellW: W, cellH: H,
    });
    assert.ok(hasType(g, "DEATH_NOT_PROGRESSIVE"), `expected break, got ${types(g)}`);
  });

  test("locomotion: frozen legs flagged for a quadruped", () => {
    const legs = (buf) => rect(buf, 10, 28, 16, 8); // identical leg band
    const g = gateGroup({
      groupName: "locomotion",
      bodyPlan: "quadruped",
      cellAlphaBuffers: [
        legs(rect(cell(), 8, 6, 10, 20)),
        legs(rect(cell(), 20, 6, 10, 20)), // upper body moved, legs frozen
        legs(rect(cell(), 8, 6, 10, 20)),
      ],
      cellW: W, cellH: H,
    });
    assert.ok(hasType(g, "FROZEN_LEGS"), `expected FROZEN_LEGS, got ${types(g)}`);
  });

  test("locomotion: a flyer skips the leg-band check", () => {
    const legs = (buf) => rect(buf, 10, 28, 16, 8);
    const g = gateGroup({
      groupName: "locomotion",
      bodyPlan: "flyer",
      cellAlphaBuffers: [
        legs(rect(cell(), 8, 6, 10, 20)),
        legs(rect(cell(), 20, 6, 10, 20)),
        legs(rect(cell(), 8, 6, 10, 20)),
      ],
      cellW: W, cellH: H,
    });
    assert.ok(!hasType(g, "FROZEN_LEGS"), `flyer should skip legs, got ${types(g)}`);
  });

  test("combat: a non-peak contact frame is flagged", () => {
    const combat = (reachX) => {
      const b = cell();
      b[4 * W + 30] = 255;       // head top-right → faces right
      rect(b, 18, 10, 8, 16);    // torso
      rect(b, 20, 17, reachX - 20 + 1, 3); // strike limb reaching to reachX
      return b;
    };
    const weak = gateGroup({
      groupName: "combat",
      cellAlphaBuffers: [combat(36), combat(30), combat(34)], // contact shortest
      cellW: W, cellH: H,
    });
    assert.ok(hasType(weak, "WEAK_CONTACT"), `expected WEAK_CONTACT, got ${types(weak)}`);

    const strong = gateGroup({
      groupName: "combat",
      cellAlphaBuffers: [combat(30), combat(38), combat(34)], // contact peak
      cellW: W, cellH: H,
    });
    assert.ok(!hasType(strong, "WEAK_CONTACT"), `unexpected WEAK_CONTACT, got ${types(strong)}`);
  });
});

describe("gateGroup — facing + clean", () => {
  test("facing: minority-facing cell → FLIP, non-blocking", () => {
    const head = (buf, hx) => { buf[4 * W + hx] = 255; return buf; };
    const g = gateGroup({
      groupName: "generic",
      cellAlphaBuffers: [
        head(rect(cell(), 14, 10, 12, 16), 30), // faces right
        head(rect(cell(), 18, 10, 12, 16), 32), // faces right (shifted → distinct)
        head(rect(cell(), 14, 10, 12, 16), 8),  // faces left (minority)
      ],
      cellW: W, cellH: H,
    });
    const flip = findingFor(g, "FLIP");
    assert.ok(flip, `expected FLIP, got ${types(g)}`);
    assert.deepEqual(flip.cells, [2]);
    // FLIP is the only finding here → not blocking (flip-cell handles it).
    assert.equal(g.blocking, false);
  });

  test("a clean, distinct, alternating stride triple yields no findings", () => {
    const loco = (xoff, l1, l2) => {
      const b = rect(cell(), xoff, 8, 18, 18);
      rect(b, l1, 28, 4, 8);
      rect(b, l2, 28, 4, 8);
      return b;
    };
    const g = gateGroup({
      groupName: "locomotion",
      bodyPlan: "quadruped",
      cellAlphaBuffers: [
        loco(8, 8, 20),
        loco(11, 15, 19),
        loco(8, 10, 22),
      ],
      cellW: W, cellH: H,
    });
    assert.equal(g.findings.length, 0, `expected clean, got ${JSON.stringify(g.findings)}`);
    assert.equal(g.blocking, false);
  });
});
