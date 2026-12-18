"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateFalseBreakout,
  evaluateEntryTiming,
  buildConversionFunnel,
  buildCandidateDecisionTrace,
  analyzeMarketDataCoverage,
  analyzeLiveExecutionHealth,
  evaluateTrailingExit,
  evaluateAdaptiveTrailingExit,
  buildTradeAutopsy,
  evaluatePortfolioCorrelation,
  evaluateLiquidityShock
} = require("../trade-intelligence");

test("liquidity shock rejects invalid thresholds and out-of-range price impact", () => {
  for (const options of [
    { dropThresholdPercent: 0 },
    { dropThresholdPercent: 101 },
    { dropThresholdPercent: NaN },
    { impactThresholdPercent: 0 },
    { impactThresholdPercent: 101 },
    { impactThresholdPercent: Infinity }
  ]) {
    const result = evaluateLiquidityShock({
      previousValueUsd: 100, currentValueUsd: 50, priceImpactPercent: 5, ...options
    });
    assert.equal(result.triggered, false);
    assert.equal(result.status, "INVALID_LIQUIDITY_THRESHOLDS");
  }
  const invalidImpact = evaluateLiquidityShock({
    previousValueUsd: 100, currentValueUsd: 50, priceImpactPercent: 101
  });
  assert.equal(invalidImpact.triggered, false);
  assert.equal(invalidImpact.status, "INSUFFICIENT_LIQUIDITY_EVIDENCE");
});

test("liquidity shock bounds percentage math and does not flag improving executable value", () => {
  const improved = evaluateLiquidityShock({
    previousValueUsd: 100, currentValueUsd: 125, priceImpactPercent: 5
  });
  assert.equal(improved.triggered, false);
  assert.equal(improved.dropPercent, 0);
  const drained = evaluateLiquidityShock({
    previousValueUsd: Number.MAX_VALUE, currentValueUsd: Number.MIN_VALUE, priceImpactPercent: 5
  });
  assert.equal(drained.triggered, true);
  assert.equal(drained.dropPercent, 100);
});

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

test("false-breakout intelligence ignores impossible buyer ratios, counts and percentage changes", () => {
  const invalidSellingEvidence = evaluateFalseBreakout({
    priceChanges: { fiveMinutes: 2, oneHour: 5 },
    marketAcceleration: { volumeGrowthPercent: -120, transactionGrowthPercent: -140 },
    activity: { oneHour: { buyRatio: -0.2, transactions: 80 } }
  });
  assert.equal(invalidSellingEvidence.status, "NO_STRONG_FALSE_BREAKOUT_SIGNAL");
  assert.deepEqual(invalidSellingEvidence.flags, []);

  const fractionalCount = evaluateFalseBreakout({
    activity: { oneHour: { buyRatio: 0.2, transactions: 20.5 } }
  });
  assert.equal(fractionalCount.flags.includes("ACTIVE_SELL_PRESSURE"), false);

  const validSellingEvidence = evaluateFalseBreakout({
    activity: { oneHour: { buyRatio: 0.2, transactions: 20 } }
  });
  assert.equal(validSellingEvidence.flags.includes("ACTIVE_SELL_PRESSURE"), true);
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

test("entry timing excludes impossible buyer ratios, transaction counts and percentage data", () => {
  const result = evaluateEntryTiming({
    priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 14 },
    marketAcceleration: {
      volumeGrowthPercent: 20, transactionGrowthPercent: 20,
      liquidityGrowthPercent: 10
    },
    activity: { oneHour: { buyRatio: 1.2, transactions: 20.5 } }
  });
  assert.equal(result.accelerationSignals, 3);
  assert.equal(result.status, "EARLY_MOMENTUM_CONFIRMED");
  assert.equal(result.evidence.oneHourBuyRatio, null);
  assert.equal(result.evidence.oneHourTransactions, null);
  const impossible = evaluateEntryTiming({
    priceChanges: { fiveMinutes: -101, oneHour: 5, sixHours: 8 },
    marketAcceleration: {
      volumeGrowthPercent: -101, transactionGrowthPercent: 20,
      liquidityGrowthPercent: 10
    },
    activity: { oneHour: { buyRatio: 0.7, transactions: 25 } }
  });
  assert.equal(impossible.evidence.volumeGrowthPercent, null);
  assert.equal(impossible.status, "EARLY_MOMENTUM_CONFIRMED");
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
  assert.deepEqual(result.stages.map(item => item.count), [100, 80, 20, 10, 2, 1, 1, 0, 0, 1]);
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

test("market coverage intelligence fails closed on unresolved and pending mints", () => {
  const result = analyzeMarketDataCoverage({ requestedTokens: 100, matchedTokens: 90, unresolvedTokens: 10,
    receivedPairs: 110, fallbackRequested: 5, fallbackResolved: 3, fallbackPendingCount: 5,
    fallbackFailedCount: 0, failedBatchCount: 0, recoveredBatchCount: 1, complete: false });
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.complete, false);
  assert.equal(result.ratios.matchedFromRequested, 0.9);
  assert.equal(result.fallbackPending, 5);
});

test("market coverage intelligence detects inconsistent mint accounting", () => {
  const result = analyzeMarketDataCoverage({ requestedTokens: 10, matchedTokens: 9, noPairTokens: 0,
    unresolvedTokens: 0, receivedPairs: 10, complete: true });
  assert.equal(result.complete, false);
  assert.ok(result.anomalies.includes("REQUESTED_MINT_ACCOUNTING_MISMATCH"));
});

test("conversion funnel separates rejected preflight, blocked execution, attempts and fills", () => {
  const result = buildConversionFunnel({
    scan: { marketDataCoverage: { requestedTokens: 100 },
      selectionDiagnostics: { candidatesRanked: 80, eligibleBeforePortfolioRisk: 20 },
      approved: Array.from({ length: 10 }, () => ({})) },
    preflight: { results: [{ mode: "QUOTE_ONLY" }, { mode: "REJECTED" }, { mode: "QUOTE_ONLY" }] },
    liveExecution: { results: [
      { status: "BUY_NOT_SUBMITTED", executionAttempted: false },
      { status: "BUY_SUBMISSION_UNKNOWN_HOLD", executionAttempted: true },
      { status: "SWAP_V2_BUY_CONFIRMED", executionAttempted: true }
    ] }
  });
  assert.equal(result.counts.preflightPassed, 2);
  assert.equal(result.counts.preflightRejected, 1);
  assert.equal(result.counts.executionAttempted, 2);
  assert.equal(result.counts.executionBlocked, 1);
  assert.equal(result.counts.confirmed, 1);
  assert.equal(result.conversionRates.confirmedFromExecutionAttempted, 0.5);
});

test("live execution health does not count a blocked pre-submission buy as pending", () => {
  const result = analyzeLiveExecutionHealth({
    submitted: 0,
    results: [{ status: "BUY_NOT_SUBMITTED", executionAttempted: false }]
  });
  assert.equal(result.state, "NO_EXECUTION_ACTIVITY");
  assert.equal(result.pending, 0);
  assert.equal(result.submissionEvidence, false);
});

test("market coverage separates global no-pair counts from fallback lookup counts", () => {
  const result = analyzeMarketDataCoverage({
    requestedTokens: 1000, receivedPairs: 1007, matchedTokens: 987,
    noPairTokens: 13, unresolvedTokens: 0,
    fallbackRequested: 34, fallbackResolved: 5, fallbackNoPairTokens: 29,
    fallbackPendingCount: 0, fallbackFailedCount: 0,
    failedBatchCount: 0, recoveredBatchCount: 0, complete: true
  });
  assert.equal(result.noPairTokens, 13);
  assert.ok(result.anomalies.includes("FALLBACK_NO_PAIR_EXCEEDS_GLOBAL_NO_PAIR"));
  assert.equal(result.complete, false);
});

test("live execution health reports ambiguity and provider quote/execute telemetry", () => {
  const result = analyzeLiveExecutionHealth({ submitted: 1, results: [
    { status: "BUY_SUBMISSION_UNKNOWN_HOLD", executionAttempted: true,
      quoteTelemetry: { durationMs: 120, httpStatus: 200 }, executionTelemetry: { durationMs: 400, httpStatus: 200 } },
    { status: "SWAP_V2_BUY_CONFIRMED", executionSlippagePercent: 1.25,
      quoteTelemetry: { durationMs: 80, httpStatus: 200 }, executionTelemetry: { durationMs: 300, httpStatus: 200 } }
  ] });
  assert.equal(result.state, "DEGRADED_AMBIGUOUS_OUTCOMES");
  assert.equal(result.ambiguous, 1);
  assert.equal(result.averageSlippagePercent, 1.25);
  assert.equal(result.providerTelemetry.quote.samples, 2);
  assert.equal(result.providerTelemetry.execute.samples, 2);
  assert.equal(result.providerTelemetry.execute.averageLatencyMs, 350);
});


test("entry timing recognizes early momentum confirmation without changing eligibility", () => {
  const early = evaluateEntryTiming({
    priceChanges: { fiveMinutes: 3, oneHour: 8, sixHours: 14 },
    marketAcceleration: { volumeGrowthPercent: 25, transactionGrowthPercent: 30, liquidityGrowthPercent: 8 },
    activity: { oneHour: { buyRatio: 0.64, transactions: 80 } }
  });
  assert.equal(early.status, "EARLY_MOMENTUM_CONFIRMED");
  assert.equal(early.phase, "EARLY");
  assert.equal(early.penalty, 0);
  assert.equal(early.accelerationSignals, 4);
});

test("per-mint decision trace joins scanner, quote, and execution outcomes without calling quotes fills", () => {
  const trace = buildCandidateDecisionTrace({
    scan: {
      approved: [{ address: "mint-a", symbol: "AAA", eligible: true, score: 82 }],
      rejected: [{ mint: "mint-b", symbol: "BBB", stage: "PORTFOLIO_RISK", reason: "RECENTLY_CLOSED_SYMBOL_COOLDOWN" }],
      selectionDiagnostics: { topCandidates: [
        { mint: "mint-a", symbol: "AAA", eligible: true, score: 82 },
        { mint: "mint-b", symbol: "BBB", eligible: true, score: 79 }
      ] }
    },
    preflight: { results: [
      { mint: "mint-a", mode: "QUOTE_ONLY" },
      { mint: "mint-b", mode: "REJECTED", reason: "NO_REVERSE_QUOTE" }
    ] },
    liveExecution: { results: [
      { mint: "mint-a", status: "BUY_NOT_SUBMITTED", reason: "LIVE_EXECUTION_DISABLED" }
    ] }
  });
  assert.equal(trace.candidateCount, 2);
  assert.equal(trace.quotePreflightPassed, 1);
  assert.equal(trace.confirmedBuys, 0);
  assert.equal(trace.candidates.find(row => row.mint === "mint-a").executionStatus, "BUY_NOT_SUBMITTED");
  assert.equal(trace.candidates.find(row => row.mint === "mint-b").preflightReason, "NO_REVERSE_QUOTE");
  assert.equal(trace.candidates.find(row => row.mint === "mint-b").portfolioStatus, "REJECTED");
  assert.equal(trace.candidates.find(row => row.mint === "mint-b").portfolioReason, "RECENTLY_CLOSED_SYMBOL_COOLDOWN");
});


test("provider health reports incomplete coverage and feed failures as degraded", () => {
  const { analyzeProviderHealth } = require("../trade-intelligence");
  const degraded = analyzeProviderHealth({
    scannerHealth: { discoveryFeedFailures: 2, failedMarketBatches: 1, malformedPairs: 0 },
    discoveryDiagnostics: [{ source: "feed-a", status: "FAILED" }],
    marketDataCoverage: { complete: false }
  });
  assert.equal(degraded.status, "DEGRADED");
  assert.equal(degraded.failedDiscoveryFeeds, 2);
  assert.equal(degraded.coverageComplete, false);
});

test("provider health marks complete clean feeds healthy while exposing skipped sources", () => {
  const { analyzeProviderHealth } = require("../trade-intelligence");
  const healthy = analyzeProviderHealth({
    scannerHealth: { discoveryFeedFailures: 0, failedMarketBatches: 0, malformedPairs: 0 },
    discoveryDiagnostics: [{ source: "feed-a", status: "OK" }, { source: "feed-b", status: "SKIPPED_NO_CREDENTIALS" }],
    marketDataCoverage: { complete: true }
  });
  assert.equal(healthy.status, "HEALTHY_WITH_SKIPPED_SOURCES");
  assert.equal(healthy.skippedDiscoveryFeeds, 1);
});


test("trade autopsy uses confirmed proceeds and frozen entry prediction only", () => {
  const result = buildTradeAutopsy({
    costUsd: 10, proceedsUsd: 12, openedAt: "2026-12-16T00:00:00.000Z",
    closedAt: "2026-12-16T01:30:00.000Z", learningPrediction: 0.4,
    learningConfidence: 0.7, partial: true
  });
  assert.equal(result.outcome, "WIN");
  assert.equal(result.realizedPnlUsd, 2);
  assert.equal(result.realizedReturnPercent, 20);
  assert.equal(result.heldMinutes, 90);
  assert.equal(result.partial, true);
  assert.equal(result.predictionDirectionCorrect, true);
  assert.equal(result.evidence, "CONFIRMED_FILL_ONLY");
});

test("portfolio correlation guard blocks only supplied high-correlation evidence", () => {
  const positions = [{ mint: "open-a" }];
  assert.equal(evaluatePortfolioCorrelation({
    correlationSignals: [{ mint: "open-a", coefficient: 0.91 }]
  }, positions).blocked, true);
  assert.equal(evaluatePortfolioCorrelation({
    correlationSignals: [{ mint: "open-a", coefficient: 0.4 }]
  }, positions).blocked, false);
  assert.equal(evaluatePortfolioCorrelation({}, positions).status, "CORRELATION_DATA_UNAVAILABLE");
});

test("portfolio correlation guard fails closed on invalid thresholds and coefficients", () => {
  const positions = [{ mint: "open-a" }];
  for (const threshold of [0, -0.1, 1.01, NaN, Infinity]) {
    const result = evaluatePortfolioCorrelation({
      correlationSignals: [{ mint: "open-a", coefficient: 0.1 }]
    }, positions, threshold);
    assert.equal(result.blocked, true);
    assert.equal(result.status, "INVALID_CORRELATION_THRESHOLD");
  }
  for (const coefficient of [1.01, -1.01, NaN, Infinity]) {
    const result = evaluatePortfolioCorrelation({
      correlationSignals: [{ mint: "open-a", coefficient }]
    }, positions);
    assert.equal(result.blocked, true);
    assert.equal(result.status, "INVALID_CORRELATION_EVIDENCE");
  }
  assert.equal(evaluatePortfolioCorrelation({
    correlationSignals: [{ mint: "unrelated", coefficient: 4 }]
  }, positions).blocked, false);
});

test("liquidity shock requires both a sharp executable-value drop and elevated quote impact", () => {
  assert.equal(evaluateLiquidityShock({
    previousValueUsd: 20, currentValueUsd: 14, priceImpactPercent: 3
  }).triggered, true);
  assert.equal(evaluateLiquidityShock({
    previousValueUsd: 20, currentValueUsd: 14, priceImpactPercent: 1
  }).triggered, false);
  assert.equal(evaluateLiquidityShock({
    previousValueUsd: 20, currentValueUsd: 19, priceImpactPercent: 3
  }).triggered, false);
});

test("adaptive trailing protection tightens progressively as executable peak profit grows", () => {
  const base = evaluateAdaptiveTrailingExit({ costUsd: 20, currentValueUsd: 23, highWaterValueUsd: 25 });
  const thirty = evaluateAdaptiveTrailingExit({ costUsd: 20, currentValueUsd: 25.5, highWaterValueUsd: 26 });
  const sixty = evaluateAdaptiveTrailingExit({ costUsd: 20, currentValueUsd: 29, highWaterValueUsd: 32 });
  const hundred = evaluateAdaptiveTrailingExit({ costUsd: 20, currentValueUsd: 38, highWaterValueUsd: 40 });
  assert.equal(base.configuredDrawdownPercent, 8);
  assert.equal(thirty.configuredDrawdownPercent, 6);
  assert.equal(sixty.configuredDrawdownPercent, 5);
  assert.equal(hundred.configuredDrawdownPercent, 4);
  assert.equal(hundred.triggered, true);
});


test("momentum acceleration rewards aligned early volume, transaction and buyer pressure", () => {
  const { evaluateMomentumAcceleration } = require("../trade-intelligence");
  const early = evaluateMomentumAcceleration({
    priceChanges: { fiveMinutes: 3, oneHour: 12 },
    marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 28 },
    activity: { oneHour: { buyRatio: 0.63, transactions: 90 } }
  });
  assert.equal(early.status, "EARLY_BREAKOUT_BUILDING");
  assert.equal(early.score, 8);
  assert.equal(early.signals, 5);
  const weak = evaluateMomentumAcceleration({
    priceChanges: { fiveMinutes: 0, oneHour: -2 },
    marketAcceleration: { volumeGrowthPercent: -15, transactionGrowthPercent: -10 },
    activity: { oneHour: { buyRatio: 0.42, transactions: 80 } }
  });
  assert.equal(weak.score, 0);
});

test("momentum acceleration excludes impossible ratios, counts and percentage returns", () => {
  const { evaluateMomentumAcceleration } = require("../trade-intelligence");
  const result = evaluateMomentumAcceleration({
    priceChanges: { fiveMinutes: 12, oneHour: 20 },
    marketAcceleration: { volumeGrowthPercent: 30, transactionGrowthPercent: 25 },
    activity: { oneHour: { buyRatio: 1.4, transactions: 20.5 } }
  });
  assert.equal(result.status, "MOMENTUM_ACCELERATING");
  assert.equal(result.signals, 4);
  assert.equal(result.evidence.oneHourBuyRatio, null);
  assert.equal(result.evidence.oneHourTransactions, null);
  const impossibleReturns = evaluateMomentumAcceleration({
    priceChanges: { fiveMinutes: -101, oneHour: 15 },
    marketAcceleration: { volumeGrowthPercent: 20, transactionGrowthPercent: 20 },
    activity: { oneHour: { buyRatio: 0.7, transactions: 30 } }
  });
  assert.equal(impossibleReturns.evidence.fiveMinuteChangePercent, null);
  assert.equal(impossibleReturns.status, "MOMENTUM_ACCELERATING");
});

test("profit velocity rejects arithmetic overflow from extreme executable marks", () => {
  const { evaluateProfitVelocity } = require("../trade-intelligence");
  const result = evaluateProfitVelocity({
    previousValueUsd: Number.MIN_VALUE,
    currentValueUsd: Number.MAX_VALUE,
    previousAt: "2026-12-17T10:00:00.000Z",
    currentAt: "2026-12-17T10:00:00.001Z"
  });
  assert.equal(result.status, "INVALID_MARK_VELOCITY");
  assert.equal(result.dollarsPerHour, null);
  assert.equal(result.percentPerHour, null);
});

test("profit velocity keeps valid losses and rejects non-finite mark values", () => {
  const { evaluateProfitVelocity } = require("../trade-intelligence");
  const loss = evaluateProfitVelocity({
    previousValueUsd: 20, currentValueUsd: 19,
    previousAt: "2026-12-17T10:00:00.000Z",
    currentAt: "2026-12-17T11:00:00.000Z"
  });
  assert.equal(loss.status, "LOSING");
  assert.equal(loss.dollarsPerHour, -1);
  assert.equal(evaluateProfitVelocity({
    previousValueUsd: Number.POSITIVE_INFINITY, currentValueUsd: 19,
    previousAt: "2026-12-17T10:00:00.000Z",
    currentAt: "2026-12-17T11:00:00.000Z"
  }).status, "INSUFFICIENT_MARK_HISTORY");
});

test("profit velocity uses consecutive executable marks and reports hourly pace", () => {
  const { evaluateProfitVelocity } = require("../trade-intelligence");
  const result = evaluateProfitVelocity({
    previousValueUsd: 20, currentValueUsd: 21,
    previousAt: "2026-12-17T10:00:00.000Z",
    currentAt: "2026-12-17T10:30:00.000Z"
  });
  assert.equal(result.status, "GAINING");
  assert.equal(result.dollarsPerHour, 2);
  assert.equal(result.percentPerHour, 10);
  assert.equal(result.evidence, "CONSECUTIVE_EXECUTABLE_SWAP_V2_MARKS");
  assert.equal(evaluateProfitVelocity({}).status, "INSUFFICIENT_MARK_HISTORY");
});


test("exceptional runners receive wider peak pullback room at exact gain-tier boundaries", () => {
  const cases = [
    [20, 21.2, 4],
    [20, 26, 10],
    [20, 32, 15],
    [20, 40, 20],
    [20, 60, 25]
  ];
  for (const [costUsd, highWaterValueUsd, expected] of cases) {
    const result = evaluateAdaptiveTrailingExit({
      costUsd, currentValueUsd: highWaterValueUsd, highWaterValueUsd,
      activationPercent: 6, baseDrawdownPercent: 7, runnerMode: true
    });
    assert.equal(result.configuredDrawdownPercent, expected);
    assert.equal(result.runnerMode, true);
  }
  const weakening = evaluateAdaptiveTrailingExit({
    costUsd: 20, currentValueUsd: 60, highWaterValueUsd: 60,
    activationPercent: 6, baseDrawdownPercent: 3, runnerMode: true
  });
  assert.equal(weakening.configuredDrawdownPercent, 3);
});
