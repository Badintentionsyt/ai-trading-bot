"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateExecutableProfitLock,
  evaluateStrategyEvidence,
  assessExecutionHealth,
  calculatePortfolioConcentrationPenalty
} = require("../predator-four-engine-upgrade");

test("profit lock activates only after meaningful executable peak profit", () => {
  assert.equal(evaluateExecutableProfitLock({ costUsd: 20, currentValueUsd: 21, highWaterValueUsd: 21 }).active, false);
  const result = evaluateExecutableProfitLock({ costUsd: 20, currentValueUsd: 24, highWaterValueUsd: 30 });
  assert.equal(result.active, true);
  assert.equal(result.lockRatio, 0.65);
  assert.equal(result.floorValueUsd, 26.5);
  assert.equal(result.triggered, true);
});

test("profit lock does not trigger while executable value remains above protected floor", () => {
  const result = evaluateExecutableProfitLock({ costUsd: 20, currentValueUsd: 28, highWaterValueUsd: 30 });
  assert.equal(result.triggered, false);
  assert.equal(result.basis, "CURRENT_AND_PEAK_CONFIRMED_EXECUTABLE_SELL_QUOTE_VALUES");
});

test("profit lock rejects invalid and non-positive cost basis", () => {
  assert.equal(evaluateExecutableProfitLock({ costUsd: 0, currentValueUsd: 20, highWaterValueUsd: 30 }).active, false);
});

test("learning requires dated confirmed trades and a positive chronological holdout", () => {
  const trades = Array.from({ length: 10 }, (_, index) => ({
    orderId: "trade-" + index, costUsd: 20, realizedPnlUsd: 2,
    closedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString()
  }));
  const result = evaluateStrategyEvidence(trades);
  assert.equal(result.status, "POSITIVE_HOLDOUT_EVIDENCE_REVIEW_ONLY");
  assert.equal(result.training.sampleSize, 7);
  assert.equal(result.holdout.sampleSize, 3);
  assert.equal(result.automaticPromotion, false);
});

test("learning refuses small, undated, or losing holdout evidence", () => {
  const small = evaluateStrategyEvidence([{ orderId: "x", costUsd: 20, realizedPnlUsd: 4 }]);
  assert.equal(small.status, "INSUFFICIENT_CHRONOLOGICAL_EVIDENCE");
  const trades = Array.from({ length: 10 }, (_, index) => ({
    orderId: "trade-" + index, costUsd: 20,
    realizedPnlUsd: index < 7 ? 2 : -3,
    closedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString()
  }));
  assert.equal(evaluateStrategyEvidence(trades).status, "HOLDOUT_DID_NOT_VALIDATE");
});

test("execution health blocks new entries on unresolved orders and exit uncertainty", () => {
  const result = assessExecutionHealth({
    pendingReconciliation: { unresolved: 1, entryGateBlocked: true },
    positionMonitoring: { results: [{ execution: "HELD_NO_RETRY" }] }
  });
  assert.equal(result.allowNewEntries, false);
  assert.deepEqual(result.blockers, [
    "PENDING_ORDER_RECONCILIATION_REQUIRED",
    "POSITION_EXIT_REQUIRES_RECONCILIATION"
  ]);
});

test("execution health stays healthy with confirmed/ordinary position monitoring", () => {
  assert.equal(assessExecutionHealth({ pendingReconciliation: { unresolved: 0 },
    positionMonitoring: { results: [{ execution: "SWAP_V2_SELL_CONFIRMED" }] } }).allowNewEntries, true);
});

test("portfolio penalty requires positive verified correlation to a held mint", () => {
  const result = calculatePortfolioConcentrationPenalty({
    candidateMint: "new", positions: [{ mint: "held" }],
    correlationPairs: [{ assetA: "new", assetB: "held", correlation: 0.93 }]
  });
  assert.equal(result.penalty, 8);
  assert.equal(result.overlappingHeldPosition, true);
  assert.equal(calculatePortfolioConcentrationPenalty({ candidateMint: "new", positions: [{ mint: "held" }],
    correlationPairs: [{ assetA: "new", assetB: "held", correlation: -0.8 }] }).penalty, 0);
});


test("exceptional runner profit locks graduate without choking a long winner", () => {
  const result = evaluateExecutableProfitLock({
    costUsd: 20, currentValueUsd: 26, highWaterValueUsd: 26, runnerMode: true
  });
  assert.equal(result.active, true);
  assert.equal(result.runnerMode, true);
  assert.equal(result.lockRatio, 0.45);
  assert.equal(result.floorValueUsd, 22.7);
  const largeRunner = evaluateExecutableProfitLock({
    costUsd: 20, currentValueUsd: 60, highWaterValueUsd: 60, runnerMode: true
  });
  assert.equal(largeRunner.lockRatio, 0.60);
});
