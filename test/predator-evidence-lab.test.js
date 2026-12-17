"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { compareLiveAndShadow, detectFalsePositiveSignals, analyzeRegimePerformance } =
  require("../predator-evidence-lab");

function trades(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => ({
    orderId: "order-" + i, costUsd: 20, realizedPnlUsd: i % 2 ? -2 : 3,
    learningPrediction: 0.6, learningConfidence: 0.8,
    entryRegime: i % 2 ? "RISK_OFF" : "CONSTRUCTIVE",
    closedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    ...overrides
  }));
}

test("live versus shadow comparison keeps cohorts separate and labels shadow gross", () => {
  const live = trades(20);
  const shadow = Array.from({ length: 20 }, (_, i) => ({
    shadowId: "shadow-" + i, notionalUsd: 20, grossPnlUsd: 2,
    realizedReturnPercent: 10
  }));
  const result = compareLiveAndShadow(live, shadow);
  assert.equal(result.status, "BOTH_COHORTS_VALIDATED");
  assert.equal(result.live.sampleCount, 20);
  assert.equal(result.shadow.sampleCount, 20);
  assert.match(result.comparisonPolicy, /UNPAIRED_COHORTS/);
  assert.equal(compareLiveAndShadow(live, shadow.slice(0, 2)).status, "INSUFFICIENT_SAMPLE_SIZE");
});

test("false-positive detector uses confirmed outcomes and requires adequate samples", () => {
  const rows = trades(20);
  rows.push({ orderId: "", costUsd: 20, realizedPnlUsd: -100, learningPrediction: 0.9 });
  const result = detectFalsePositiveSignals(rows);
  assert.equal(result.confirmedTradeCount, 20);
  assert.equal(result.buckets[0].falsePositiveRate, 0.5);
  assert.equal(result.buckets[0].validated, true);
  assert.match(result.policy, /DOES_NOT_SUPPRESS/);
});

test("regime specialist reports separate regime performance and explicit unknowns", () => {
  const result = analyzeRegimePerformance(trades(24));
  assert.equal(result.regimes.length, 2);
  assert.ok(result.regimes.every(row => row.sampleCount === 12 && row.validated === false));
  assert.equal(analyzeRegimePerformance(trades(40, { entryRegime: "CONSTRUCTIVE" })).regimes[0].validated, true);
});

test("all evidence-lab analyzers reject malformed inputs", () => {
  assert.throws(() => compareLiveAndShadow(null), /EVIDENCE_LAB_TRADES_INVALID/);
  assert.throws(() => detectFalsePositiveSignals([], 0), /FALSE_POSITIVE_INPUT_INVALID/);
  assert.throws(() => analyzeRegimePerformance([], 0), /REGIME_PERFORMANCE_INPUT_INVALID/);
});
