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
      sixHours: { transactions: 150, buyRatio: 0.55 }
    },
    ...overrides
  };
}

test("volume tiers classify premium, qualified and rejected markets", () => {
  assert.equal(getVolumeTier(10_000_000), "PREMIUM");
  assert.equal(getVolumeTier(2_000_000), "QUALIFIED");
  assert.equal(getVolumeTier(1_999_999), "EXPLORATORY");
  assert.equal(getVolumeTier(999_999), "REJECTED");
  assert.equal(SETTINGS.minVolume24h, 10_000_000);
  assert.equal(SETTINGS.minQualifiedVolume24h, 2_000_000);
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

  const weakDailyPressure = getRejectionReasons(candidate({ buyRatio24h: 0.54 }));
  assert.ok(weakDailyPressure.includes("QUALIFIED_TIER_WEAK_24H_BUY_PRESSURE"));

  const weakOneHour = getRejectionReasons(candidate({
    activity: {
      oneHour: { transactions: 40, buyRatio: 0.54 },
      sixHours: { transactions: 150, buyRatio: 0.55 }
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

test("below $1M remains rejected and premium tier keeps original eligibility gates", () => {
  const belowFloor = getRejectionReasons(candidate({ volume24h: 999_999 }));
  assert.ok(belowFloor.includes("LOW_24H_VOLUME"));

  const premium = candidate({
    volume24h: 10_000_000,
    liquidity: 10_000,
    transactions24h: 50,
    buyRatio24h: 0.5,
    activity: {
      oneHour: { transactions: 1, buyRatio: 0.1 },
      sixHours: { transactions: 1, buyRatio: 0.1 }
    }
  });
  assert.deepEqual(getRejectionReasons(premium), []);
});
