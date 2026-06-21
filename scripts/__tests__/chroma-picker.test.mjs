// Unit tests for scripts/lib/chroma-picker.mjs — the pure picker math
// (no magick required) + the empirical re-check (magick-gated, skipped
// when magick isn't installed).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
  DEFAULT_PROFILES,
  DEFAULT_SAFE_THRESHOLD,
  DEFAULT_TIE_EPSILON,
  extractHexColorsFromPrompt,
  rgbDistance,
  pickChromaProfile,
  countCollisionPixels,
  empiricalRecheck,
} from "../lib/chroma-picker.mjs";

function magickInstalled() {
  return spawnSync("magick", ["-version"], { encoding: "utf8" }).status === 0;
}

describe("extractHexColorsFromPrompt", () => {
  test("pulls deduped lowercase hexes", () => {
    const prompt = [
      "Palette (emberwild):",
      "  - ember-orange #F25C29 — glowing embers",
      "  - pyre-red #B82800 — deep flame",
      "  - charcoal #2A2A30 — ashen skin",
      "Palette (secondary):",
      "  - ember-yellow #FFB347 — fire highlight",
      "Signature detail: AURORA-SHEEN pelt — at least 4 distinct hues (azure, violet, teal, ember-orange)",
      "Forbidden colors: pure saturated cyan",
      "  - duplicate-test #F25C29 — should appear only once",
    ].join("\n");
    const out = extractHexColorsFromPrompt(prompt);
    assert.ok(out.includes("#f25c29"));
    assert.ok(out.includes("#b82800"));
    assert.ok(out.includes("#2a2a30"));
    assert.ok(out.includes("#ffb347"));
    // Deduped
    assert.equal(out.filter((h) => h === "#f25c29").length, 1);
    // Lowercased
    for (const h of out) assert.equal(h, h.toLowerCase());
  });

  test("returns [] on non-string input", () => {
    assert.deepEqual(extractHexColorsFromPrompt(null), []);
    assert.deepEqual(extractHexColorsFromPrompt(undefined), []);
    assert.deepEqual(extractHexColorsFromPrompt(123), []);
  });

  test("returns [] when no hexes present", () => {
    assert.deepEqual(extractHexColorsFromPrompt("plain text without colors"), []);
  });
});

describe("rgbDistance", () => {
  test("identical colors → 0", () => {
    assert.equal(rgbDistance("#ff0000", "#ff0000"), 0);
  });

  test("known case: green vs teal ≈ 180", () => {
    const d = rgbDistance("#00ff00", "#008080");
    assert.ok(d > 175 && d < 195, `expected ~180, got ${d}`);
  });

  test("known case: magenta vs violet ~127", () => {
    const d = rgbDistance("#ff00ff", "#8000ff");
    assert.ok(d > 120 && d < 135, `expected ~127, got ${d}`);
  });

  test("invalid hex → +Infinity", () => {
    assert.equal(rgbDistance("nope", "#ff0000"), Number.POSITIVE_INFINITY);
    assert.equal(rgbDistance("#xx0000", "#ff0000"), Number.POSITIVE_INFINITY);
  });
});

describe("pickChromaProfile", () => {
  test("auroral_hound case: teal-dominant palette is maximin-picked correctly + flagged for empirical re-check", () => {
    // Auroral hound pelt: ["#00ffaa", "#8000ff", "#f25c29", "#2a2a30"].
    // Distances:
    //   green:   min #00ffaa = 170
    //   magenta: min #8000ff = 127
    //   blue:    min #8000ff = 128
    // Maximin winner = green (170 is the largest min-distance), which
    // is mathematically correct — the picker can only see the DECLARED
    // palette, not the AI-rendered iridescent highlights that drift
    // toward chroma. The picker's job for this case is to flag
    // safeWithoutEmpirical: false so the driver runs the empirical
    // re-check on the actual reference PNG, where it will see the
    // real collision and swap to magenta.
    const result = pickChromaProfile({
      unitHexes: ["#00ffaa", "#8000ff", "#f25c29", "#2a2a30"],
      manifestPreferred: "green",
    });
    assert.equal(result.chosen, "green",
      `maximin should pick green (largest min-dist); got ${result.chosen} (scores: ${JSON.stringify(result.scores)})`);
    assert.equal(result.safeWithoutEmpirical, false,
      `min-dist 170 < safeThreshold 200 → MUST flag for empirical re-check`);
  });

  test("warm-only palette: ember + charcoal → green safely picked", () => {
    const result = pickChromaProfile({
      unitHexes: ["#f25c29", "#b82800", "#2a2a30", "#e8e0d5", "#d9a441"],
      manifestPreferred: "green",
    });
    assert.equal(result.chosen, "green");
    assert.equal(result.safeWithoutEmpirical, true,
      `warm-only palette should pre-pick as safe (min-dist ≥ ${DEFAULT_SAFE_THRESHOLD})`);
  });

  test("tie-break to manifestPreferred within tieEpsilon", () => {
    // Construct a tie: a unit with only blue body color. green vs
    // magenta vs blue: green min-dist=441, magenta min-dist=441, blue
    // min-dist=0 (collision). green and magenta tie at 441; the picker
    // should default to neither in the regular maximin order, but if
    // green is the manifest preference and magenta wins by < tieEpsilon,
    // it sticks with green.
    //
    // Simpler explicit case: two profiles within 5 RGB on min-dist,
    // manifest prefers the loser → tie-break picks loser.
    const result = pickChromaProfile({
      unitHexes: ["#888888"],  // mid-gray; equidistant from green/magenta (~352 each), blue closer (~285)
      manifestPreferred: "magenta",
      tieEpsilon: DEFAULT_TIE_EPSILON,
    });
    // green vs magenta should be a virtual tie. Manifest prefers
    // magenta, so winner stays magenta.
    assert.equal(result.chosen, "magenta",
      `expected manifest-preference tie-break to magenta; got ${result.chosen} (scores: ${JSON.stringify(result.scores)})`);
  });

  test("empty unitHexes → arbitrary safe pick", () => {
    const result = pickChromaProfile({ unitHexes: [], manifestPreferred: "green" });
    // No body colors → all profiles equally safe. Picker still returns SOMETHING.
    assert.ok(["green", "magenta", "blue"].includes(result.chosen));
    assert.equal(result.safeWithoutEmpirical, true);
  });

  test("throws on non-array unitHexes", () => {
    assert.throws(() => pickChromaProfile({ unitHexes: "not an array" }), /unitHexes/);
  });

  test("scores object includes minDistance + closestHex per profile", () => {
    const result = pickChromaProfile({
      unitHexes: ["#00ffaa"],
      manifestPreferred: null,
    });
    for (const name of Object.keys(DEFAULT_PROFILES)) {
      assert.ok(typeof result.scores[name]?.minDistance === "number",
        `scores.${name}.minDistance missing`);
      assert.equal(result.scores[name].closestHex, "#00ffaa");
    }
  });
});

describe("empiricalRecheck (magick-gated)", () => {
  test("body inside green's fuzz radius: green unsafe, magenta suggested", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-empirical-"));
    try {
      const alphaPng = path.join(tmp, "lime-body.png");
      // Synthetic creature with body color inside green's fuzz radius
      // (tolerance=80 RGB). Use #40ff40 (distance ~92 from #00ff00 —
      // borderline; use #20ff20 distance ~46 to be safely inside).
      // 100×100 body on 200×200 transparent background.
      const r = spawnSync("magick", [
        "-size", "200x200",
        "xc:none",
        "-fill", "#20ff20",  // ~46 RGB from green chroma — inside fuzz
        "-draw", "rectangle 50,50 150,150",
        alphaPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick failed: ${r.stderr}`);
      const score = countCollisionPixels({ alphaPng, chromaHex: "#00ff00" });
      assert.ok(score && typeof score.collisionPx === "number");
      assert.ok(score.bodyPx > 0, "body pixels must be > 0");
      assert.ok(score.collisionPx > 0, `green should collide with lime body; got ${score.collisionPx}`);

      const recheck = empiricalRecheck({
        alphaPng,
        currentChroma: "green",
      });
      assert.equal(recheck.safe, false, `green should be unsafe for lime body; reason: ${recheck.reason}`);
      assert.ok(["magenta", "blue"].includes(recheck.suggested),
        `should suggest a safer alternative; got ${recheck.suggested}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("ember-warm body: green is safe (no swap)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-empirical-warm-"));
    try {
      const alphaPng = path.join(tmp, "ember-body.png");
      const r = spawnSync("magick", [
        "-size", "200x200",
        "xc:none",
        "-fill", "#f25c29",   // ember-orange — distance ~295 from green, well outside fuzz
        "-draw", "rectangle 50,50 150,150",
        alphaPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0);
      const recheck = empiricalRecheck({ alphaPng, currentChroma: "green" });
      assert.equal(recheck.safe, true, `ember-orange body should be safe under green chroma; got: ${recheck.reason}`);
      assert.equal(recheck.suggested, null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("missing currentChroma throws", () => {
    assert.throws(() => empiricalRecheck({ alphaPng: "/dev/null" }), /currentChroma/);
  });
});

// RAW-mode recheck (2026-05-30): the bug was that the driver measured the
// POST-key reference, where over-extraction casualties are already erased
// to transparent → always "safe" → never swaps (the "transparent head").
// RAW mode defines body by EXCLUDING the solid chroma fill so casualties
// on the pre-key image are visible, and a relative-improvement gate trips
// even when the eaten fraction is below the absolute 2% floor.
describe("countCollisionPixels RAW mode (magick-gated)", () => {
  test("excludes the solid fill and counts only drifted body pixels", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-raw-"));
    try {
      // A RAW reference: solid green fill, a large SAFE (charcoal) body,
      // and a small patch that DRIFTS toward green (the iridescent fur
      // the key would erase). No transparency — alpha is fully opaque.
      const rawPng = path.join(tmp, "raw.png");
      const r = spawnSync("magick", [
        "-size", "400x400", "xc:#00ff00",
        "-fill", "#2a2a30", "-draw", "rectangle 50,50 349,349",   // 300x300 charcoal body
        "-fill", "#30ff30", "-draw", "rectangle 100,100 124,124", // 25x25 ~68 RGB drift toward green
        rawPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick failed: ${r.stderr}`);

      const raw = countCollisionPixels({ alphaPng: rawPng, chromaHex: "#00ff00", backgroundHex: "#00ff00" });
      const alpha = countCollisionPixels({ alphaPng: rawPng, chromaHex: "#00ff00" });
      // RAW mode drops the ~70k green-fill pixels from the body count
      // (400x400 − 300x300 body = 70000 fill pixels excluded)…
      assert.ok(raw.bodyPx < alpha.bodyPx, `raw body ${raw.bodyPx} should exclude the fill (alpha body ${alpha.bodyPx})`);
      assert.ok(alpha.bodyPx - raw.bodyPx > 60000, `~70k green-fill px should be excluded; delta=${alpha.bodyPx - raw.bodyPx}`);
      // …and from the collision count, leaving only the drifted patch.
      assert.ok(raw.collisionPx > 500 && raw.collisionPx < 800, `expected ~625 drifted px, got ${raw.collisionPx}`);
      assert.ok(alpha.collisionPx > 50000, `alpha mode wrongly counts the green fill as collision: ${alpha.collisionPx}`);
      // The eaten fraction is real but small — UNDER the 2% absolute floor.
      assert.ok(raw.fraction < 0.02, `drift should be under the 2% floor, got ${raw.fraction}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("empiricalRecheck RAW mode + relative trigger (magick-gated)", () => {
  test("swaps on a sub-2% drift when another chroma is far safer", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-rel-"));
    try {
      const rawPng = path.join(tmp, "raw.png");
      const r = spawnSync("magick", [
        "-size", "400x400", "xc:#00ff00",
        "-fill", "#2a2a30", "-draw", "rectangle 50,50 349,349",
        "-fill", "#30ff30", "-draw", "rectangle 100,100 124,124",
        rawPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick failed: ${r.stderr}`);

      const recheck = empiricalRecheck({ alphaPng: rawPng, currentChroma: "green", backgroundHex: "#00ff00" });
      assert.equal(recheck.safe, false, `green should be flagged via the relative gate; reason: ${recheck.reason}`);
      assert.ok(["magenta", "blue"].includes(recheck.suggested), `should suggest a safer chroma; got ${recheck.suggested}`);
      assert.match(recheck.reason, /\[relative\]/, "the relative gate (not absolute) should have fired");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("relImprovementFactor <= 0 disables the relative gate (driver default)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-rel0-"));
    try {
      const rawPng = path.join(tmp, "raw.png");
      // Same sub-2% green-drift fixture the relative gate swaps on above.
      const r = spawnSync("magick", [
        "-size", "400x400", "xc:#00ff00",
        "-fill", "#2a2a30", "-draw", "rectangle 50,50 349,349",
        "-fill", "#30ff30", "-draw", "rectangle 100,100 124,124",
        rawPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick failed: ${r.stderr}`);
      // Default factor flags it (the alternative reads ~0px on the green-bled
      // image — exactly the bleed artifact the driver must NOT chase).
      const on = empiricalRecheck({ alphaPng: rawPng, currentChroma: "green", backgroundHex: "#00ff00" });
      assert.equal(on.safe, false, "sanity: default factor still flags the drift");
      // The driver passes relImprovementFactor:0 → the relative gate is OFF,
      // so the sub-2% casualty is left for the assembler's interior-hole fill
      // instead of triggering a bleed-driven swap/regen bounce.
      const off = empiricalRecheck({ alphaPng: rawPng, currentChroma: "green", backgroundHex: "#00ff00", relImprovementFactor: 0 });
      assert.equal(off.safe, true, `relImprovementFactor:0 must disable the relative gate; got: ${off.reason}`);
      assert.equal(off.suggested, null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("RAW-mode green stays safe for an all-warm body (no spurious swap)", async (t) => {
    if (!magickInstalled()) {
      t.skip("ImageMagick (magick) not installed");
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chroma-rawsafe-"));
    try {
      const rawPng = path.join(tmp, "raw.png");
      // Solid green fill + ember body far from every chroma. Nothing the
      // green key would erase → must NOT swap.
      const r = spawnSync("magick", [
        "-size", "300x300", "xc:#00ff00",
        "-fill", "#f25c29", "-draw", "rectangle 60,60 240,240",
        rawPng,
      ], { encoding: "utf8" });
      assert.equal(r.status, 0, `magick failed: ${r.stderr}`);
      const recheck = empiricalRecheck({ alphaPng: rawPng, currentChroma: "green", backgroundHex: "#00ff00" });
      assert.equal(recheck.safe, true, `ember body should stay safe; got: ${recheck.reason}`);
      assert.equal(recheck.suggested, null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
