"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPredatorMonsterIntelligence } = require("../predator-monster-intelligence");

test("five-pillar intelligence composes evidence without changing trade gates", () => {
  const result = buildPredatorMonsterIntelligence({
    now: 1_800_000_000_000,
    candidates: [{ address: "mint-a", symbol: "A", qualityScore: { score: 82 },
      priceChanges: { fiveMinutes: 2, oneHour: 5 },
      activity: { oneHour: { buyRatio: .7, transactions: 40 } },
      marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 25 } }],
    positions: [{ mint: "mint-p", symbol: "P", costUsd: 20, valueUsd: 22 }],
    correlationPairs: [{ assetA: "mint-a", assetB: "mint-p", correlation: .82 }],
    onChainEvents: [], closedTrades: []
  });
  assert.equal(Object.keys(result.pillars).length, 5);
  assert.equal(result.pillars.earlyMomentum.candidates[0].signals.includes("ONE_HOUR_BUY_PRESSURE"), true);
  assert.equal(result.pillars.profitProtection.positions[0].unrealizedPnlUsd, 2);
  assert.equal(result.pillars.rugWatch.status, "UNKNOWN");
  assert.equal(result.pillars.outcomeLearning.confirmedClosedTradeCount, 0);
  assert.equal(result.pillars.portfolioIntelligence.exposure.highCorrelationPairs.length, 1);
  assert.match(result.globalPolicy, /ADVISORY_ONLY/);
});

test("missing evidence remains unknown and malformed inputs are rejected", () => {
  assert.throws(() => buildPredatorMonsterIntelligence({ candidates: {} }), /MONSTER_INTELLIGENCE_INPUT_INVALID/);
  const result = buildPredatorMonsterIntelligence({ candidates: [{ address: "mint-x" }] });
  assert.equal(result.pillars.earlyMomentum.candidates[0].status, "INSUFFICIENT_MOMENTUM_EVIDENCE");
  assert.equal(result.pillars.earlyMomentum.candidates[0].score, 0);
});
