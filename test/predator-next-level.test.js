"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { scoreTradeQuality, attributeClosedTrades,
  analyzeCoordinatedWalletActivity, ShadowTradingLab } = require("../predator-next-level");

test("quality score is explainable, bounded, and reports evidence coverage", () => {
  const result = scoreTradeQuality({
    liquidity: 250000, volume24h: 5000000, buyRatio24h: .65,
    activity: { oneHour: { buyRatio: .62 }, sixHours: { buyRatio: .58 } },
    priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 14 },
    marketAcceleration: { volumeGrowthPercent: 20, transactionGrowthPercent: 15, liquidityGrowthPercent: 5 },
    pairQuality: 85, learningPrediction: .4, learningConfidence: .7
  }, { marketRegime: { status: "CONSTRUCTIVE" } });
  assert.equal(result.status, "SCORED");
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.equal(result.coveragePercent, 100);
  assert.equal(scoreTradeQuality({}).status, "INSUFFICIENT_EVIDENCE");
  assert.match(result.policy, /ADVISORY_ONLY/);
});

test("profit attribution excludes unconfirmed or malformed ledger rows and groups evidence", () => {
  const trades = Array.from({ length: 20 }, (_, index) => ({
    orderId: "order-" + index, costUsd: 20, realizedPnlUsd: index < 12 ? 4 : -2,
    entryStrategy: "EARLY_MOMENTUM", volumeTier: "QUALIFIED",
    entryRegime: "CONSTRUCTIVE", exitReason: "TAKE_PROFIT"
  }));
  trades.push({ orderId: "", costUsd: 20, realizedPnlUsd: 100 });
  const result = attributeClosedTrades(trades);
  assert.equal(result.verifiedClosedTradeCount, 20);
  assert.equal(result.dimensions.entryStrategy[0].sampleCount, 20);
  assert.equal(result.dimensions.entryStrategy[0].validated, true);
  assert.equal(result.dimensions.entryStrategy[0].wins, 12);
});

test("coordinated wallet detection requires distinct owners, same mint, side and time window", () => {
  const events = ["a", "b", "c"].map((owner, index) => ({
    owner, mint: "mint-a", side: "BUY", timestamp: 1000 + index * 500,
    deltaUi: 10, signature: "sig-" + index
  }));
  assert.equal(analyzeCoordinatedWalletActivity(events).clusters.length, 1);
  assert.equal(analyzeCoordinatedWalletActivity(events.slice(0, 2)).clusters.length, 0);
  assert.equal(analyzeCoordinatedWalletActivity(events, { windowMs: 100 }).clusters.length, 0);
});

test("shadow lab records simulated marks only and enforces one mint per UTC day", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-shadow-"));
  const lab = new ShadowTradingLab(path.join(dir, "state.json"));
  await lab.init();
  const candidate = { address: "mint-a", symbol: "A", eligible: true, priceUsd: 1,
    qualityScore: { status: "SCORED", score: 80 } };
  let result = await lab.observe([candidate], { now: Date.parse("2026-12-17T00:00:00Z") });
  assert.equal(result.openPositions, 1);
  result = await lab.observe([{ ...candidate, priceUsd: 1.31 }],
    { now: Date.parse("2026-12-17T00:05:00Z") });
  assert.equal(result.openPositions, 0);
  assert.equal(result.closedObservations, 1);
  assert.equal(result.recentClosed[0].exitReason, "SHADOW_TAKE_PROFIT");
  result = await lab.observe([candidate], { now: Date.parse("2026-12-17T01:00:00Z") });
  assert.equal(result.openPositions, 0);
  assert.match(result.policy, /NO_ORDER_SUBMISSION/);
  await fs.rm(dir, { recursive: true, force: true });
});
