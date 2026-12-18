"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateAccumulationRadar, evaluateWalletFlow, evaluateOpportunityIntelligence,
  evaluateRejectedOutcome, evaluateExecutionQuality
} = require("../opportunity-intelligence");

test("accumulation radar detects expanding activity while price remains early", () => {
  const result = evaluateAccumulationRadar({
    marketAcceleration: { volumeGrowthPercent: 30, transactionGrowthPercent: 25, liquidityGrowthPercent: 8 },
    priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 18 }
  });
  assert.equal(result.status, "ACCUMULATION_CONFIRMED");
  assert.ok(result.signals.includes("PRICE_STILL_EARLY"));
  assert.ok(result.score <= 9);
});

test("missing accumulation and wallet evidence is neutral, not bullish", () => {
  assert.equal(evaluateAccumulationRadar({}).score, 0);
  const flow = evaluateWalletFlow({});
  assert.equal(flow.status, "WALLET_FLOW_UNKNOWN");
  assert.equal(flow.score, 0);
  assert.equal(evaluateOpportunityIntelligence({}).scoreAdjustment, 0);
});

test("wallet-flow intelligence rewards diverse inflow and penalizes concentration or coordination", () => {
  const healthy = evaluateWalletFlow({ walletFlow: {
    independentBuyers: 8, uniqueBuyers: 12, topHolderShare: 0.18, netInflowUsd: 5000
  }});
  const risky = evaluateWalletFlow({ walletFlow: {
    independentBuyers: 2, uniqueBuyers: 3, topHolderShare: 0.62,
    netInflowUsd: -1000, suspiciousCoordination: true
  }});
  assert.equal(healthy.status, "HEALTHY_FLOW_SIGNAL");
  assert.ok(healthy.score > risky.score);
  assert.equal(risky.status, "ADVERSE_FLOW_SIGNAL");
});

test("opportunity scoring remains bounded and penalizes negative quote economics", () => {
  const result = evaluateOpportunityIntelligence({
    marketAcceleration: { volumeGrowthPercent: 30, transactionGrowthPercent: 25, liquidityGrowthPercent: 8 },
    priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 18 },
    tradeEconomics: { netRewardRisk: 0.5, expectedNetProfitUsd: -1 }
  });
  assert.ok(result.scoreAdjustment >= -10 && result.scoreAdjustment <= 10);
  assert.ok(result.economics.score < 0);
});

test("rejected-token replay labels measured outcomes without changing eligibility", () => {
  assert.equal(evaluateRejectedOutcome({ rejected: true, rejectionReason: "CHASE",
    maxGainPercent: 180, maxDrawdownPercent: -12 }).label, "MISSED_MAJOR_RUNNER");
  assert.equal(evaluateRejectedOutcome({ rejected: true, rejectionReason: "RUG",
    maxGainPercent: 4, maxDrawdownPercent: -70 }).label, "REJECTION_AVOIDED_MAJOR_DRAWDOWN");
  assert.equal(evaluateRejectedOutcome({ rejected: true, maxGainPercent: 50 }).learnable, false);
});

test("execution quality uses confirmed samples and returns bounded adjustments", () => {
  assert.equal(evaluateExecutionQuality([]).status, "NO_CONFIRMED_EXECUTION_DATA");
  const result = evaluateExecutionQuality([
    { confirmed: true, slippageBps: 350, delayMs: 1000 },
    { confirmed: true, slippageBps: 250, delayMs: 2000 },
    { confirmed: false, slippageBps: 9999, delayMs: 9999 }
  ]);
  assert.equal(result.samples, 2);
  assert.equal(result.averageSlippageBps, 300);
  assert.equal(result.averageDelayMs, 1500);
  assert.ok(result.scoreAdjustment >= -8 && result.scoreAdjustment <= 2);
});
