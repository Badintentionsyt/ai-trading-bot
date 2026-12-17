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
  assert.equal(result.walletIntelligence.status, "DISTRIBUTION_WITHIN_CONFIGURED_RANGE");
  assert.equal(result.walletIntelligence.observedMetrics, 5);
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
  assert.equal(malformed.rawPriceImpact, "unknown");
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


test("entry timing treats threshold values as allowed and malformed or absent metrics as unknown", () => {
  const atLimits = evaluateEntryTiming({
    priceChanges: { fiveMinutes: 8, oneHour: 25, sixHours: 60 },
    activity: { oneHour: { buyRatio: 0.38, transactions: 20 } }
  });
  assert.equal(atLimits.safe, true);
  assert.deepEqual(atLimits.reasons, []);

  const NOAH = evaluateEntryTiming({ priceChanges: { fiveMinutes: 8.06, oneHour: 12.57, sixHours: 20 } });
  assert.equal(NOAH.safe, false);
  assert.deepEqual(NOAH.reasons, ["ENTRY_SPIKE_5M"]);
  assert.deepEqual(evaluateEntryTiming({ priceChanges: { fiveMinutes: 2, oneHour: 26, sixHours: 20 } }).reasons, ["ENTRY_SPIKE_1H"]);
  assert.equal(evaluateEntryTiming({ priceChanges: { fiveMinutes: 2, oneHour: 10, sixHours: 61 } }).safe, true);
  assert.equal(evaluateEntryTiming({ priceChanges: { fiveMinutes: 2, oneHour: 10, sixHours: 120 } }).safe, true);
  assert.deepEqual(evaluateEntryTiming({ priceChanges: { fiveMinutes: 2, oneHour: 10, sixHours: 120.01 } }).reasons, ["ENTRY_SPIKE_6H"]);

  const atDrawdownLimits = evaluateEntryTiming({
    priceChanges: { fiveMinutes: -8, oneHour: -20 }
  });
  assert.equal(atDrawdownLimits.safe, true);

  const malformed = evaluateEntryTiming({
    priceChanges: { fiveMinutes: "not-a-number", oneHour: null },
    activity: { oneHour: { buyRatio: "unknown", transactions: "many" } }
  });
  assert.equal(malformed.safe, true);
  assert.deepEqual(malformed.metrics, {
    fiveMinuteChangePercent: null,
    oneHourChangePercent: null,
    sixHourChangePercent: null,
    oneHourBuyRatio: null,
    oneHourTransactions: null
  });
  assert.equal(evaluateEntryTiming(null).safe, true);
});

test("weak buying-pressure gate requires both the transaction floor and a low buy ratio", () => {
  assert.equal(evaluateEntryTiming({
    activity: { oneHour: { buyRatio: 0.1, transactions: 19 } }
  }).safe, true);
  assert.equal(evaluateEntryTiming({
    activity: { oneHour: { buyRatio: 0.38, transactions: 20 } }
  }).safe, true);
  assert.deepEqual(evaluateEntryTiming({
    activity: { oneHour: { buyRatio: 0.379, transactions: 20 } }
  }).reasons, ["WEAK_ONE_HOUR_BUY_PRESSURE"]);
});

test("rug-risk fails closed for absent evidence and invalid LP lock boundaries", () => {
  for (const safety of [undefined, null, {}, { safeForPreflight: false }]) {
    assert.equal(evaluateRugRisk(safety).safe, false);
  }
  for (const lpLockedPct of [undefined, null, "unknown", -1, 79.999, 100.001]) {
    assert.equal(evaluateRugRisk({ safeForPreflight: true, lpLockedPct }).safe, false);
  }
  assert.equal(evaluateRugRisk({
    safeForPreflight: true, lpLockedPct: 100
  }).safe, true);
});

test("rug-risk checks each available holder concentration source and omits unknown values", () => {
  for (const key of [
    "topHoldersPercentage",
    "rugCheckTopTenPercentage",
    "largestOwnerPercentage",
    "creatorPercentage",
    "insiderPercentage"
  ]) {
    const result = evaluateRugRisk({
      safeForPreflight: true, lpLockedPct: 85, [key]: 70
    });
    assert.equal(result.safe, false, key);
    assert.equal(result.topHoldersPercentage, 70, key);
  }
  const unknown = evaluateRugRisk({
    safeForPreflight: true, lpLockedPct: 85,
    topHoldersPercentage: "unavailable",
    rugCheckTopTenPercentage: null,
    largestOwnerPercentage: undefined
  });
  assert.equal(unknown.safe, true);
  assert.equal(unknown.topHoldersPercentage, null); // unknown concentration data stays unknown
  assert.equal(unknown.warning, null);
});

test("execution quote accepts exact configured limits and rejects just-over-limit impact", () => {
  const preflight = { estimatedTokenOut: "200000000", tradeSizeUsd: 20 };
  const exactImpact = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "0.015" }
    }
  });
  assert.equal(exactImpact.safe, true);
  assert.equal(exactImpact.priceImpactPercent, 1.5);

  const aboveImpact = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "0.01501" }
    }
  });
  assert.equal(aboveImpact.safe, false);
  assert.equal(aboveImpact.reason, "EXECUTION_PRICE_IMPACT_TOO_HIGH");

  const exactDeterioration = evaluateExecutionQuote({
    preflight,
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "196000000" }
    }
  });
  assert.equal(exactDeterioration.safe, true);
  assert.equal(exactDeterioration.deteriorationPercent, 2);
});

test("execution quote rejects missing and nonpositive comparison inputs without throwing", () => {
  for (const input of [
    { preflight: null, order: null },
    { preflight: { estimatedTokenOut: "x", tradeSizeUsd: 20 }, order: {} },
    { preflight: { estimatedTokenOut: "200", tradeSizeUsd: 0 }, order: {
      request: { amount: "1" }, response: { outAmount: "200" }
    } },
    { preflight: { estimatedTokenOut: "200", tradeSizeUsd: 20 }, order: {
      request: { amount: "0" }, response: { outAmount: "200" }
    } },
    { preflight: { estimatedTokenOut: "0", tradeSizeUsd: 20 }, order: {
      request: { amount: "1" }, response: { outAmount: "200" }
    } }
  ]) {
    const result = evaluateExecutionQuote(input);
    assert.equal(result.safe, false);
    assert.match(result.reason, /^EXECUTION_/);
  }
  assert.equal(evaluateExecutionQuote({
    preflight: { estimatedTokenOut: "200", tradeSizeUsd: 20 },
    order: { request: { amount: "1" }, response: { outAmount: "201" } }
  }).safe, true);
});


test("execution quote accepts negative Jupiter price impact as favorable improvement", () => {
  const result = evaluateExecutionQuote({
    preflight: { estimatedTokenOut: "200000000", tradeSizeUsd: 20 },
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "-0.0029944135317174912" }
    }
  });
  assert.equal(result.safe, true);
  assert.equal(result.priceImpactPercent, -0.299);
});

test("execution quote rejects price impact outside the signed decimal range", () => {
  const result = evaluateExecutionQuote({
    preflight: { estimatedTokenOut: "200000000", tradeSizeUsd: 20 },
    order: {
      request: { amount: "20000000" },
      response: { outAmount: "200000000", priceImpactPct: "-1.0001" }
    }
  });
  assert.equal(result.safe, false);
  assert.equal(result.reason, "EXECUTION_PRICE_IMPACT_INVALID");
});
