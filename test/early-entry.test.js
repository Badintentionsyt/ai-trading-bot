"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateEarlyEntry, EARLY_ENTRY_LIMITS } = require("../early-entry");

function launch(overrides = {}) {
  return {
    ageHours: 3,
    liquidity: 85_000,
    marketMetricsValid: true,
    buyRatio24h: 0.61,
    activity: {
      fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.59 }
    },
    priceChanges: {
      fiveMinutes: 1.2, oneHour: 4.5, sixHours: 8.1,
      twelveHours: null, twentyFourHours: 12.4
    },
    ...overrides
  };
}

test("early-launch lane admits building momentum below the old volume floors", () => {
  const result = evaluateEarlyEntry(launch());
  assert.equal(result.eligible, true);
  assert.equal(result.status, "EARLY_MOMENTUM_QUALIFIED");
  assert.equal(result.dataQuality.status, "PARTIAL_MOMENTUM_DATA");
  assert.deepEqual(result.dataQuality.unknownWindows, ["twelveHours"]);
  assert.ok(result.score > 0);
  assert.equal(EARLY_ENTRY_LIMITS.minVolume5mUsd, 2_500);
  assert.equal(EARLY_ENTRY_LIMITS.minVolume1hUsd, 25_000);
});

test("early-launch lane retains minimum liquidity and real activity guardrails", () => {
  for (const token of [
    launch({ liquidity: 49_999 }),
    launch({ activity: { fiveMinutes: { volume: 2_499, transactions: 18, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.59 } } }),
    launch({ activity: { fiveMinutes: { volume: 4_200, transactions: 9, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.59 } } })
  ]) assert.equal(evaluateEarlyEntry(token).eligible, false);
});

test("new-launch age and buying pressure remain bounded", () => {
  assert.ok(evaluateEarlyEntry(launch({ ageHours: 24.01 })).reasons.includes(
    "EARLY_ENTRY_PAIR_AGE_OVER_24H_OR_UNKNOWN"));
  assert.ok(evaluateEarlyEntry(launch({ buyRatio24h: 0.95 })).reasons.includes(
    "EARLY_ENTRY_24H_BUY_PRESSURE_UNSAFE"));
  assert.ok(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.95 },
    oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.59 }
  } })).reasons.includes("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE"));
});

test("missing momentum is reported as unknown and never converted to zero movement", () => {
  const result = evaluateEarlyEntry(launch({
    priceChanges: { fiveMinutes: null, oneHour: 4, sixHours: 8, twelveHours: null, twentyFourHours: null }
  }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("EARLY_ENTRY_MISSING_5M_MOMENTUM_DATA"));
  assert.deepEqual(result.dataQuality.unknownWindows, ["fiveMinutes", "twelveHours", "twentyFourHours"]);
  assert.equal(result.evidence.fiveMinuteChangePercent, null);
  assert.equal(result.evidence.twentyFourHourChangePercent, null);
});

test("all supplied momentum windows are checked for dump or chase conditions", () => {
  for (const [window, value, reason] of [
    ["fiveMinutes", 7, "EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE"],
    ["oneHour", 19, "EARLY_ENTRY_1H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["sixHours", -21, "EARLY_ENTRY_6H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["twelveHours", 71, "EARLY_ENTRY_12H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["twentyFourHours", 101, "EARLY_ENTRY_24H_PRICE_MOVE_OUTSIDE_RANGE"]
  ]) {
    const token = launch({ priceChanges: { ...launch().priceChanges, [window]: value } });
    assert.ok(evaluateEarlyEntry(token).reasons.includes(reason), reason);
  }
});

test("bad market-metric integrity still fails closed", () => {
  const result = evaluateEarlyEntry(launch({ marketMetricsValid: false }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("EARLY_ENTRY_MARKET_METRICS_UNVERIFIED"));
});

test("scanner preserves twelve-hour data when a provider supplies it and leaves it unknown otherwise", () => {
  const { getPriceChanges } = require("../scanner");
  assert.equal(getPriceChanges({ priceChange: { m5: 1, h1: 2, h6: 3, h12: 4, h24: 5 } }).twelveHours, 4);
  assert.equal(getPriceChanges({ priceChange: { m5: 1, h1: 2, h6: 3, h24: 5 } }).twelveHours, null);
});
