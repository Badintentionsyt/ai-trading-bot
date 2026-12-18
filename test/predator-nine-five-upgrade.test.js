"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateAdaptiveExitParameters, buildPortfolioRiskSnapshot,
  analyzeMissedOpportunities, buildExecutionRecoveryDiagnostics } = require("../predator-nine-five-upgrade");

test("adaptive exits tighten on weakening momentum", () => {
  const result = evaluateAdaptiveExitParameters({ activationPercent: 10, drawdownPercent: 7,
    candles: [10, 11, 10.8, 10.5, 10.1, 9.9].map(close => ({ close })) });
  assert.equal(result.momentum, "WEAKENING");
  assert.equal(result.drawdownPercent, 3);
  assert.equal(result.adjustment, "TIGHTENED_ON_WEAKENING_MOMENTUM");
});
test("adaptive exits widen within a hard bound during high volatility with positive momentum", () => {
  const result = evaluateAdaptiveExitParameters({ drawdownPercent: 7,
    candles: [10, 10.5, 10.1, 10.8, 10.4, 11.2].map(close => ({ close })) });
  assert.equal(result.momentum, "POSITIVE");
  assert.equal(result.drawdownPercent, 8);
});
test("adaptive exits retain base parameters without sufficient candle evidence", () => {
  const result = evaluateAdaptiveExitParameters({ activationPercent: 6, drawdownPercent: 4, candles: [] });
  assert.equal(result.drawdownPercent, 4);
  assert.equal(result.status, "INSUFFICIENT_CANDLE_EVIDENCE");
});
test("portfolio snapshot measures exposure and positive correlated overlap only", () => {
  const result = buildPortfolioRiskSnapshot({ positions: [
    { mint: "a", costUsd: 20 }, { mint: "b", costUsd: 10 }, { mint: "c", costUsd: 5 }],
    correlationPairs: [{ assetA: "a", assetB: "b", correlation: 0.91 }, { assetA: "a", assetB: "c", correlation: -0.8 }] });
  assert.equal(result.grossCostExposureUsd, 35);
  assert.equal(result.largestPositionSharePercent, 57.14);
  assert.equal(result.highCorrelationPairs.length, 1);
  assert.equal(result.highCorrelationPairs[0].estimatedOverlappingCostUsd, 10);
});
test("missed-opportunity review requires a complete post-scan observation window", () => {
  const result = analyzeMissedOpportunities([
    { mint: "rejected", disposition: "REJECTED", rejectionReason: "LOW_VOLUME", entryPrice: 1,
      subsequentPrices: [1.1, 1.3, 0.95], windowComplete: true },
    { mint: "incomplete", disposition: "REJECTED", entryPrice: 1, subsequentPrices: [2], windowComplete: false }]);
  assert.equal(result.completeWindowsAnalyzed, 1);
  assert.equal(result.laterRalliesOver20Percent, 1);
  assert.equal(result.rows[0].worstDrawdownPercent, -5);
});
test("execution recovery diagnostics flag duplicate identifiers and ambiguous outcomes without retry", () => {
  const result = buildExecutionRecoveryDiagnostics({
    pendingReconciliation: { unresolved: 1, results: [{ requestId: "same" }, { requestId: "same" }] },
    liveExecution: { results: [{ requestId: "same", status: "BUY_SUBMISSION_UNKNOWN_HOLD" }] } });
  assert.equal(result.status, "RECOVERY_REVIEW_REQUIRED");
  assert.equal(result.duplicateIdentifiers[0].id, "same");
  assert.equal(result.automaticResubmission, false);
});
