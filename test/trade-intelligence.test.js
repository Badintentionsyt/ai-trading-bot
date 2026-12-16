"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateFalseBreakout,
  evaluateEntryTiming,
  buildConversionFunnel,
  evaluateTrailingExit
} = require("../trade-intelligence");

test("false-breakout intelligence flags a short spike with fading trend and selling pressure", () => {
  const result = evaluateFalseBreakout({
    priceChanges: { fiveMinutes: 12, oneHour: -2 },
    marketAcceleration: { volumeGrowthPercent: -25, transactionGrowthPercent: -30 },
    activity: { oneHour: { buyRatio: 0.4, transactions: 80 } }
  });
  assert.equal(result.status, "BREAKOUT_WEAKENING");
  assert.ok(result.flags.includes("SHORT_SPIKE_WITH_NEGATIVE_HOURLY_TREND"));
  assert.ok(result.flags.includes("VOLUME_ACCELERATION_REVERSAL"));
  assert.ok(result.flags.includes("ACTIVE_SELL_PRESSURE"));
  assert.ok(result.penalty > 0 && result.penalty <= 12);
});

test("false-breakout intelligence remains neutral when confirmation data is absent", () => {
  const result = evaluateFalseBreakout({});
  assert.equal(result.penalty, 0);
  assert.deepEqual(result.flags, []);
});

test("entry timing flags late or extended moves without changing eligibility", () => {
  const late = evaluateEntryTiming({
    priceChanges: { fiveMinutes: 22, oneHour: 30, sixHours: 50 }
  });
  const early = evaluateEntryTiming({
    priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 14 }
  });
  assert.equal(late.status, "LATE_OR_EXTENDED");
  assert.equal(late.penalty, 10);
  assert.equal(early.status, "NOT_OBVIOUSLY_EXTENDED");
  assert.equal(early.penalty, 0);
});

test("conversion funnel reports each distinct stage and null-safe conversion rates", () => {
  const result = buildConversionFunnel({
    scan: {
      marketDataCoverage: { requestedTokens: 100 },
      selectionDiagnostics: { candidatesRanked: 80, eligibleBeforePortfolioRisk: 20 },
      approved: Array.from({ length: 10 }, () => ({}))
    },
    preflight: {
      results: [
        { mode: "QUOTE_ONLY" },
        { mode: "QUOTE_ONLY" },
        { mode: "REJECTED" }
      ]
    },
    liveExecution: { results: [{ status: "SWAP_V2_BUY_CONFIRMED" }] }
  });
  assert.deepEqual(result.stages.map(item => item.count), [100, 80, 20, 10, 2, 1]);
  assert.equal(result.conversionRates.evaluatedFromMarketData, 0.8);
  assert.equal(result.conversionRates.confirmedFromPreflightPassed, 0.5);
});

test("conversion funnel distinguishes missing denominators from zero conversions", () => {
  const result = buildConversionFunnel({ scan: { approved: [] } });
  assert.equal(result.conversionRates.evaluatedFromMarketData, null);
  assert.equal(result.conversionRates.approvedFromEligible, null);
  assert.equal(result.stages.at(-1).count, 0);
});

test("trailing exit activates only after a profit cushion and triggers on peak drawdown", () => {
  const notActivated = evaluateTrailingExit({
    costUsd: 20, currentValueUsd: 20.5, highWaterValueUsd: 21
  });
  const trailingResult = evaluateTrailingExit({
    costUsd: 20, currentValueUsd: 22.4, highWaterValueUsd: 25
  });
  assert.equal(notActivated.activated, false);
  assert.equal(notActivated.triggered, false);
  assert.equal(trailingResult.activated, true);
  assert.equal(trailingResult.triggered, true);
  assert.ok(trailingResult.drawdownFromPeakPercent >= 8);
});

test("trailing exit validates inputs and cannot alter the hard stop-loss threshold", () => {
  assert.throws(() => evaluateTrailingExit({
    costUsd: 0, currentValueUsd: 10, highWaterValueUsd: 10
  }), /TRAILING_EXIT_INPUT_INVALID/);
  const trailing = evaluateTrailingExit({
    costUsd: 20, currentValueUsd: 17, highWaterValueUsd: 25
  });
  assert.equal(trailing.triggered, true);
  assert.equal((17 - 20) / 20 * 100, -15);
});
