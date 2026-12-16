"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SETTINGS } = require("../scanner");

test("scanner is configured to discover and market-scan up to 250 unique tokens", () => {
  assert.equal(SETTINGS.maxTokensToCheck, 250);
  assert.equal(SETTINGS.batchSize, 30);
  assert.ok(Math.ceil(SETTINGS.maxTokensToCheck / SETTINGS.batchSize) >= 9);
});


test("distributes discovery slots across feeds and deduplicates token addresses", () => {
  const { selectBalancedAddresses } = require("../scanner");
  const selected = selectBalancedAddresses([
    ["profile-1", "profile-2", "profile-3", "shared"],
    ["boost-1", "boost-2", "shared"],
    ["top-boost-1"],
    ["takeover-1"],
    ["watchlist-1"]
  ], 7);

  assert.deepEqual(selected, [
    "profile-1",
    "boost-1",
    "top-boost-1",
    "takeover-1",
    "watchlist-1",
    "profile-2",
    "boost-2"
  ]);
  assert.equal(new Set(selected).size, selected.length);
});

test("balanced discovery stops at the requested cap", () => {
  const { selectBalancedAddresses } = require("../scanner");
  const selected = selectBalancedAddresses([
    Array.from({ length: 100 }, (_, i) => "a-" + i),
    Array.from({ length: 100 }, (_, i) => "b-" + i)
  ], 250);
  assert.equal(selected.length, 200);
});
