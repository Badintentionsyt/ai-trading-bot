"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  analyzeWalletNetwork, assessPortfolioExposure, analyzeOnChainEvents,
  calibrateSignals, rankExecutionRoutes, buildTradeAutopsy,
  auditAdvancedIntelligenceInputs
} = require("../advanced-intelligence");

test("wallet graph identifies connected clusters only from explicit graph edges", () => {
  assert.equal(analyzeWalletNetwork().status, "UNKNOWN");
  const result = analyzeWalletNetwork({
    wallets: ["a", "b", "c", "d"].map(address => ({ address })),
    edges: [{ from: "a", to: "b", type: "SHARED_FUNDER" },
      { from: "b", to: "c", type: "CO_TRADING" }]
  });
  assert.equal(result.clusterCount, 1);
  assert.equal(result.clusters[0].size, 3);
});

test("portfolio exposure sums explicit positions and reports correlated pairs without guessing", () => {
  const result = assessPortfolioExposure({
    positions: [{ valueUsd: 100, exposureGroup: "meme" }],
    candidates: [{ proposedExposureUsd: 50, exposureGroup: "meme" }],
    correlationPairs: [{ assetA: "A", assetB: "B", correlation: 0.82 }]
  });
  assert.equal(result.combinedExposureUsd, 150);
  assert.equal(result.groupExposureUsd.meme, 150);
  assert.equal(result.highCorrelationPairs.length, 1);
});

test("on-chain event intelligence ignores unknown and stale events", () => {
  const now = 1_800_000_000_000;
  const result = analyzeOnChainEvents([
    { type: "MINT_AUTHORITY_ENABLED", timestamp: now - 1000, signature: "sig" },
    { type: "UNKNOWN", timestamp: now - 1000 },
    { type: "LIQUIDITY_REMOVAL", timestamp: now - 60 * 60_000 }
  ], now);
  assert.equal(result.eventCount, 1);
  assert.equal(result.level, "HIGH");
  assert.equal(analyzeOnChainEvents([], now).status, "UNKNOWN");
  assert.equal(analyzeOnChainEvents([
    { type: "LIQUIDITY_REMOVAL", timestamp: now - 60 * 60_000 }
  ], now).status, "UNKNOWN");
});

test("signal calibration requires minimum evidence and keeps weights bounded", () => {
  const outcomes = Array.from({ length: 20 }, (_, index) => ({
    signal: "EARLY_VOLUME", profitable: index < 15, pnlPercent: index < 15 ? 8 : -4
  }));
  const result = calibrateSignals(outcomes);
  assert.equal(result.status, "CALIBRATED");
  assert.equal(result.signals[0].sampleCount, 20);
  assert.ok(result.signals[0].suggestedWeightMultiplier >= 0.5);
  assert.ok(result.signals[0].suggestedWeightMultiplier <= 1.5);
  assert.equal(calibrateSignals(outcomes.slice(0, 5)).status, "INSUFFICIENT_HISTORY");
});

test("execution route ranking prefers better net output after risk and latency adjustments", () => {
  const result = rankExecutionRoutes([
    { routeId: "fast", outAmountUsd: 100, feeUsd: 0, latencyMs: 100, priceImpactPercent: 1, successRate: 0.99 },
    { routeId: "poor", outAmountUsd: 102, feeUsd: 1, latencyMs: 1000, priceImpactPercent: 5, successRate: 0.7 }
  ]);
  assert.equal(result.status, "RANKED");
  assert.equal(result.selectedRouteId, "fast");
  assert.equal(rankExecutionRoutes([]).status, "UNKNOWN");
});

test("trade autopsy reports measurable evidence and explicitly lists missing context", () => {
  const result = buildTradeAutopsy({
    candidate: { mint: "mint", symbol: "TEST" },
    preflight: { roundTripLossPercent: 1.2 },
    execution: { executionSlippagePercent: 0.8, realizedPnlPercent: -3 },
    marketAfter: { priceChangePercent: -2 }
  });
  assert.equal(result.outcome, "LOSS");
  assert.equal(result.factors.length, 4);
  assert.ok(result.missingEvidence.includes("walletGraph"));
  assert.equal(buildTradeAutopsy().status, "INSUFFICIENT_EVIDENCE");
});

test("advanced intelligence readiness reports missing feeds and never labels them as active", () => {
  const empty = auditAdvancedIntelligenceInputs();
  assert.equal(empty.status, "NO_OPTIONAL_INPUTS_AVAILABLE");
  assert.equal(empty.availableSystems, 0);
  assert.equal(empty.systems.walletNetwork.status, "NO_DATA");
  assert.equal(empty.systems.onChainEvents.status, "NO_DATA");

  const partial = auditAdvancedIntelligenceInputs({
    walletNetwork: { wallets: [{ address: "a" }], edges: [{ from: "a", to: "b", type: "SHARED_FUNDER" }] },
    onChainEvents: [{ type: "LIQUIDITY_REMOVAL", timestamp: Date.now() }],
    routeOptions: [{ routeId: "route-a", outAmountUsd: 10 }]
  });
  assert.equal(partial.status, "PARTIAL_INPUTS_AVAILABLE");
  assert.equal(partial.availableSystems, 3);
  assert.equal(partial.systems.walletNetwork.status, "DATA_AVAILABLE");
  assert.match(partial.systems.executionRoutes.influence, /JUPITER_ORDER_RESPONSE/);
  assert.match(partial.policy, /NO_DATA/);
});
