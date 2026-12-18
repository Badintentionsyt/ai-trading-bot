"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateFreshEntryThreats, rankPortfolioCandidates,
  classifyProfitRegime, buildSixEngineOperationalReport
} = require("../predator-six-engine");

test("fresh signature-backed liquidity removal blocks only matching mint", () => {
  const candidates = [{ address: "mint-a", eligible: true }, { address: "mint-b", eligible: true }];
  const events = [{ mint: "mint-a", type: "LIQUIDITY_REMOVAL", timestamp: 9_500,
    signature: "sig", verifiedBy: "PARSED_ONCHAIN_POOL_INSTRUCTION" }];
  const result = evaluateFreshEntryThreats(candidates, events, 10_000);
  assert.equal(result.blockedCount, 1);
  assert.equal(result.blocked[0].mint, "mint-a");
  assert.deepEqual(result.allowed.map(item => item.address), ["mint-b"]);
});

test("stale, unsigned, or unverified events never block entries", () => {
  const candidates = [{ address: "mint-a", eligible: true }];
  const events = [
    { mint: "mint-a", type: "LIQUIDITY_REMOVAL", timestamp: 1, signature: "old",
      verifiedBy: "PARSED_ONCHAIN_POOL_INSTRUCTION" },
    { mint: "mint-a", type: "MINT_AUTHORITY_ENABLED", timestamp: 999_500,
      verifiedBy: "PARSED_ONCHAIN_TRANSACTION" }
  ];
  const result = evaluateFreshEntryThreats(candidates, events, 1_000_000);
  assert.equal(result.blockedCount, 0);
  assert.equal(result.allowed.length, 1);
});

test("portfolio ranking penalizes highly correlated candidates without changing eligibility", () => {
  const candidates = [
    { address: "held-correlated", eligible: true, brainScore: 80, qualityScore: { score: 80 } },
    { address: "independent", eligible: true, brainScore: 78, qualityScore: { score: 78 } },
    { address: "ineligible", eligible: false, brainScore: 100, qualityScore: { score: 100 } }
  ];
  const ranked = rankPortfolioCandidates(candidates, [{ mint: "held-mint" }], [
    { assetA: "held-mint", assetB: "held-correlated", correlation: 0.95 }
  ]);
  assert.equal(ranked[0].address, "independent");
  assert.equal(ranked.find(item => item.address === "ineligible").eligible, false);
});

test("portfolio diversification penalizes positively correlated scan candidates, not inverse correlation", () => {
  const candidates = [
    { address: "a", eligible: true, brainScore: 90, qualityScore: { score: 90 } },
    { address: "b", eligible: true, brainScore: 88, qualityScore: { score: 88 } },
    { address: "c", eligible: true, brainScore: 86, qualityScore: { score: 86 } }
  ];
  const ranked = rankPortfolioCandidates(candidates, [], [
    { assetA: "a", assetB: "b", correlation: 0.95 },
    { assetA: "a", assetB: "c", correlation: -0.95 }
  ]);
  assert.equal(ranked[0].address, "a");
  assert.equal(ranked[1].address, "c");
  assert.equal(ranked[2].address, "b");
});

test("exceptional winners receive wider trailing room only with positive candle evidence", () => {
  const candles = [1, 1.1, 1.2, 1.3, 1.4].map(close => ({ close }));
  const result = classifyProfitRegime({ pnlPercent: 18, candles });
  assert.equal(result.mode, "EXCEPTIONAL_RUNNER");
  assert.equal(result.trailingDrawdownPercent, 7);
  assert.equal(classifyProfitRegime({ pnlPercent: 18, candles: [] }).trailingDrawdownPercent, 4);
});

test("six-engine report counts only verified closed trades", () => {
  const report = buildSixEngineOperationalReport({
    candidates: [{ predatorDecision: {} }], positions: [{}], events: [],
    closedTrades: [{ orderId: "confirmed", costUsd: 20, realizedPnlUsd: 5 }, { costUsd: 20, realizedPnlUsd: 10 }]
  });
  assert.equal(report.learning.verifiedClosedTrades, 1);
  assert.equal(report.learning.expectancyUsd, 5);
});
