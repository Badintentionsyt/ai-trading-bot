"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { getRejectionReasons, getVolumeTier, SETTINGS } = require("../scanner");

function candidate(overrides = {}) {
  return {
    address: "MintAddress",
    pairAddress: "PairAddress",
    pairAgeStatus: "ESTABLISHED",
    price: 0.00001,
    liquidity: 80_000,
    volume24h: 4_000_000,
    transactions24h: 500,
    buyRatio24h: 0.65,
    priceChanges: { fiveMinutes: 2, oneHour: 3, sixHours: 4, twentyFourHours: 5 },
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.62 },
      sixHours: { transactions: 150, buyRatio: 0.60 }
    },
    ...overrides
  };
}

test("volume tiers classify premium, qualified, exploratory, active and rejected markets", () => {
  assert.equal(getVolumeTier(10_000_000), "PREMIUM");
  assert.equal(getVolumeTier(2_000_000), "QUALIFIED");
  assert.equal(getVolumeTier(1_999_999), "EXPLORATORY");
  assert.equal(getVolumeTier(999_999), "ACTIVE");
  assert.equal(getVolumeTier(150_000), "ACTIVE");
  assert.equal(getVolumeTier(149_999), "REJECTED");
  assert.equal(SETTINGS.minVolume24h, 10_000_000);
  assert.equal(SETTINGS.minQualifiedVolume24h, 2_000_000);
  assert.equal(SETTINGS.minActiveVolume24h, 150_000);
  assert.equal(SETTINGS.minQualifiedBuyRatio24h, 0.60);
  assert.equal(SETTINGS.minQualifiedOneHourBuyRatio, 0.60);
  assert.equal(SETTINGS.minExploratoryBuyRatio24h, 0.60);
  assert.equal(SETTINGS.minExploratoryOneHourBuyRatio, 0.60);
});

test("qualified $2M-$10M candidate passes only with stronger depth and activity", () => {
  const qualified = candidate();
  assert.deepEqual(getRejectionReasons(qualified), []);
});

test("qualified candidate is rejected when liquidity, volume or activity is insufficient", () => {
  const lowLiquidity = getRejectionReasons(candidate({ liquidity: 49_999 }));
  assert.ok(lowLiquidity.includes("QUALIFIED_TIER_LIQUIDITY_BELOW_50000"));

  const lowTransactions = getRejectionReasons(candidate({ transactions24h: 249 }));
  assert.ok(lowTransactions.includes("QUALIFIED_TIER_TRANSACTIONS_BELOW_250"));

  const weakDailyPressure = getRejectionReasons(candidate({ buyRatio24h: 0.59 }));
  assert.ok(weakDailyPressure.includes("QUALIFIED_TIER_WEAK_24H_BUY_PRESSURE"));

  const weakOneHour = getRejectionReasons(candidate({
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.59 },
      sixHours: { transactions: 150, buyRatio: 0.60 }
    }
  }));
  assert.ok(weakOneHour.includes("QUALIFIED_TIER_WEAK_1H_BUY_PRESSURE"));

  const weakSixHour = getRejectionReasons(candidate({
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.62 },
      sixHours: { transactions: 99, buyRatio: 0.55 }
    }
  }));
  assert.ok(weakSixHour.includes("QUALIFIED_TIER_LOW_6H_ACTIVITY"));
});


test("qualified tier requires at least 60 percent daily, hourly and six-hour buy pressure", () => {
  assert.deepEqual(getRejectionReasons(candidate({ buyRatio24h: 0.60 })), []);
  assert.deepEqual(getRejectionReasons(candidate({
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.60 },
      sixHours: { transactions: 150, buyRatio: 0.60 }
    }
  })), []);
});

test("exploratory tier requires 60 percent daily, hourly and six-hour buy pressure", () => {
  const base = candidate({ volume24h: 1_500_000 });
  assert.deepEqual(getRejectionReasons(base), []);
  assert.ok(getRejectionReasons(candidate({ volume24h: 1_500_000, buyRatio24h: 0.49 }))
    .includes("EXPLORATORY_TIER_WEAK_24H_BUY_PRESSURE"));
  assert.ok(getRejectionReasons(candidate({
    volume24h: 1_500_000,
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.59 },
      sixHours: { transactions: 150, buyRatio: 0.55 }
    }
  })).includes("EXPLORATORY_TIER_WEAK_1H_BUY_PRESSURE"));
  assert.ok(getRejectionReasons(candidate({
    volume24h: 1_500_000,
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.62 },
      sixHours: { transactions: 150, buyRatio: 0.59 }
    }
  })).includes("EXPLORATORY_TIER_WEAK_6H_BUY_PRESSURE"));
});


test("active tier buy-pressure thresholds are all 60 percent", () => {
  const { SETTINGS } = require("../scanner");
  assert.equal(SETTINGS.minActiveBuyRatio24h, 0.60);
  assert.equal(SETTINGS.minActiveOneHourBuyRatio, 0.60);
  assert.equal(SETTINGS.minActiveSixHourBuyRatio, 0.60);
});

test("below $150K remains rejected and premium tier keeps original eligibility gates", () => {
  const belowFloor = getRejectionReasons(candidate({ volume24h: 149_999 }));
  assert.ok(belowFloor.includes("LOW_24H_VOLUME"));

  const weakPremium = candidate({
    volume24h: 10_000_000,
    liquidity: 10_000,
    transactions24h: 50,
    buyRatio24h: 0.59,
    activity: {
      oneHour: { transactions: 1, buyRatio: 0.59 },
      sixHours: { transactions: 1, buyRatio: 0.59 }
    }
  });
  assert.ok(getRejectionReasons(weakPremium).includes("MINIMUM_24H_BUY_PRESSURE_NOT_MET"));
  assert.ok(getRejectionReasons(weakPremium).includes("MINIMUM_1H_BUY_PRESSURE_NOT_MET"));
  assert.ok(getRejectionReasons(weakPremium).includes("MINIMUM_6H_BUY_PRESSURE_NOT_MET"));

  const strongPremium = candidate({
    volume24h: 10_000_000,
    liquidity: 10_000,
    transactions24h: 50,
    buyRatio24h: 0.60,
    activity: {
      oneHour: { transactions: 1, buyRatio: 0.60 },
      sixHours: { transactions: 1, buyRatio: 0.60 }
    }
  });
  assert.deepEqual(getRejectionReasons(strongPremium), []);
});


test("scanner rejects negative or malformed provider market metrics instead of treating them as valid activity", () => {
  const { buildToken } = require("../scanner");
  const pair = {
    baseToken: { name: "Metric Token", symbol: "METRIC", address: "MintAddress" },
    pairAddress: "PairAddress",
    priceUsd: "0.00001",
    liquidity: { usd: 80000 },
    volume: { m5: 1000, h1: 10000, h6: 50000, h24: 4000000 },
    txns: {
      m5: { buys: 10, sells: 5 },
      h1: { buys: 20, sells: 20 },
      h6: { buys: 80, sells: 70 },
      h24: { buys: 325, sells: 175 }
    },
    priceChange: { m5: 2, h1: 3, h6: 4, h24: 5 },
    pairCreatedAt: Date.now() - 72 * 60 * 60 * 1000
  };
  const valid = buildToken(pair, ["TEST_SOURCE"]);
  assert.equal(valid.marketMetricsValid, true);
  assert.equal(valid.rejectionReasons.includes("INVALID_MARKET_ACTIVITY_DATA"), false);

  const negative = buildToken({
    ...pair,
    txns: { ...pair.txns, h1: { buys: -1, sells: 21 } }
  }, ["TEST_SOURCE"]);
  assert.equal(negative.marketMetricsValid, false);
  assert.ok(negative.rejectionReasons.includes("INVALID_MARKET_ACTIVITY_DATA"));
  assert.equal(negative.eligible, false);

  const malformed = buildToken({
    ...pair,
    volume: { ...pair.volume, h6: "not-a-number" }
  }, ["TEST_SOURCE"]);
  assert.equal(malformed.marketMetricsValid, false);
  assert.ok(malformed.rejectionReasons.includes("INVALID_MARKET_ACTIVITY_DATA"));
  assert.equal(malformed.eligible, false);
});

test("missing optional activity windows are not mislabeled as malformed provider values", () => {
  const { buildToken } = require("../scanner");
  const pair = {
    baseToken: { name: "Partial Token", symbol: "PART", address: "MintAddress" },
    pairAddress: "PairAddress",
    priceUsd: "0.00001",
    liquidity: { usd: 80000 },
    volume: { h24: 4000000 },
    txns: { h24: { buys: 325, sells: 175 } },
    priceChange: { m5: 2, h1: 3, h6: 4, h24: 5 },
    pairCreatedAt: Date.now() - 72 * 60 * 60 * 1000
  };
  const token = buildToken(pair, ["TEST_SOURCE"]);
  assert.equal(token.marketMetricsValid, true);
  assert.equal(token.rejectionReasons.includes("INVALID_MARKET_ACTIVITY_DATA"), false);
});
