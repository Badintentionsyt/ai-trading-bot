"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { optimizeEntryTiming, runStrategyTournament, analyzeExecutionQuality } =
  require("../predator-optimization-lab");

function rows(n, overrides = {}) {
  return Array.from({ length: n }, (_, i) => ({
    orderId: "id-" + i, costUsd: 20, realizedPnlUsd: i % 2 ? -1 : 3,
    entryStrategy: i % 2 ? "FAST" : "CONFIRM",
    signalPriceUsd: 1, confirmationPriceUsd: 1.02, exitPriceUsd: 1.1,
    ...overrides
  }));
}

test("entry timing optimizer compares paired immediate and confirmed entry marks", () => {
  const result = optimizeEntryTiming(rows(20));
  assert.equal(result.status, "COUNTERFACTUAL_SAMPLE_VALIDATED");
  assert.equal(result.preferredTiming, "IMMEDIATE_ENTRY");
  assert.equal(optimizeEntryTiming(rows(2)).status, "COLLECTING_COUNTERFACTUAL_SAMPLES");
  assert.equal(optimizeEntryTiming(rows(20).map(({ signalPriceUsd, confirmationPriceUsd, ...r }) => r))
    .status, "WAITING_FOR_PRICE_PATH_EVIDENCE");
});

test("strategy tournament validates only adequately sampled profitable strategies", () => {
  const data = [
    ...rows(20, { entryStrategy: "WINNER", realizedPnlUsd: 4 }),
    ...rows(20, { entryStrategy: "LOSER", realizedPnlUsd: -2 }),
    { orderId: "", costUsd: 20, realizedPnlUsd: 100, entryStrategy: "FAKE" }
  ];
  const result = runStrategyTournament(data);
  assert.equal(result.researchLeader, "WINNER");
  assert.equal(result.strategies.find(row => row.strategy === "WINNER").validated, true);
  assert.match(result.promotionPolicy, /NO_AUTOMATIC/);
});

test("execution quality reports slippage, latency percentiles and failure phases without signatures", () => {
  const result = analyzeExecutionQuality({ results: [
    { status: "SWAP_V2_BUY_CONFIRMED", signature: "secret-signature",
      executionSlippagePercent: 0.5, quoteTelemetry: { durationMs: 100 },
      executionTelemetry: { durationMs: 250 } },
    { status: "BUY_SUBMISSION_UNKNOWN_HOLD", phase: "EXECUTE_SUBMITTED",
      quoteTelemetry: { durationMs: 200 } }
  ] });
  assert.equal(result.confirmedCount, 1);
  assert.equal(result.slippage.averagePercent, 0.5);
  assert.equal(result.quoteLatency.p95Ms, 200);
  assert.deepEqual(result.failurePhases, { EXECUTE_SUBMITTED: 1 });
  assert.equal(JSON.stringify(result).includes("secret-signature"), false);
});

test("optimization lab rejects malformed inputs", () => {
  assert.throws(() => optimizeEntryTiming(null), /OPTIMIZATION_LAB_TRADES_INVALID/);
  assert.throws(() => runStrategyTournament([], 0), /STRATEGY_TOURNAMENT_INPUT_INVALID/);
});
