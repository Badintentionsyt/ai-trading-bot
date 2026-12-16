"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  calculateScore,
  getSelectionBreakdown,
  rankEligibleCandidates,
  SETTINGS
} = require("../scanner");

function candidate(overrides = {}) {
  return {
    address: "mint",
    eligible: true,
    liquidity: 250_000,
    volume24h: 25_000_000,
    transactions24h: 2_500,
    buyRatio24h: 0.62,
    volumeLiquidityRatio: 2,
    pairQuality: 85,
    priceChanges: { fiveMinutes: 1.5, oneHour: 8 },
    activity: {
      oneHour: { buyRatio: 0.62, transactions: 100 },
      sixHours: { buyRatio: 0.58, transactions: 500 }
    },
    ...overrides
  };
}

test("risk-adjusted score rewards aligned momentum, buying pressure and liquidity", () => {
  const strong = candidate();
  const weak = candidate({
    liquidity: SETTINGS.minLiquidity,
    volume24h: 100_000_000,
    transactions24h: 100,
    buyRatio24h: 0.38,
    volumeLiquidityRatio: 20,
    pairQuality: 20,
    priceChanges: { fiveMinutes: -12, oneHour: -18 },
    activity: {
      oneHour: { buyRatio: 0.35, transactions: 20 },
      sixHours: { buyRatio: 0.4, transactions: 50 }
    }
  });

  assert.ok(calculateScore(strong) > calculateScore(weak));
  assert.equal(getSelectionBreakdown(strong).downsidePenalty, 0);
  assert.ok(getSelectionBreakdown(weak).downsidePenalty > 0);
});

test("candidate ranking prioritizes risk-adjusted quality over raw volume", () => {
  const highVolumeWeak = candidate({
    address: "weak",
    volume24h: 900_000_000,
    liquidity: SETTINGS.minLiquidity,
    transactions24h: 100,
    buyRatio24h: 0.38,
    volumeLiquidityRatio: 20,
    pairQuality: 20,
    priceChanges: { fiveMinutes: -12, oneHour: -18 },
    activity: {
      oneHour: { buyRatio: 0.35, transactions: 20 },
      sixHours: { buyRatio: 0.4, transactions: 50 }
    }
  });
  const balanced = candidate({ address: "balanced" });

  const ranked = rankEligibleCandidates([highVolumeWeak, balanced], 2);
  assert.equal(ranked[0].address, "balanced");
  assert.equal(ranked[1].address, "weak");
});

test("ranking never promotes ineligible candidates or changes scanner gates", () => {
  const rejected = candidate({ address: "rejected", eligible: false, score: 100 });
  const approved = candidate({ address: "approved" });
  assert.deepEqual(rankEligibleCandidates([rejected, approved], 5).map(x => x.address), ["approved"]);
  assert.equal(SETTINGS.minVolume24h, 10_000_000);
  assert.equal(SETTINGS.minLiquidity, 10_000);
  assert.equal(SETTINGS.minTransactions24h, 50);
  assert.equal(SETTINGS.maxCandidatesToReturn, 50);
});
