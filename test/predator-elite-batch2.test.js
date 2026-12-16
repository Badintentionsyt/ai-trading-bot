"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateAdaptiveExit, replayMarketHistory, detectLearningDrift,
  detectAdversarialToken, buildDecisionExplanation } = require("../predator-elite-batch2");

test("adaptive exit only advises and never weakens the hard stop", () => {
  const r = evaluateAdaptiveExit({ entryPrice: 1, currentPrice: 1.2, peakPrice: 1.3,
    hardStopPrice: 0.85, liquidityChangePercent: -30, momentumChangePercent: -12,
    volatilityPercent: 60 });
  assert.equal(r.autoExecute, false);
  assert.equal(r.hardStopPreserved, true);
  assert.ok(r.suggestedTrailPrice >= 0.85);
  assert.equal(r.recommendation, "REVIEW_TIGHTER_PROTECTION");
});
test("adaptive exit fails closed when position data is incomplete", () => {
  assert.equal(evaluateAdaptiveExit({}).status, "INSUFFICIENT_DATA");
});
test("historical replay is deterministic and uses only supplied observations", () => {
  const observations = [
    { timestamp: 1, price: 1, eligible: true, approved: true, signal: "MOMENTUM" },
    { timestamp: 2, price: 1.4 }
  ];
  const a = replayMarketHistory({ observations, feeBps: 0, slippageBps: 0,
    takeProfitPercent: 30, strategyVersion: "v1" });
  const b = replayMarketHistory({ observations, feeBps: 0, slippageBps: 0,
    takeProfitPercent: 30, strategyVersion: "v1" });
  assert.deepEqual(a, b);
  assert.equal(a.completedTrades, 1);
  assert.equal(a.mode, "OFFLINE_HISTORICAL_REPLAY_NOT_SHADOW_TRADING");
});
test("historical replay rejects malformed configuration", () => {
  assert.throws(() => replayMarketHistory({ initialCapitalUsd: -1 }), /HISTORICAL_REPLAY_INPUT_INVALID/);
});
test("learning drift requires sufficient samples and only recommends review", () => {
  const r = detectLearningDrift({
    baseline: { sampleCount: 50, winRate: 0.7, expectancyPercent: 8, weight: 1 },
    current: { sampleCount: 50, winRate: 0.5, expectancyPercent: 1, weight: 1.4 }
  });
  assert.equal(r.status, "DRIFT_WARNING");
  assert.equal(r.automaticRollback, false);
  assert.equal(detectLearningDrift({}).status, "INSUFFICIENT_HISTORY");
});
test("adversarial detector identifies feed disagreement without asserting fraud", () => {
  const r = detectAdversarialToken({ token: { liquidityChangePercent: -40 },
    feedObservations: [{ price: 1, liquidityUsd: 100000 }, { price: 1.1, liquidityUsd: 10000 }] });
  assert.ok(r.flags.includes("RAPID_LIQUIDITY_CONTRACTION"));
  assert.ok(r.flags.includes("CONFLICTING_MARKET_FEEDS"));
  assert.equal(r.verdict, "RISK_INDICATORS_NOT_PROOF_OF_MANIPULATION");
});
test("adversarial detector reports unknown when evidence is absent", () => {
  assert.equal(detectAdversarialToken({}).status, "UNKNOWN");
});
test("decision explanation records evidence and safeguards without executing", () => {
  const r = buildDecisionExplanation({ decision: "REJECT", candidate: { symbol: "TEST" },
    eligibilityReasons: ["LOW_LIQUIDITY"], safeguards: ["EMERGENCY_SHIELD"] });
  assert.equal(r.decision, "REJECT");
  assert.deepEqual(r.eligibilityReasons, ["LOW_LIQUIDITY"]);
  assert.ok(r.note.includes("DOES_NOT_APPROVE"));
});
