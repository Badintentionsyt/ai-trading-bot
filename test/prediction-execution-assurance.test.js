"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluatePredictionCalibration, buildExecutionAssuranceReport } = require("../performance-intelligence");

function trade(index, prediction, pnl, confidence = 0.5) {
  return { orderId: "order-" + index, costUsd: 20, realizedPnlUsd: pnl,
    learningPrediction: prediction, learningConfidence: confidence,
    closedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString() };
}

test("prediction calibration uses entry-time predictions and reports balanced directional accuracy", () => {
  const trades = Array.from({ length: 12 }, (_, i) =>
    trade(i, i % 2 ? -0.7 : 0.7, i % 2 ? -2 : 2, 0.4));
  const result = evaluatePredictionCalibration(trades);
  assert.equal(result.status, "PREDICTION_QUALITY_MEASURED");
  assert.equal(result.confirmedPredictions, 12);
  assert.equal(result.overall.directionalAccuracy, 1);
  assert.equal(result.overall.balancedDirectionalAccuracy, 1);
  assert.equal(result.automaticModelRollback, false);
});

test("prediction calibration detects chronological degradation without auto-changing model", () => {
  // Both windows contain wins and losses so balanced accuracy is meaningful.
  // Early predictions are fully directional; recent predictions miss every loss.
  const trades = Array.from({ length: 12 }, (_, i) => {
    const isWin = i % 2 === 0;
    if (i < 6) return trade(i, isWin ? 0.8 : -0.8, isWin ? 2 : -2);
    return trade(i, 0.8, isWin ? 2 : -2);
  });
  const result = evaluatePredictionCalibration(trades);
  assert.equal(result.chronologicalEarlyWindow.balancedDirectionalAccuracy, 1);
  assert.equal(result.chronologicalRecentWindow.balancedDirectionalAccuracy, 0.5);
  assert.equal(result.driftDetected, true);
  assert.equal(result.status, "PREDICTION_QUALITY_DEGRADATION_REVIEW");
  assert.equal(result.automaticModelRollback, false);
});

test("prediction calibration waits for enough valid non-neutral outcomes", () => {
  const result = evaluatePredictionCalibration([trade(0, 0.8, 2)]);
  assert.equal(result.status, "COLLECTING_CALIBRATION_EVIDENCE");
  assert.equal(result.confirmedPredictions, 1);
});

test("execution assurance measures slippage latency and unresolved states", () => {
  const result = buildExecutionAssuranceReport({
    liveExecution: { results: [
      { status: "SWAP_V2_BUY_CONFIRMED", signature: "sig-a", executionAttempted: true,
        executionSlippagePercent: 0.4, latencyMs: 100 },
      { status: "BUY_SUBMISSION_UNKNOWN_HOLD", executionAttempted: true,
        executionSlippagePercent: 1.2, latencyMs: 300 }
    ] },
    pendingReconciliation: { unresolved: 1 },
    positionMonitoring: { results: [] }
  });
  assert.equal(result.attempted, 2);
  assert.equal(result.confirmed, 1);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.averageSlippagePercent, 0.8);
  assert.equal(result.p95LatencyMs, 300);
  assert.equal(result.status, "RECONCILIATION_REQUIRED");
  assert.equal(result.automaticResubmission, false);
});

test("execution assurance flags duplicate transaction signatures", () => {
  const result = buildExecutionAssuranceReport({ liveExecution: { results: [
    { status: "SWAP_V2_BUY_CONFIRMED", signature: "same" },
    { status: "SWAP_V2_SELL_CONFIRMED", signature: "same" }
  ] } });
  assert.equal(result.duplicateSignatures.length, 1);
  assert.ok(result.blockers.includes("DUPLICATE_TRANSACTION_SIGNATURE_REPORTED"));
});
