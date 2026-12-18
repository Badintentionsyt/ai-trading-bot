"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateDipRunnerIntelligence } = require("../dip-runner-intelligence");

function sample(overrides = {}) {
  return {
    marketMetricsValid: true,
    buyRatio24h: 0.65,
    liquidityMetricsValid: true,
    liquidity: 90_000,
    activity: {
      fiveMinutes: { valid: true, volume: 8_000, transactions: 24, buyRatio: 0.68 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.61 },
      sixHours: { valid: true }
    },
    priceChanges: { fiveMinutes: 1.5, oneHour: 7, sixHours: 12 },
    ...overrides
  };
}

test("grants buy permission for a stabilizing dip with renewed buying", () => {
  const result = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 1, oneHour: -16, sixHours: -24 }
  }));
  assert.equal(result.signal, "DIP_RECOVERY_WATCH");
  assert.equal(result.buyPermission, true);
  assert.equal(result.eligibleForExecution, true);
  assert.equal(result.advisoryOnly, true);
});

test("grants buy permission for early runner momentum without chasing vertical moves", () => {
  const result = evaluateDipRunnerIntelligence(sample());
  assert.equal(result.signal, "EARLY_RUNNER_WATCH");
  assert.equal(result.buyPermission, true);
  assert.ok(result.score > 0);
  assert.equal(evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 12, oneHour: 30, sixHours: 90 }
  })).signal, "NO_SIGNAL");
});

test("requires valid short-window data and adequate liquidity", () => {
  assert.equal(evaluateDipRunnerIntelligence(sample({ liquidityMetricsValid: false })).signal, "NO_SIGNAL");
  assert.equal(evaluateDipRunnerIntelligence(sample({ liquidity: 24_999 })).signal, "NO_SIGNAL");
  assert.equal(evaluateDipRunnerIntelligence(sample({
    activity: {
      fiveMinutes: { valid: false, volume: 8_000, transactions: 24, buyRatio: 0.68 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.61 },
      sixHours: { valid: true }
    }
  })).buyPermission, false);
});

test("can qualify despite incomplete 24h metrics when 5m, 1h, and 6h evidence is valid", () => {
  const result = evaluateDipRunnerIntelligence(sample({ marketMetricsValid: false }));
  assert.equal(result.buyPermission, true);
});

test("dip-runner entry requires buyer-positive flow in short windows", () => {
  assert.equal(evaluateDipRunnerIntelligence(sample({
    activity: {
      fiveMinutes: { valid: true, volume: 8_000, transactions: 24, buyRatio: 0.55 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.55 },
      sixHours: { valid: true }
    }
  })).buyPermission, true);
  assert.equal(evaluateDipRunnerIntelligence(sample({
    activity: {
      fiveMinutes: { valid: true, volume: 8_000, transactions: 24, buyRatio: 0.54 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.55 },
      sixHours: { valid: true }
    }
  })).buyPermission, false);
});
test("weak buyers and fading activity do not qualify", () => {
  const result = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 0, oneHour: -16, sixHours: -24 },
    activity: {
      fiveMinutes: { valid: true, volume: 2_000, transactions: 12, buyRatio: 0.48 },
      oneHour: { valid: true, volume: 60_000, transactions: 90, buyRatio: 0.51 },
      sixHours: { valid: true }
    }
  }));
  assert.equal(result.signal, "NO_SIGNAL");
  assert.equal(result.buyPermission, false);
});


test("recognizes a moderate 5%-8% pullback only after short-window recovery", () => {
  const recovered = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 0.5, oneHour: -5.5, sixHours: -12 }
  }));
  assert.equal(recovered.signal, "DIP_RECOVERY_WATCH");
  assert.equal(recovered.buyPermission, true);
  const tooShallow = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: 0.5, oneHour: -4.9, sixHours: -12 }
  }));
  assert.equal(tooShallow.signal, "NO_SIGNAL");
  const stillFalling = evaluateDipRunnerIntelligence(sample({
    priceChanges: { fiveMinutes: -1.5, oneHour: -5.5, sixHours: -12 }
  }));
  assert.equal(stillFalling.signal, "NO_SIGNAL");
});


test("admits an earlier developing runner with $25K liquidity and modestly lower activity", () => {
  const result = evaluateDipRunnerIntelligence(sample({
    liquidity: 25_000,
    buyRatio24h: 0.55,
    activity: {
      fiveMinutes: { valid: true, volume: 2_000, transactions: 8, buyRatio: 0.56 },
      oneHour: { valid: true, volume: 10_000, transactions: 20, buyRatio: 0.56 },
      sixHours: { valid: true }
    },
    priceChanges: { fiveMinutes: 1.5, oneHour: 7, sixHours: 12 }
  }));
  assert.equal(result.signal, "EARLY_RUNNER_WATCH");
  assert.equal(result.buyPermission, true);
});
