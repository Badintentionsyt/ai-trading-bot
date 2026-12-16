"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateEarlyEntry } = require("../early-entry");
const { scoreCandidate } = require("../trade-selection");
function candidate(overrides = {}) {
  return {
    marketMetricsValid: true, ageHours: 2, liquidity: 180_000,
    volume24h: 120_000, buyRatio24h: 0.62,
    priceChanges: { fiveMinutes: 3, oneHour: 12, sixHours: 25 },
    activity: {
      fiveMinutes: { volume: 35_000, transactions: 80, buyRatio: 0.68 },
      oneHour: { volume: 250_000, transactions: 450, buyRatio: 0.64 }
    }, ...overrides
  };
}
test("qualifies a young pair with healthy liquidity and short-window buying", () => {
  const result = evaluateEarlyEntry(candidate());
  assert.equal(result.eligible, true);
  assert.equal(result.status, "EARLY_MOMENTUM_QUALIFIED");
  assert.ok(result.score > 0);
});
test("rejects pairs older than the early-entry window", () => {
  const result = evaluateEarlyEntry(candidate({ ageHours: 12.01 }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("EARLY_ENTRY_PAIR_AGE_OVER_12H_OR_UNKNOWN"));
});
test("rejects vertical price moves and weak short-window buying", () => {
  const vertical = evaluateEarlyEntry(candidate({ priceChanges: { fiveMinutes: 9, oneHour: 12, sixHours: 25 } }));
  assert.equal(vertical.eligible, false);
  assert.ok(vertical.reasons.includes("EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE"));
  const weak = evaluateEarlyEntry(candidate({ activity: {
    fiveMinutes: { volume: 35_000, transactions: 80, buyRatio: 0.50 },
    oneHour: { volume: 250_000, transactions: 450, buyRatio: 0.64 }
  }}));
  assert.equal(weak.eligible, false);
  assert.ok(weak.reasons.includes("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE"));
});
test("fails closed for invalid market data and insufficient liquidity", () => {
  assert.ok(evaluateEarlyEntry(candidate({ marketMetricsValid: false })).reasons.includes("EARLY_ENTRY_MARKET_METRICS_UNVERIFIED"));
  assert.ok(evaluateEarlyEntry(candidate({ liquidity: 74_999 })).reasons.includes("EARLY_ENTRY_LIQUIDITY_BELOW_75000"));
});
test("adds an early-entry ranking bonus only to qualified candidates", () => {
  const early = candidate({ eligible: true });
  early.earlyEntry = evaluateEarlyEntry(early);
  const ordinary = { ...early, ageHours: 30, earlyEntry: { eligible: false, score: 0 } };
  assert.ok(scoreCandidate(early).earlyEntryScore > scoreCandidate(ordinary).earlyEntryScore);
});
