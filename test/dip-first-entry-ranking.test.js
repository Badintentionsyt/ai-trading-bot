"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreCandidate } = require("../trade-selection");

function token(priceChanges) {
  return {
    liquidity: 90_000,
    volume24h: 1_000_000,
    transactions24h: 500,
    buyRatio24h: 0.61,
    volumeLiquidityRatio: 4,
    pairQuality: 80,
    liquidityMetricsValid: true,
    activity: {
      fiveMinutes: { valid: true, volume: 8_000, transactions: 24, buyRatio: 0.68 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.61 },
      sixHours: { valid: true, buyRatio: 0.58, transactions: 400 }
    },
    priceChanges
  };
}

test("verified dip recovery ranks ahead of an early runner", () => {
  const dip = scoreCandidate(token({
    fiveMinutes: 1, oneHour: -16, sixHours: -24
  }));
  const runner = scoreCandidate(token({
    fiveMinutes: 1.5, oneHour: 7, sixHours: 12
  }));
  assert.equal(dip.dipEntrySignal, "DIP_RECOVERY_WATCH");
  assert.equal(runner.dipEntrySignal, "EARLY_RUNNER_WATCH");
  assert.equal(dip.dipRecoveryScore, 8);
  assert.equal(runner.dipRecoveryScore, 6);
});

test("late vertical moves receive no dip-recovery ranking bonus", () => {
  const late = scoreCandidate(token({
    fiveMinutes: 14, oneHour: 50, sixHours: 120
  }));
  assert.equal(late.dipEntrySignal, "NO_SIGNAL");
  assert.equal(late.dipRecoveryScore, 0);
});
