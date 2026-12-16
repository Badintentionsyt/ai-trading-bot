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

test("score penalizes extreme turnover and confirmed selling pressure across windows", () => {
  const healthy = candidate({ address: "healthy" });
  const suspicious = candidate({
    address: "suspicious",
    volumeLiquidityRatio: 25,
    activity: {
      oneHour: { buyRatio: 0.4, transactions: 100 },
      sixHours: { buyRatio: 0.4, transactions: 500 }
    }
  });
  const healthyBreakdown = getSelectionBreakdown(healthy);
  const suspiciousBreakdown = getSelectionBreakdown(suspicious);
  assert.equal(healthyBreakdown.volumeQualityPenalty, 0);
  assert.equal(suspiciousBreakdown.volumeQualityPenalty, 8);
  assert.equal(suspiciousBreakdown.intradaySellPressurePenalty, 11);
  assert.ok(calculateScore(healthy) > calculateScore(suspicious));
});

test("score penalizes short-term momentum that conflicts with the hourly trend", () => {
  const reversal = candidate({
    priceChanges: { fiveMinutes: 7, oneHour: -6 }
  });
  assert.equal(getSelectionBreakdown(reversal).trendConflictPenalty, 6);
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

test("quality-first pair choice prefers deeper balanced liquidity over raw volume", () => {
  const { selectBestPair } = require("../scanner");
  const deepBalanced = {
    chainId: "solana", pairAddress: "deep", baseToken: { address: "mint" },
    priceUsd: "1", quoteToken: { address: SETTINGS.preferredQuoteTokens[0] },
    liquidity: { usd: 300_000 }, volume: { h24: 20_000_000 },
    txns: {
      h24: { buys: 1240, sells: 760 },
      h1: { buys: 90, sells: 45 },
      h6: { buys: 450, sells: 250 }
    }
  };
  const shallowHighVolume = {
    chainId: "solana", pairAddress: "shallow", baseToken: { address: "mint" },
    priceUsd: "1", quoteToken: { address: "unknown" },
    liquidity: { usd: 15_000 }, volume: { h24: 90_000_000 },
    txns: {
      h24: { buys: 150, sells: 150 },
      h1: { buys: 8, sells: 12 },
      h6: { buys: 40, sells: 60 }
    }
  };
  assert.equal(selectBestPair([shallowHighVolume, deepBalanced]), deepBalanced);
});

test("new selection model penalizes chase entries, downside and inconsistent buying", () => {
  const healthy = candidate();
  const risky = candidate({
    volumeLiquidityRatio: 30,
    buyRatio24h: 0.46,
    priceChanges: { fiveMinutes: 18, oneHour: -14, sixHours: -25 },
    activity: {
      oneHour: { buyRatio: 0.40, transactions: 100 },
      sixHours: { buyRatio: 0.42, transactions: 400 }
    }
  });
  const healthyBreakdown = getSelectionBreakdown(healthy);
  const riskyBreakdown = getSelectionBreakdown(risky);
  assert.ok(healthyBreakdown.total > riskyBreakdown.total);
  assert.ok(riskyBreakdown.downsidePenalty > 0);
  assert.ok(riskyBreakdown.chasePenalty > 0);
  assert.ok(riskyBreakdown.sellPressurePenalty > 0);
});

test("selection ranking recalculates quality but never admits an ineligible token", () => {
  const { rankEligibleCandidates } = require("../scanner");
  const valid = candidate({ address: "valid" });
  const rejected = candidate({ address: "rejected", eligible: false, score: 100 });
  const ranked = rankEligibleCandidates([rejected, valid], 5);
  assert.deepEqual(ranked.map(token => token.address), ["valid"]);
  assert.ok(ranked[0].selectionBreakdown.total >= 0);
});
