// Unit tests for scripts/lib/chroma-rekey.mjs — the general chroma re-key
// argument builder. Pure (no magick); asserts the key color is resolved from
// the manifest chroma (not hardcoded) and the despill ADAPTS to whichever
// channels are high in the key (green/magenta/blue).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  resolveKeyHex,
  buildDespillArgs,
  buildHueKillArgs,
  buildRekeyArgs,
  CHROMA_HEX,
  DEFAULT_REKEY_FUZZ_PCT,
} from "../lib/chroma-rekey.mjs";

describe("resolveKeyHex", () => {
  test("maps the three chroma names", () => {
    assert.equal(resolveKeyHex("green"), "#00ff00");
    assert.equal(resolveKeyHex("magenta"), "#ff00ff");
    assert.equal(resolveKeyHex("blue"), "#0000ff");
    assert.equal(resolveKeyHex("GREEN"), "#00ff00");
  });
  test("accepts a raw hex and rejects junk", () => {
    assert.equal(resolveKeyHex("#AbCdEf"), "#abcdef");
    assert.equal(resolveKeyHex("00ff00"), "#00ff00");
    assert.equal(resolveKeyHex("nope"), null);
    assert.equal(resolveKeyHex(""), null);
    assert.equal(resolveKeyHex(null), null);
  });
});

describe("buildDespillArgs — adapts to the key's high channels", () => {
  test("green clamps G toward (R+B)/2", () => {
    assert.deepEqual(buildDespillArgs("#00ff00"),
      ["-channel", "G", "-fx", "min(u,(r+b)/2.0)", "+channel"]);
  });
  test("blue clamps B toward (R+G)/2", () => {
    assert.deepEqual(buildDespillArgs("#0000ff"),
      ["-channel", "B", "-fx", "min(u,(r+g)/2.0)", "+channel"]);
  });
  test("magenta clamps both R and B toward G", () => {
    assert.deepEqual(buildDespillArgs("#ff00ff"),
      ["-channel", "R", "-fx", "min(u,g)", "-channel", "B", "-fx", "min(u,g)", "+channel"]);
  });
  test("non-pure key → no despill", () => {
    assert.deepEqual(buildDespillArgs("#808080"), []);
    assert.deepEqual(buildDespillArgs("bad"), []);
  });
});

describe("buildHueKillArgs — kills ALL shades of the key hue + teal fringe", () => {
  test("green: dominance (margin 0.06) OR teal-fringe clause", () => {
    assert.deepEqual(buildHueKillArgs("#00ff00"),
      ["-channel", "A", "-fx", "((g>r+0.06 && g>b+0.06) || (r<0.06 && g>r+0.10 && b>r+0.06))?0:a", "+channel"]);
  });
  test("blue: dominance only (no green teal clause)", () => {
    assert.deepEqual(buildHueKillArgs("#0000ff"),
      ["-channel", "A", "-fx", "((b>r+0.06 && b>g+0.06))?0:a", "+channel"]);
  });
  test("magenta: dominance only (no green teal clause)", () => {
    assert.deepEqual(buildHueKillArgs("#ff00ff"),
      ["-channel", "A", "-fx", "((r>g+0.06 && b>g+0.06))?0:a", "+channel"]);
  });
  test("margin is overridable (teal clause stays fixed)", () => {
    assert.deepEqual(buildHueKillArgs("#00ff00", 0.2),
      ["-channel", "A", "-fx", "((g>r+0.2 && g>b+0.2) || (r<0.06 && g>r+0.10 && b>r+0.06))?0:a", "+channel"]);
  });
  test("non-pure key → no hue kill", () => {
    assert.deepEqual(buildHueKillArgs("#808080"), []);
    assert.deepEqual(buildHueKillArgs("bad"), []);
  });
});

describe("buildRekeyArgs", () => {
  test("green default = distance key + hue kill (dominance+teal) + adaptive despill", () => {
    assert.deepEqual(
      buildRekeyArgs("raw.png", "out.png", { keyHex: "#00ff00" }),
      ["raw.png", "-fuzz", `${DEFAULT_REKEY_FUZZ_PCT}%`, "-transparent", "#00ff00",
        "-channel", "A", "-fx", "((g>r+0.06 && g>b+0.06) || (r<0.06 && g>r+0.10 && b>r+0.06))?0:a", "+channel",
        "-channel", "G", "-fx", "min(u,(r+b)/2.0)", "+channel", "out.png"],
    );
  });
  test("fuzz is an overridable parameter, not hardcoded", () => {
    const args = buildRekeyArgs("r.png", "o.png", { keyHex: CHROMA_HEX.blue, fuzzPct: 25 });
    assert.ok(args.includes("25%"));
    assert.ok(args.includes("#0000ff"));
  });
});
