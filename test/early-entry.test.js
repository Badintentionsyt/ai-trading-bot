"use strict";

// The thresholds below are lane-specific; downstream safety gates remain unchanged.

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateEarlyEntry, EARLY_ENTRY_LIMITS } = require("../early-entry");

function launch(overrides = {}) {
  return {
    ageHours: 3,
    liquidity: 85_000,
    marketMetricsValid: true,
    liquidityMetricsValid: true,
    buyRatio24h: 0.61,
    activity: {
      fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.61 }
    },
    priceChanges: {
      fiveMinutes: 1.2, oneHour: 4.5, sixHours: 8.1,
      twelveHours: null, twentyFourHours: 12.4
    },
    ...overrides
  };
}

test("early-launch lane admits building momentum below the old volume floors", () => {
  const result = evaluateEarlyEntry(launch());
  assert.equal(result.eligible, true);
  assert.equal(result.status, "EARLY_MOMENTUM_QUALIFIED");
  assert.equal(result.dataQuality.status, "PARTIAL_MOMENTUM_DATA");
  assert.deepEqual(result.dataQuality.unknownWindows, ["twelveHours"]);
  assert.ok(result.score > 0);
  assert.equal(EARLY_ENTRY_LIMITS.maxPairAgeHours, 48);
  assert.equal(EARLY_ENTRY_LIMITS.minLiquidityUsd, 10_000);
  assert.equal(EARLY_ENTRY_LIMITS.minVolume5mUsd, 100);
  assert.equal(EARLY_ENTRY_LIMITS.minTransactions5m, 2);
  assert.equal(EARLY_ENTRY_LIMITS.minVolume1hUsd, 750);
  assert.equal(EARLY_ENTRY_LIMITS.minTransactions1h, 5);
  assert.equal(EARLY_ENTRY_LIMITS.minBuyRatio5m, 0.51);
  assert.equal(EARLY_ENTRY_LIMITS.minBuyRatio1h, 0.51);
  assert.equal(EARLY_ENTRY_LIMITS.minBuyRatio24h, 0.51);
  assert.equal(EARLY_ENTRY_LIMITS.preferredMarketCapMinUsd, 45_000);
  assert.equal(EARLY_ENTRY_LIMITS.preferredMarketCapMaxUsd, 250_000);
});

test("early-launch lane retains minimum liquidity and real activity guardrails", () => {
  for (const token of [
    launch({ liquidity: 9_999 }),
    launch({ activity: { fiveMinutes: { volume: 99, transactions: 18, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.51 } } }),
    launch({ activity: { fiveMinutes: { volume: 4_200, transactions: 1, buyRatio: 0.64 },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.51 } } })
  ]) assert.equal(evaluateEarlyEntry(token).eligible, false);
});

test("new-launch age and buying pressure remain bounded", () => {
  assert.ok(evaluateEarlyEntry(launch({ ageHours: 48.01 })).reasons.includes(
    "EARLY_ENTRY_PAIR_AGE_OVER_48H_OR_UNKNOWN"));
  assert.ok(evaluateEarlyEntry(launch({ buyRatio24h: 0.96 })).reasons.includes(
    "EARLY_ENTRY_24H_BUY_PRESSURE_UNSAFE"));
  assert.ok(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.96 },
    oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.51 }
  } })).reasons.includes("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE"));
});

test("missing momentum is reported as unknown and never converted to zero movement", () => {
  const result = evaluateEarlyEntry(launch({
    priceChanges: { fiveMinutes: null, oneHour: 4, sixHours: 8, twelveHours: null, twentyFourHours: null }
  }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("EARLY_ENTRY_MISSING_5M_MOMENTUM_DATA"));
  assert.deepEqual(result.dataQuality.unknownWindows, ["fiveMinutes", "twelveHours", "twentyFourHours"]);
  assert.equal(result.evidence.fiveMinuteChangePercent, null);
  assert.equal(result.evidence.twentyFourHourChangePercent, null);
});

test("all supplied momentum windows are checked for dump or chase conditions", () => {
  for (const [window, value, reason] of [
    ["fiveMinutes", 8.01, "EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE"],
    ["oneHour", 25.01, "EARLY_ENTRY_1H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["sixHours", -25.01, "EARLY_ENTRY_6H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["twelveHours", 80.01, "EARLY_ENTRY_12H_PRICE_MOVE_OUTSIDE_RANGE"],
    ["twentyFourHours", 120.01, "EARLY_ENTRY_24H_PRICE_MOVE_OUTSIDE_RANGE"]
  ]) {
    const token = launch({ priceChanges: { ...launch().priceChanges, [window]: value } });
    assert.ok(evaluateEarlyEntry(token).reasons.includes(reason), reason);
  }
});

test("invalid liquidity-metric integrity still fails closed", () => {
  const result = evaluateEarlyEntry(launch({ liquidityMetricsValid: false }));
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("EARLY_ENTRY_SHORT_WINDOW_METRICS_UNVERIFIED"));
});

test("scanner preserves twelve-hour data when a provider supplies it and leaves it unknown otherwise", () => {
  const { getPriceChanges } = require("../scanner");
  assert.equal(getPriceChanges({ priceChange: { m5: 1, h1: 2, h6: 3, h12: 4, h24: 5 } }).twelveHours, 4);
  assert.equal(getPriceChanges({ priceChange: { m5: 1, h1: 2, h6: 3, h24: 5 } }).twelveHours, null);
});

test("latest-scan historical near misses remain excluded by age and weak activity", () => {
  const historicalNearMisses = [
    { symbol: "BIRB", ageHours: 7738.47, liquidity: 1_573_534.15, volume5m: 896.29,
      transactions5m: 42, buyRatio5m: 0.5714, volume1h: 27_453.95, transactions1h: 835,
      buyRatio1h: 0.5329, buyRatio24h: 0.5049, m5: 0.31, h1: 0.95, h6: 3.05, h24: 4.88 },
    { symbol: "NOAF", ageHours: 114.68, liquidity: 332_863.44, volume5m: 569.98,
      transactions5m: 23, buyRatio5m: 0.6087, volume1h: 7_110.73, transactions1h: 290,
      buyRatio1h: 0.5966, buyRatio24h: 0.6002, m5: null, h1: 0.81, h6: 1.71, h24: 4.64 },
    { symbol: "DOF", ageHours: 36.05, liquidity: 157_390.06, volume5m: 418.49,
      transactions5m: 26, buyRatio5m: 0.6154, volume1h: 4_028.63, transactions1h: 295,
      buyRatio1h: 0.5966, buyRatio24h: 0.5997, m5: 0.25, h1: 0.5, h6: 4.78, h24: 22.13 }
  ];
  for (const sample of historicalNearMisses) {
    const result = evaluateEarlyEntry({
      ageHours: sample.ageHours,
      liquidity: sample.liquidity,
      marketMetricsValid: true,
      buyRatio24h: sample.buyRatio24h,
      activity: {
        fiveMinutes: { volume: sample.volume5m, transactions: sample.transactions5m, buyRatio: sample.buyRatio5m },
        oneHour: { volume: sample.volume1h, transactions: sample.transactions1h, buyRatio: sample.buyRatio1h }
      },
      priceChanges: {
        fiveMinutes: sample.m5, oneHour: sample.h1, sixHours: sample.h6,
        twelveHours: null, twentyFourHours: sample.h24
      }
    });
    if (sample.symbol === "DOF") {
      assert.equal(result.eligible, true, "DOF fits the newly widened early-launch envelope");
    } else {
      assert.equal(result.eligible, false, sample.symbol);
      assert.ok(result.reasons.some(reason => reason.includes("PAIR_AGE") ||
        reason.includes("VOLUME") || reason.includes("MOMENTUM_DATA")), sample.symbol);
    }
  }
});

test("early-entry acceleration rewards rising activity and rejects a sharp slowdown", () => {
  const rising = evaluateEarlyEntry(launch());
  assert.equal(rising.eligible, true);
  assert.equal(rising.evidence.accelerationRatio, 1.2);
  const slowing = evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 666, transactions: 18, buyRatio: 0.64 },
    oneHour: { volume: 80_000, transactions: 74, buyRatio: 0.51 }
  }}));
  assert.equal(slowing.evidence.accelerationRatio, 0.1);
  assert.equal(slowing.eligible, false);
  assert.ok(slowing.reasons.includes("EARLY_ENTRY_ACTIVITY_ACCELERATION_TOO_WEAK"));
});


test("moderately lower volume floors admit developing launches but keep activity and momentum gates", () => {
  assert.equal(evaluateEarlyEntry(launch({ ageHours: 36, liquidity: 15_000, activity: {
    fiveMinutes: { volume: 300, transactions: 4, buyRatio: 0.52 },
    oneHour: { volume: 2_500, transactions: 12, buyRatio: 0.52 }
  }, buyRatio24h: 0.52 })).eligible, true);
  assert.equal(evaluateEarlyEntry(launch({ liquidity: 9_999 })).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ buyRatio24h: 0.50 })).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ buyRatio24h: 0.96 })).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 99, transactions: 18, buyRatio: 0.64 },
    oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.51 }
  }})).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.64 },
    oneHour: { volume: 749, transactions: 74, buyRatio: 0.51 }
  }})).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ liquidity: 9_999 })).eligible, false);
  assert.equal(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 4_200, transactions: 1, buyRatio: 0.64 },
    oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.51 }
  }})).eligible, false);
});


test("lower early-launch floors admit smaller but active launches", () => {
  const result = evaluateEarlyEntry(launch({ ageHours: 36, liquidity: 15_000, activity: {
    fiveMinutes: { volume: 200, transactions: 3, buyRatio: 0.55 },
    oneHour: { volume: 1_500, transactions: 8, buyRatio: 0.55 }
  }, buyRatio24h: 0.55 }));
  assert.equal(result.eligible, true);
  assert.equal(evaluateEarlyEntry(launch({ activity: {
    fiveMinutes: { volume: 99, transactions: 2, buyRatio: 0.51 },
    oneHour: { volume: 1_500, transactions: 8, buyRatio: 0.55 }
  }})).eligible, false);
});


test("preferred micro-cap range adds ranking evidence but never acts as an eligibility gate", () => {
  const preferred = evaluateEarlyEntry(launch({ marketCap: 125_000 }));
  const outside = evaluateEarlyEntry(launch({ marketCap: 900_000 }));
  const missing = evaluateEarlyEntry(launch({ marketCap: null, fdv: null }));
  assert.equal(preferred.eligible, true);
  assert.equal(preferred.evidence.marketCapPreference, "PREFERRED_45K_250K");
  assert.equal(preferred.evidence.marketCapPreferenceScore, 3);
  assert.equal(outside.eligible, true);
  assert.equal(outside.evidence.marketCapPreference, "NO_PREFERENCE");
  assert.equal(missing.eligible, true);
  assert.equal(missing.evidence.marketCapUsd, null);
  assert.equal(missing.evidence.marketCapPreferenceScore, 0);
});

test("smaller but active new launches qualify at the revised early-lane floor", () => {
  const result = evaluateEarlyEntry(launch({
    ageHours: 60,
    liquidity: 10_000,
    marketCap: 75_000,
    buyRatio24h: 0.51,
    activity: {
      fiveMinutes: { volume: 100, transactions: 2, buyRatio: 0.51 },
      oneHour: { volume: 750, transactions: 5, buyRatio: 0.51 }
    },
    priceChanges: {
      fiveMinutes: 0.5, oneHour: 2, sixHours: 4,
      twelveHours: null, twentyFourHours: null
    }
  }));
  assert.equal(result.eligible, true);
  assert.equal(result.evidence.marketCapPreference, "PREFERRED_45K_250K");
});


test("fresh pairs may qualify without accumulated 6h and 24h history", () => {
  const result = evaluateEarlyEntry(launch({
    ageHours: 3,
    buyRatio24h: null,
    activity: {
      fiveMinutes: { volume: 4_200, transactions: 18, buyRatio: 0.64, valid: true },
      oneHour: { volume: 42_000, transactions: 74, buyRatio: 0.61, valid: true },
      sixHours: { valid: false },
      twentyFourHours: { valid: false }
    },
    priceChanges: {
      fiveMinutes: 1.2, oneHour: 4.5, sixHours: null,
      twelveHours: null, twentyFourHours: null
    }
  }));
  assert.equal(result.eligible, true);
  assert.equal(result.evidence.buyRatio24h, null);
  assert.ok(result.dataQuality.unknownWindows.includes("sixHours"));
  assert.ok(result.dataQuality.unknownWindows.includes("twentyFourHours"));
});
