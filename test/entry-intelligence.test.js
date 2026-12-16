"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateEntryTiming,
  evaluateRugRisk,
  evaluateExecutionQuote
} = require("../entry-intelligence");

test("entry timing blocks vertical short-term pumps and weak confirmed buying pressure", () => {
  assert.deepEqual(
    evaluateEntryTiming({ priceChanges: { fiveMinutes: 13, oneHour: 5 } }).reasons,
    ["ENTRY_SPIKE_5M"]
  );
  assert.deepEqual(
    evaluateEntryTiming({
      priceChanges: { fiveMinutes: 1, oneHour: 4 },
      activity: { oneHour: { buyRatio: 0.3, transactions: 50 } }
    }).reasons,
    ["WEAK_ONE_HOUR_BUY_PRESSURE"]
  );
  assert.equal(evaluateEntryTiming({ priceChanges: { fiveMinutes: 2, oneHour: 8 } }).safe, true);
});

test("entry timing blocks sharp drawdowns and bullish five-minute reversals against hourly trend", () => {
  assert.deepEqual(
    evaluateEntryTiming({ priceChanges: { fiveMinutes: -9, oneHour: 2 } }).reasons,
    ["ENTRY_DRAWDOWN_5M"]
  );
  assert.deepEqual(
    evaluateEntryTiming({ priceChanges: { fiveMinutes: -2, oneHour: -21 } }).reasons,
    ["ENTRY_DRAWDOWN_1H"]
  );
  assert.deepEqual(
    evaluateEntryTiming({ priceChanges: { fiveMinutes: 7, oneHour: -6 } }).reasons,
    ["SHORT_TERM_REVERSAL_AGAINST_HOURLY_TREND"]
  );
});

test("holder concentration at 70 percent blocks preflight while 50 percent warns", () => {
  assert.equal(evaluateRugRisk({ safeForPreflight: true, topHoldersPercentage: 70 }).safe, false);
  const warning = evaluateRugRisk({ safeForPreflight: true, lpLockedPct: 85, topHoldersPercentage: 55 });
  assert.equal(warning.safe, true);
  assert.equal(warning.warning, "HIGH_HOLDER_CONCENTRATION_WARNING");
  assert.equal(evaluateRugRisk({ safeForPreflight: false, rejectionReason: "MINT_AUTHORITY_ENABLED" }).safe, false);
});

test("rug-risk output preserves LP, creator, owner and insider screening metrics", () => {
  const result = evaluateRugRisk({
    safeForPreflight: true,
    lpLockedPct: 91,
    topHoldersPercentage: 22,
    rugCheckTopTenPercentage: 28,
    largestOwnerPercentage: 12,
    creatorPercentage: 8,
    insiderPercentage: 14,
    lpLockedPct: 91,
    concentrationWarning: "ELEVATED_CREATOR_OWNER_OR_INSIDER_CONCENTRATION"
  });
  assert.equal(result.safe, true);
  assert.equal(result.lpLockedPct, 91);
  assert.equal(result.largestOwnerPercentage, 12);
  assert.equal(result.creatorPercentage, 8);
  assert.equal(result.insiderPercentage, 14);
  assert.equal(result.warning, "ELEVATED_CREATOR_OWNER_OR_INSIDER_CONCENTRATION");
});

test("execution quote rejects excessive or malformed price impact", () => {
  const preflight = { estimatedTokenOut: "200000000", tradeSizeUsd: 20 };
  const high = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "0.02" }
    }
  });
  assert.equal(high.safe, false);
  assert.equal(high.reason, "EXECUTION_PRICE_IMPACT_TOO_HIGH");
  assert.equal(high.priceImpactPercent, 2);

  const invalid = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "1.2" }
    }
  });
  assert.equal(invalid.reason, "EXECUTION_PRICE_IMPACT_INVALID");

  const malformed = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "unknown" }
    }
  });
  assert.equal(malformed.reason, "EXECUTION_PRICE_IMPACT_INVALID");
});

test("execution quote check compares output per input and permits fee-adjusted order size", () => {
  const preflight = { estimatedTokenOut: "200000000", tradeSizeUsd: 20 };
  const good = evaluateExecutionQuote({
    preflight,
    order: { request: { amount: "19900000" }, response: { outAmount: "199000000" } }
  });
  assert.equal(good.safe, true);
  assert.equal(good.deteriorationPercent, 0);

  const bad = evaluateExecutionQuote({
    preflight,
    order: { request: { amount: "20000000" }, response: { outAmount: "195000000" } }
  });
  assert.equal(bad.safe, false);
  assert.equal(bad.reason, "EXECUTION_QUOTE_DETERIORATED_MORE_THAN_2_PERCENT");
});


test("rug-risk evaluation independently rejects missing or sub-threshold LP lock evidence", () => {
  assert.equal(
    evaluateRugRisk({ safeForPreflight: true, topHoldersPercentage: 10 }).reason,
    "LP_LOCK_NOT_CONFIRMED_AT_OR_ABOVE_80_PERCENT"
  );
  assert.equal(
    evaluateRugRisk({ safeForPreflight: true, lpLockedPct: 79.99, topHoldersPercentage: 10 }).safe,
    false
  );
  assert.equal(
    evaluateRugRisk({ safeForPreflight: true, lpLockedPct: 80, topHoldersPercentage: 10 }).safe,
    true
  );
});
