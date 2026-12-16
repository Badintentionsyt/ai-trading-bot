"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreCandidate } = require("../trade-selection");

function candidate(overrides = {}) {
  return {
    address: "So11111111111111111111111111111111111111112",
    liquidity: 250_000,
    volume24h: 12_000_000,
    transactions24h: 1_000,
    buyRatio24h: 0.65,
    volumeLiquidityRatio: 0.8,
    pairQuality: 75,
    activity: {
      oneHour: { buyRatio: 0.62, transactions: 200 },
      sixHours: { buyRatio: 0.60, transactions: 500 }
    },
    priceChanges: { fiveMinutes: 2, oneHour: 5, sixHours: 8 },
    marketAcceleration: {
      volumeGrowthPercent: null,
      transactionGrowthPercent: null,
      liquidityGrowthPercent: null
    },
    ...overrides
  };
}

test("provider price divergence applies a bounded ranking penalty only", () => {
  const baseline = scoreCandidate(candidate());
  const penalized = scoreCandidate(candidate({ providerPriceRankingPenalty: 8 }));
  assert.equal(penalized.providerPriceRankingPenalty, 8);
  assert.equal(baseline.total - penalized.total, 8);
});

test("provider price ranking penalty is clamped to its hard maximum", () => {
  const baseline = scoreCandidate(candidate());
  const penalized = scoreCandidate(candidate({ providerPriceRankingPenalty: 999 }));
  assert.equal(penalized.providerPriceRankingPenalty, 10);
  assert.equal(baseline.total - penalized.total, 10);
});
