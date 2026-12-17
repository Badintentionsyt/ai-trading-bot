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

test("activity anomalies and liquidity deterioration reduce ranking scores", () => {
  const clean=candidate();
  const noisy=candidate({activityQuality:{penalty:8},marketAcceleration:{liquidityGrowthPercent:-20}});
  assert.ok(calculateScore(clean)>calculateScore(noisy));
  assert.equal(getSelectionBreakdown(noisy).activityQualityPenalty,8);
  assert.equal(getSelectionBreakdown(noisy).liquidityDurabilityPenalty,5);
});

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

test("multi-signal momentum confirmation rewards aligned volume, transactions and liquidity acceleration", () => {
  const aligned = candidate({
    marketAcceleration: { volumeGrowthPercent: 40, transactionGrowthPercent: 35, liquidityGrowthPercent: 12 }
  });
  const unconfirmed = candidate({
    priceChanges: { fiveMinutes: -2, oneHour: -3 },
    marketAcceleration: { volumeGrowthPercent: -10, transactionGrowthPercent: -8, liquidityGrowthPercent: -5 }
  });
  assert.ok(getSelectionBreakdown(aligned).momentumConfirmation >
    getSelectionBreakdown(unconfirmed).momentumConfirmation);
  assert.equal(getSelectionBreakdown(aligned).momentumSignals, 5);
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
  assert.equal(SETTINGS.maxCandidatesToReturn, 100);
});

test("quality-first pair choice prefers deeper balanced liquidity over raw volume", () => {
  const { selectBestPair } = require("../scanner");
  const deepBalanced = {
    chainId: "solana", pairAddress: "11111111111111111111111111111111", baseToken: { address: "So11111111111111111111111111111111111111112" },
    priceUsd: "1", quoteToken: { address: SETTINGS.preferredQuoteTokens[0] },
    liquidity: { usd: 300_000 }, volume: { h24: 20_000_000 },
    txns: {
      h24: { buys: 1240, sells: 760 },
      h1: { buys: 90, sells: 45 },
      h6: { buys: 450, sells: 250 }
    }
  };
  const shallowHighVolume = {
    chainId: "solana", pairAddress: "SysvarRent111111111111111111111111111111111", baseToken: { address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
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


test("candidate scores stay finite and bounded across extreme market values", () => {
  const extremes = [
    candidate({
      liquidity: Number.MAX_VALUE,
      volume24h: Number.MAX_VALUE,
      transactions24h: Number.MAX_VALUE,
      buyRatio24h: 1,
      volumeLiquidityRatio: Number.MAX_VALUE,
      pairQuality: Number.MAX_VALUE,
      priceChanges: { fiveMinutes: Number.MAX_VALUE, oneHour: Number.MAX_VALUE, sixHours: Number.MAX_VALUE },
      activity: {
        oneHour: { buyRatio: 1, transactions: Number.MAX_VALUE },
        sixHours: { buyRatio: 1, transactions: Number.MAX_VALUE }
      }
    }),
    candidate({
      liquidity: 0, volume24h: 0, transactions24h: 0,
      buyRatio24h: 0, volumeLiquidityRatio: 0, pairQuality: 0,
      priceChanges: { fiveMinutes: -Number.MAX_VALUE, oneHour: -Number.MAX_VALUE, sixHours: -Number.MAX_VALUE },
      activity: {
        oneHour: { buyRatio: 0, transactions: 0 },
        sixHours: { buyRatio: 0, transactions: 0 }
      }
    })
  ];
  for (const token of extremes) {
    const score = calculateScore(token);
    assert.ok(Number.isFinite(score));
    assert.ok(score >= 0 && score <= 100);
  }
});

test("fresh, verified pools win exact-score ties without changing eligibility", () => {
  const established = candidate({
    address: "established", ageHours: 72, pairAgeStatus: "ESTABLISHED", jupiterVerified: false
  });
  const freshVerified = candidate({
    address: "fresh-verified", ageHours: 2, pairAgeStatus: "NEW_LAUNCH", jupiterVerified: true
  });
  const freshUnverified = candidate({
    address: "fresh-unverified", ageHours: 4, pairAgeStatus: "NEW_LAUNCH", jupiterVerified: false
  });
  const ranked = rankEligibleCandidates([established, freshUnverified, freshVerified], 3);
  assert.deepEqual(ranked.map(token => token.address), [
    "fresh-verified", "fresh-unverified", "established"
  ]);
  assert.equal(ranked.every(token => token.eligible === true), true);
});

test("candidate ranking is deterministic on exact score and liquidity ties", () => {
  const a = candidate({ address: "mint-b" });
  const b = candidate({ address: "mint-a" });
  const first = rankEligibleCandidates([a, b], 2).map(token => token.address);
  const second = rankEligibleCandidates([b, a], 2).map(token => token.address);
  assert.deepEqual(first, ["mint-a", "mint-b"]);
  assert.deepEqual(second, ["mint-a", "mint-b"]);
});

test("candidate ranking rejects malformed collection and limit inputs", () => {
  assert.throws(() => rankEligibleCandidates(null), /CANDIDATE_RANKING_INPUT_INVALID/);
  assert.throws(() => rankEligibleCandidates([candidate()], 0), /CANDIDATE_RANKING_INPUT_INVALID/);
});


test("Jupiter organic score breaks otherwise equal candidate scores without changing eligibility", () => {
  const organic = candidate({
    address: "mint-organic",
    jupiterOrganicScore: 92
  });
  const unknown = candidate({
    address: "mint-unknown",
    jupiterOrganicScore: null
  });
  const ranked = rankEligibleCandidates([unknown, organic], 2);
  assert.deepEqual(ranked.map(token => token.address), ["mint-organic", "mint-unknown"]);
  assert.equal(ranked.every(token => token.eligible === true), true);
  assert.equal(ranked[0].score, ranked[1].score);
});


test("selection score covers turnover bands, inferred turnover, and opposing trend conflicts", () => {
  const { scoreCandidate } = require("../trade-selection");
  const cases = [
    { liquidity: 100_000, volume24h: 30_000, volumeLiquidityRatio: 0, expected: 5 },
    { liquidity: 100_000, volume24h: 1_000_000, volumeLiquidityRatio: 10, expected: 5 },
    { liquidity: 100_000, volume24h: 1_500_000, volumeLiquidityRatio: 15, expected: 2 },
    { liquidity: 100_000, volume24h: 2_500_000, volumeLiquidityRatio: 25, expected: 0 }
  ];
  for (const item of cases) {
    const breakdown = scoreCandidate(candidate({
      liquidity: item.liquidity,
      volume24h: item.volume24h,
      volumeLiquidityRatio: item.volumeLiquidityRatio
    }));
    assert.equal(breakdown.turnoverQuality, item.expected);
  }
  const inferred = scoreCandidate(candidate({
    liquidity: 100_000, volume24h: 100_000, volumeLiquidityRatio: 0
  }));
  assert.equal(inferred.turnoverQuality, 8);
  const oppositeConflict = scoreCandidate(candidate({
    priceChanges: { fiveMinutes: -7, oneHour: 20, sixHours: 1 }
  }));
  assert.equal(oppositeConflict.trendConflictPenalty, 3);
});

test("pair-selection scoring handles absent activity, weak pressure, quote preference and turnover bands", () => {
  const { scorePairForSelection } = require("../trade-selection");
  const preferred = SETTINGS.preferredQuoteTokens[0];
  const base = {
    liquidity: { usd: 100_000 },
    volume: { h24: 1_000_000 },
    quoteToken: { address: preferred },
    txns: {
      h24: { buys: 10, sells: 30 },
      h1: { buys: 0, sells: 0 },
      h6: { buys: 0, sells: 0 }
    }
  };
  const preferredScore = scorePairForSelection(base, [preferred]);
  const unpreferredScore = scorePairForSelection({
    ...base, quoteToken: { address: "unpreferred" }
  }, [preferred]);
  assert.equal(preferredScore - unpreferredScore, 4);

  const noActivity = scorePairForSelection({
    liquidity: { usd: 0 }, volume: { h24: 0 }, txns: {}
  });
  assert.equal(Number.isFinite(noActivity), true);

  const extremeTurnover = scorePairForSelection({
    ...base,
    liquidity: { usd: 10_000 },
    volume: { h24: 300_000 },
    txns: { h24: { buys: 10, sells: 30 } }
  });
  const moderateTurnover = scorePairForSelection({
    ...base,
    liquidity: { usd: 10_000 },
    volume: { h24: 200_000 },
    txns: { h24: { buys: 10, sells: 30 } }
  });
  assert.ok(extremeTurnover < moderateTurnover);
});


test("selection adds a bounded bonus for accelerating early-breakout evidence", () => {
  const accelerating = candidate({
    priceChanges: { fiveMinutes: 3, oneHour: 12 },
    marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 28 },
    activity: {
      oneHour: { buyRatio: 0.63, transactions: 90 },
      sixHours: { buyRatio: 0.58, transactions: 500 }
    }
  });
  const baseline = candidate();
  const acceleratedBreakdown = require("../trade-selection").scoreCandidate(accelerating);
  const baselineBreakdown = require("../trade-selection").scoreCandidate(baseline);
  assert.equal(acceleratedBreakdown.momentumAccelerationBonus, 8);
  assert.equal(acceleratedBreakdown.momentumAccelerationStatus, "EARLY_BREAKOUT_BUILDING");
  assert.ok(acceleratedBreakdown.total > baselineBreakdown.total);
});
