"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPredatorMonsterIntelligence, rankCandidatesForLiveSelection } = require("../predator-monster-intelligence");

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

test("momentum intelligence changes actual candidate ordering but never eligibility", () => {
  const ranked = rankCandidatesForLiveSelection([
    { address: "late", eligible: true, brainScore: 70, priceChanges: { fiveMinutes: 12, oneHour: 20 } },
    { address: "early", eligible: true, brainScore: 68, priceChanges: { fiveMinutes: 2, oneHour: 5 },
      earlyEntry: { eligible: true, score: 80 } },
    { address: "blocked", eligible: false, brainScore: 99, priceChanges: { fiveMinutes: 2, oneHour: 5 } }
  ]);
  assert.equal(ranked[0].address, "early");
  assert.equal(ranked.find(row => row.address === "blocked").eligible, false);
  assert.ok(ranked.find(row => row.address === "late").predatorDecision.signals.includes("LATE_CHASE_PENALTY"));
});

test("opportunity intelligence participates in the actual live ranking path", () => {
  const ranked = rankCandidatesForLiveSelection([
    { address: "baseline", eligible: true, brainScore: 70,
      priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 8 } },
    { address: "accumulating", eligible: true, brainScore: 68,
      priceChanges: { fiveMinutes: 2, oneHour: 7, sixHours: 15 },
      marketAcceleration: { volumeGrowthPercent: 35, transactionGrowthPercent: 30, liquidityGrowthPercent: 10 },
      walletFlow: { independentBuyers: 8, uniqueBuyers: 10, topHolderShare: 0.2, netInflowUsd: 2000 },
      tradeEconomics: { netRewardRisk: 2, expectedNetProfitUsd: 1 },
      executionSamples: [{ confirmed: true, slippageBps: 50, delayMs: 900 }]
    }
  ]);
  const selected = ranked.find(row => row.address === "accumulating");
  assert.ok(selected.brainScore > 68);
  assert.equal(selected.predatorDecision.opportunityIntelligence.accumulation.status, "ACCUMULATION_CONFIRMED");
  assert.equal(selected.predatorDecision.opportunityIntelligence.walletFlow.status, "HEALTHY_FLOW_SIGNAL");
  assert.equal(selected.predatorDecision.executionQuality.status, "EXECUTION_QUALITY_MEASURED");
  assert.equal(selected.eligible, true);
});
