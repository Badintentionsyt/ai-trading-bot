"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SETTINGS } = require("../scanner");

test("scanner is configured to discover and market-scan up to 250 unique tokens", () => {
  assert.equal(SETTINGS.maxTokensToCheck, 250);
  assert.equal(SETTINGS.batchSize, 30);
  assert.ok(Math.ceil(SETTINGS.maxTokensToCheck / SETTINGS.batchSize) >= 9);
});
