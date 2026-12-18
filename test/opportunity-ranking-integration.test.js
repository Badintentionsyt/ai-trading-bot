"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreCandidate } = require("../trade-selection");

test("candidate ranking exposes accumulation, wallet flow and execution evidence", () => {
  const baseline = scoreCandidate({});
  const informed = scoreCandidate({
    marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 30, liquidityGrowthPercent: 10 },
    priceChanges: { fiveMinutes: 2, oneHour: 7, sixHours: 15 },
    walletFlow: { independentBuyers: 8, uniqueBuyers: 10, topHolderShare: 0.2, netInflowUsd: 2000 },
    tradeEconomics: { netRewardRisk: 2, expectedNetProfitUsd: 1 },
    executionSamples: [
      { confirmed: true, slippageBps: 50, delayMs: 800 },
      { confirmed: true, slippageBps: 70, delayMs: 900 }
    ]
  });
  assert.equal(informed.accumulationStatus, "ACCUMULATION_CONFIRMED");
  assert.equal(informed.walletFlowStatus, "HEALTHY_FLOW_SIGNAL");
  assert.equal(informed.executionQualityStatus, "EXECUTION_QUALITY_MEASURED");
  assert.ok(informed.opportunityIntelligenceAdjustment > 0);
  assert.ok(informed.total > baseline.total);
});

test("execution penalties and absent evidence never bypass eligibility", () => {
  const result = scoreCandidate({
    executionSamples: [
      { confirmed: true, slippageBps: 500, executionFailed: true },
      { confirmed: true, slippageBps: 600, executionFailed: true }
    ]
  });
  assert.equal(result.executionQualityStatus, "EXECUTION_QUALITY_DEGRADED");
  assert.ok(result.total >= 0 && result.total <= 100);
});
