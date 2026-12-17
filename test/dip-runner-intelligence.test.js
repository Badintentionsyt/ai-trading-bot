"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateDipRunnerIntelligence } = require("../dip-runner-intelligence");

function sample(overrides = {}) {
  return {
    marketMetricsValid: true, liquidity: 90_000,
    activity: {
      fiveMinutes: { volume: 8_000, transactions: 24, buyRatio: 0.68 },
      oneHour: { volume: 60_000, transactions: 90, buyRatio: 0.61 }
    },
    priceChanges: { fiveMinutes: 1.5, oneHour: 7, sixHours: 12 },
    ...overrides
  };
}

test("flags a dip recovery only after short-window stabilization and renewed buying", () => {
  const result = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 1, oneHour: -16, sixHours: -24 }
  }));
  assert.equal(result.signal, "DIP_RECOVERY_WATCH");
  assert.equal(result.eligibleForExecution, false);
  assert.equal(result.advisoryOnly, true);
});

test("flags early runner momentum without chasing vertical moves", () => {
  const result = evaluateDipRunnerIntelligence(sample());
  assert.equal(result.signal, "EARLY_RUNNER_WATCH");
  assert.ok(result.score > 0);
  assert.equal(evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 12, oneHour: 30, sixHours: 90 }
  })).signal, "NO_SIGNAL");
});

test("missing market data and thin liquidity never produce a signal", () => {
  assert.equal(evaluateDipRunnerIntelligence(sample({ marketMetricsValid: false })).signal, "NO_SIGNAL");
  assert.equal(evaluateDipRunnerIntelligence(sample({ liquidity: 49_999 })).signal, "NO_SIGNAL");
  assert.equal(evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: null, oneHour: 7, sixHours: 12 }
  })).signal, "NO_SIGNAL");
});

test("weak buyers and fading activity do not qualify as a dip recovery", () => {
  const result = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 0, oneHour: -16, sixHours: -24 },
    activity: {
      fiveMinutes: { volume: 2_000, transactions: 12, buyRatio: 0.48 },
      oneHour: { volume: 60_000, transactions: 90, buyRatio: 0.51 }
    }
  }));
  assert.equal(result.signal, "NO_SIGNAL");
});
