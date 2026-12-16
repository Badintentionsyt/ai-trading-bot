"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeMarketRegime, getRegimeRankingPenalty, MIN_SAMPLE_SIZE } = require("../market-regime");

function candidates(count, { oneHour = -7, sixHours = -12, buyRatio = 0.42 } = {}) {
  return Array.from({ length: count }, (_, index) => ({
    eligible: true,
    priceChanges: { oneHour: oneHour + (index % 3), sixHours: sixHours + (index % 4) },
    buyRatio24h: buyRatio
  }));
}

test("insufficient candidate sample never applies the regime entry gate", () => {
  const result = analyzeMarketRegime(candidates(MIN_SAMPLE_SIZE - 1));
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.entryAllowed, true);
  assert.equal(result.gateApplied, false);
  assert.equal(result.reason, "INSUFFICIENT_CROSS_SECTIONAL_SAMPLE");
});

test("poor observation coverage fails open to existing individual safety gates", () => {
  const input = candidates(20);
  input.splice(0, 5, ...Array.from({ length: 5 }, () => ({
    eligible: true, priceChanges: { oneHour: null, sixHours: -10 }, buyRatio24h: 0.4
  })));
  const result = analyzeMarketRegime(input, { minimumSampleSize: 10 });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reason, "INSUFFICIENT_MARKET_DATA_COVERAGE");
  assert.equal(result.sampleCoverage, 0.75);
  assert.equal(result.gateApplied, false);
});

test("strong aligned weakness across momentum, breadth and buy pressure blocks new entries", () => {
  const result = analyzeMarketRegime(candidates(24));
  assert.equal(result.status, "RISK_OFF");
  assert.equal(result.entryAllowed, false);
  assert.equal(result.gateApplied, true);
  assert.equal(result.reason, "BROAD_CANDIDATE_UNIVERSE_WEAKNESS");
  assert.ok(result.negativeOneHourBreadth >= 0.65);
  assert.ok(result.negativeSixHourBreadth >= 0.6);
});

test("constructive breadth is identified but does not relax individual eligibility gates", () => {
  const result = analyzeMarketRegime(candidates(24, {
    oneHour: 4, sixHours: 9, buyRatio: 0.58
  }));
  assert.equal(result.status, "CONSTRUCTIVE");
  assert.equal(result.entryAllowed, true);
  assert.equal(result.gateApplied, false);
});

test("mixed market conditions do not trigger a broad entry veto", () => {
  const result = analyzeMarketRegime(candidates(24, {
    oneHour: -1, sixHours: 2, buyRatio: 0.5
  }));
  assert.equal(result.status, "MIXED");
  assert.equal(result.entryAllowed, true);
  assert.equal(result.gateApplied, false);
});

test("mixed regime tightens candidate ranking without loosening eligibility", () => {
  assert.equal(getRegimeRankingPenalty({liquidity:50000,volumeLiquidityRatio:10,buyRatio24h:.5},{status:"MIXED"}),6);
  assert.equal(getRegimeRankingPenalty({liquidity:500000,volumeLiquidityRatio:2,buyRatio24h:.65},{status:"MIXED"}),0);
  assert.equal(getRegimeRankingPenalty({liquidity:50000,volumeLiquidityRatio:10,buyRatio24h:.5},{status:"CONSTRUCTIVE"}),0);
});

test("invalid analyzer inputs are rejected explicitly", () => {
  assert.throws(() => analyzeMarketRegime(null), /MARKET_REGIME_INPUT_INVALID/);
  assert.throws(() => analyzeMarketRegime([], { minimumSampleSize: 0 }), /MARKET_REGIME_INPUT_INVALID/);
});
