"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  classifyEntryStrategy,
  buildStrategySuccessProfile,
  scoreCandidateStrategy,
  MIN_STRATEGY_SAMPLES,
  MAX_RANKING_ADJUSTMENT
} = require("../strategy-success-engine");
const { rankCandidatesForLiveSelection } = require("../predator-monster-intelligence");

function trades(strategy, count, winPnl, lossPnl) {
  return Array.from({ length: count }, (_, index) => ({
    orderId: strategy + "-" + index,
    entryStrategy: strategy,
    costUsd: 20,
    realizedPnlUsd: index % 2 === 0 ? winPnl : lossPnl
  }));
}

test("strategy labels are deterministic and preserve explicit valid attribution", () => {
  assert.equal(classifyEntryStrategy({ entryStrategy: "DIP_RECOVERY" }), "DIP_RECOVERY");
  assert.equal(classifyEntryStrategy({ dipRunnerIntelligence: { signal: "DIP_RECOVERY_WATCH" } }), "DIP_RECOVERY");
  assert.equal(classifyEntryStrategy({ earlyEntry: { eligible: true } }), "EARLY_ENTRY");
  assert.equal(classifyEntryStrategy({ priceChanges: { fiveMinutes: 2, oneHour: 4 } }), "CONTROLLED_MOMENTUM");
  assert.equal(classifyEntryStrategy({}), "STANDARD_SELECTION");
});

test("strategy feedback waits for enough confirmed, attributable and diverse closes", () => {
  const profile = buildStrategySuccessProfile([
    ...trades("EARLY_ENTRY", MIN_STRATEGY_SAMPLES - 1, 5, -2),
    { orderId: "unattributed", costUsd: 20, realizedPnlUsd: 5 },
    { orderId: "invalid", entryStrategy: "EARLY_ENTRY", costUsd: 20, realizedPnlUsd: null }
  ]);
  const row = profile.strategies.find(item => item.strategy === "EARLY_ENTRY");
  assert.equal(row.status, "COLLECTING_CONFIRMED_OUTCOMES");
  assert.equal(row.scoreAdjustment, 0);
  assert.equal(profile.excludedUnverifiedOrUnattributedSamples, 2);
});

test("strategy feedback requires both wins and losses to avoid one-sided samples", () => {
  const profile = buildStrategySuccessProfile(trades("EARLY_ENTRY", 20, 5, 0));
  const row = profile.strategies.find(item => item.strategy === "EARLY_ENTRY");
  assert.equal(row.status, "INSUFFICIENT_OUTCOME_DIVERSITY");
  assert.equal(row.scoreAdjustment, 0);
});

test("verified strategy outcomes create a shrunk bounded ranking adjustment", () => {
  const profile = buildStrategySuccessProfile(trades("EARLY_ENTRY", 40, 8, -3));
  const row = profile.strategies.find(item => item.strategy === "EARLY_ENTRY");
  assert.equal(row.status, "SUCCESS_PROFILE_ACTIVE");
  assert.ok(row.scoreAdjustment > 0);
  assert.ok(Math.abs(row.scoreAdjustment) <= MAX_RANKING_ADJUSTMENT);
  const scored = scoreCandidateStrategy({ earlyEntry: { eligible: true } }, profile);
  assert.equal(scored.strategy, "EARLY_ENTRY");
  assert.equal(scored.scoreAdjustment, row.scoreAdjustment);
});

test("losing strategy evidence applies a bounded penalty without changing eligibility", () => {
  const profile = buildStrategySuccessProfile(trades("STANDARD_SELECTION", 40, 2, -9));
  const ranked = rankCandidatesForLiveSelection([
    { address: "baseline", eligible: true, brainScore: 70 },
    { address: "weak-standard", eligible: true, brainScore: 71 }
  ], { strategySuccessProfile: profile });
  const weak = ranked.find(item => item.address === "weak-standard");
  assert.equal(weak.eligible, true);
  assert.ok(weak.predatorDecision.strategySuccess.scoreAdjustment < 0);
  assert.equal(weak.entryStrategy, "STANDARD_SELECTION");
});

test("missing history remains neutral and never changes eligibility", () => {
  const ranked = rankCandidatesForLiveSelection([
    { address: "early", eligible: true, brainScore: 70, earlyEntry: { eligible: true } },
    { address: "blocked", eligible: false, brainScore: 99, earlyEntry: { eligible: true } }
  ]);
  assert.equal(ranked.find(item => item.address === "early").predatorDecision.strategySuccess.scoreAdjustment, 0);
  assert.equal(ranked.find(item => item.address === "blocked").eligible, false);
  assert.equal(ranked.find(item => item.address === "early").entryStrategy, "EARLY_ENTRY");
});


test("extreme finite outcomes cannot create non-finite strategy diagnostics", () => {
  const profile = buildStrategySuccessProfile([
    ...Array.from({ length: 20 }, (_, index) => ({
      orderId: "extreme-" + index,
      entryStrategy: "EARLY_ENTRY",
      costUsd: 0.000001,
      realizedPnlUsd: index % 2 === 0 ? Number.MAX_VALUE : -Number.MAX_VALUE
    }))
  ]);
  const row = profile.strategies.find(item => item.strategy === "EARLY_ENTRY");
  assert.ok(Number.isFinite(row.averageReturnPercent));
  assert.ok(Number.isFinite(row.expectancyUsdPerTrade));
  assert.ok(Number.isFinite(row.scoreAdjustment));
  assert.ok(Math.abs(row.scoreAdjustment) <= MAX_RANKING_ADJUSTMENT);
});
