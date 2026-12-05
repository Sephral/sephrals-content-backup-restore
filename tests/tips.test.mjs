import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createTestEnvironment } from "./helpers/test-helpers.mjs";

createTestEnvironment();
const { __test__ } = await import("../scripts/scbr.js");
const read = (file) => JSON.parse(fs.readFileSync(new URL(`../lang/${file}.json`, import.meta.url), "utf8"));
const source = fs.readFileSync(new URL("../scripts/scbr.js", import.meta.url), "utf8");

test("every tip has an English and a German text of at most 140 characters", () => {
  const en = read("en");
  const de = read("de");
  assert.ok(__test__.SCBR_TIPS.length >= 3);
  for (const tip of __test__.SCBR_TIPS) {
    for (const lang of [en, de]) {
      assert.ok(lang[tip.text], tip.text);
      assert.ok(lang[tip.text].length <= 140, `${tip.text} is ${lang[tip.text].length} characters`);
      assert.ok(!/[;]| - | – | — /.test(lang[tip.text]), tip.text);
    }
  }
});

test("every tip key is a counted feature of the usage registration", () => {
  const features = source.match(/registerUsage\(MODULE_ID, \{\s*features: \[([^\]]*)\]/)[1];
  for (const tip of __test__.SCBR_TIPS) assert.ok(features.includes(`"${tip.key}"`), tip.key);
  assert.equal(new Set(__test__.SCBR_TIPS.map((tip) => tip.key)).size, __test__.SCBR_TIPS.length);
});
