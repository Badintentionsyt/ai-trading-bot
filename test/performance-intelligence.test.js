"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  analyzeClosedTradePerformance,
  scorePositionHealth,
  buildPositionHealthReport,
  diagnoseEntryFailures,
  buildProfitProtectionReport,
  buildStrategyResearch,
  buildPerformanceIntelligence
} = require("../performance-intelligence");

test("closed-trade performance groups only explicit labels and uses realized PnL", () => {
  const trades = [
    ...Array.from({ length: 5 }, (_, i) => ({
      orderId: "win-" + i, costUsd: 20, proceedsUsd: 24,
      realizedPnlUsd: 4, entryStrategy: "DIP_RECOVERY"
    })),
    { orderId: "unknown", costUsd: 20, realizedPnlUsd: -2 },
    { orderId: "bad", costUsd: 20, realizedPnlUsd: null }
  ];
  const result = analyzeClosedTradePerformance(trades);
  assert.equal(result.confirmedClosedTradeSamples, 6);
  assert.equal(result.invalidOrUnconfirmedSamplesExcluded, 1);
  const dip = result.signalPerformance.find(item => item.signal === "DIP_RECOVERY");
  assert.equal(dip.status, "SAMPLE_READY_FOR_REVIEW");
  assert.equal(dip.winRate, 1);
  assert.equal(dip.realizedPnlUsd, 20);
  assert.equal(dip.eligibleForComparison, true);
  assert.equal(result.signalPerformance.find(item => item.signal === "UNATTRIBUTED").eligibleForComparison, false);
});

test("small strategy samples remain unranked", () => {
  const result = analyzeClosedTradePerformance([
    { orderId: "one", costUsd: 20, realizedPnlUsd: 5, strategy: "MOMENTUM" }
  ]);
  assert.equal(result.signalPerformance[0].status, "INSUFFICIENT_SAMPLE");
  assert.equal(result.signalPerformance[0].eligibleForComparison, false);
});

test("position health flags missing executable marks as unknown", () => {
  assert.equal(scorePositionHealth({ signal: "MARK_UNAVAILABLE" }).status, "UNKNOWN");
});

test("position health warns on high quote impact and active trailing protection", () => {
  const result = scorePositionHealth({
    estimatedPnlPercent: 22,
    markPriceImpactPercent: 3,
    trailingExit: { activated: true }
  });
  assert.equal(result.status, "WATCH");
  assert.ok(result.warnings.includes("SELL_QUOTE_IMPACT_OVER_2_PERCENT"));
  assert.ok(result.warnings.includes("TRAILING_PROFIT_PROTECTION_ACTIVE"));
});

test("position health report counts all positions without inventing missing values", () => {
  const result = buildPositionHealthReport({ results: [
    { mint: "a", signal: "HOLD", estimatedPnlPercent: 4 },
    { mint: "b", signal: "MARK_UNAVAILABLE" }
  ] });
  assert.equal(result.checked, 2);
  assert.equal(result.healthy, 1);
  assert.equal(result.unknown, 1);
});

test("entry failure diagnosis separates scanner, quote, and execution stages", () => {
  const result = diagnoseEntryFailures({
    scan: { rejected: [{ reason: "LP_LOCK_LOW" }, { reason: "LP_LOCK_LOW" }, { reason: "MINT_AUTHORITY_ACTIVE" }] },
    preflight: { results: [{ mode: "REJECTED", reason: "ROUND_TRIP_QUOTE_COST" }, { mode: "QUOTE_ONLY" }] },
    liveExecution: { results: [
      { status: "BUY_NOT_SUBMITTED", executionAttempted: false },
      { status: "SWAP_V2_BUY_CONFIRMED", executionAttempted: true }
    ] }
  });
  assert.equal(result.scannerRejectionReasons[0].reason, "LP_LOCK_LOW");
  assert.equal(result.quotePassed, 1);
  assert.equal(result.liveExecutionAttempted, 1);
  assert.equal(result.confirmedBuys, 1);
});

test("profit protection reports only confirmed sell events and existing trailing signals", () => {
  const result = buildProfitProtectionReport({ results: [
    { trailingExit: { activated: true, triggered: false }, execution: "NOT_EXECUTED" },
    { trailingExit: { activated: true, triggered: true }, execution: "SWAP_V2_PARTIAL_SELL_CONFIRMED" },
    { execution: "SWAP_V2_SELL_CONFIRMED" }
  ] });
  assert.equal(result.trailingProtectionActive, 2);
  assert.equal(result.trailingExitSignals, 1);
  assert.equal(result.partialProfitSellsConfirmed, 1);
  assert.equal(result.fullSellsConfirmed, 1);
});

test("strategy lab never promotes a strategy automatically", () => {
  const result = buildStrategyResearch([], { strategyTournament: { status: "RESEARCH_ONLY" } });
  assert.equal(result.status, "COLLECTING_EVIDENCE");
  assert.equal(result.automaticPromotion, false);
  assert.equal(result.historicalReplayStatus, "NOT_CLAIMED_WITHOUT_TIMESTAMPED_HISTORICAL_CANDIDATE_DATA");
});

test("combined performance intelligence is diagnostics-only and handles absent inputs", () => {
  const result = buildPerformanceIntelligence({});
  assert.equal(result.positionHealth.status, "POSITION_MONITOR_NOT_RUN");
  assert.equal(result.tradePerformance.status, "WAITING_FOR_CONFIRMED_CLOSED_TRADES");
  assert.match(result.policy, /NO_BUDGET_OR_RISK_LIMIT_CHANGE/);
});
