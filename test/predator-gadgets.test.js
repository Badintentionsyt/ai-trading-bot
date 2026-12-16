"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreCandidate } = require("../trade-selection");
const {
  evaluateMarketRadar, evaluateWalletIntelligence,
  evaluateLiquidityTrap, evaluateEmergencyShield
} = require("../predator-gadgets");

test("market radar identifies early aligned acceleration with bounded ranking adjustment", () => {
  const result = evaluateMarketRadar({
    marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 22, liquidityGrowthPercent: 8 },
    activity: { oneHour: { buyRatio: 0.64, transactions: 80 } }
  });
  assert.equal(result.status, "SIGNALS_PRESENT");
  assert.ok(result.signals.includes("VOLUME_ACCELERATING"));
  assert.equal(result.rankAdjustment, 5);
});

test("market radar remains neutral when acceleration evidence is missing", () => {
  const result = evaluateMarketRadar({});
  assert.equal(result.status, "INSUFFICIENT_OR_NEUTRAL_DATA");
  assert.equal(result.rankAdjustment, 0);
});

test("wallet intelligence reports unknown without concentration evidence and flags concentration", () => {
  assert.equal(evaluateWalletIntelligence({}).status, "UNKNOWN");
  const result = evaluateWalletIntelligence({ topHoldersPercentage: 74, creatorPercentage: 12 });
  assert.equal(result.status, "HIGH_CONCENTRATION");
  assert.equal(result.safe, false);
  assert.equal(result.maxConcentrationPercent, 74);
});

test("liquidity trap requires fresh history and combines drain with shallow exit depth", () => {
  assert.equal(evaluateLiquidityTrap({ liquidity: 10000, growthPercent: -40, sampleAgeSeconds: 90 }).reject, true);
  assert.equal(evaluateLiquidityTrap({ liquidity: 10000, growthPercent: -40, sampleAgeSeconds: 20 }).status, "UNKNOWN");
  assert.equal(evaluateLiquidityTrap({ liquidity: 500000, growthPercent: -40, sampleAgeSeconds: 90 }).reject, false);
});

test("emergency shield blocks unsafe new entries but keeps its scope limited to entries", () => {
  const blocked = evaluateEmergencyShield({
    scannerHealth: { marketDataComplete: false },
    marketDataCoverage: { complete: false },
    riskState: { tradingHalted: true },
    pendingReconciliation: { entryGateBlocked: true }
  });
  assert.equal(blocked.status, "HALT_NEW_ENTRIES");
  assert.equal(blocked.allowNewEntries, false);
  assert.ok(blocked.blockers.includes("RISK_MANAGER_HALTED"));
  assert.equal(blocked.scope, "NEW_ENTRIES_ONLY");
});

test("emergency shield stays clear when known health checks are clean", () => {
  const result = evaluateEmergencyShield({
    scannerHealth: { marketDataComplete: true, durationMs: 1000, discoveryFeedCount: 10, discoveryFeedFailures: 0 },
    marketDataCoverage: { complete: true },
    riskState: { tradingHalted: false, staleMarkCount: 0 },
    pendingReconciliation: { entryGateBlocked: false, unresolved: 0 },
    executionHealth: { rpcHealthy: true, ambiguousSubmissions: 0 }
  });
  assert.equal(result.allowNewEntries, true);
  assert.deepEqual(result.blockers, []);
  assert.ok(!result.warnings.includes("EXECUTION_HEALTH_NOT_REPORTED"));
});

test("market radar adjustment reaches the scanner ranking score", () => {
  const base = {
    eligible: true, liquidity: 100000, volume24h: 3000000, transactions24h: 500,
    buyRatio24h: 0.6, volumeLiquidityRatio: 3, pairQuality: 80,
    priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 4 },
    activity: { oneHour: { buyRatio: 0.65, transactions: 100 },
      sixHours: { buyRatio: 0.6, transactions: 200 } }
  };
  const quiet = scoreCandidate(base);
  const accelerating = scoreCandidate({ ...base, marketAcceleration: {
    volumeGrowthPercent: 40, transactionGrowthPercent: 30, liquidityGrowthPercent: 8
  } });
  assert.ok(accelerating.total > quiet.total);
  assert.equal(accelerating.marketRadarAdjustment, 5);
});
