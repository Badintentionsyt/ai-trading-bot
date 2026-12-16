"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { PredatorBrain, extractLearningFeatures } = require("../learning-brain");

test("brain extracts bounded, finite market features", () => {
  const features = extractLearningFeatures({
    liquidity: 50000, volumeLiquidityRatio: 2, buyRatio24h: 0.6,
    transactions24h: 500, pairQuality: 75,
    priceChanges: { fiveMinutes: 2, oneHour: 5 },
    activity: { oneHour: { buyRatio: 0.58 } }
  });
  for (const value of Object.values(features)) {
    assert.ok(Number.isFinite(value));
    assert.ok(value >= -1 && value <= 1);
  }
});

test("brain only learns from each confirmed close once and persists bounded weights", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "learning.json");
  const brain = new PredatorBrain(file);
  await brain.init();
  const features = extractLearningFeatures({
    liquidity: 50000, volumeLiquidityRatio: 2, buyRatio24h: 0.7,
    transactions24h: 500, pairQuality: 75,
    priceChanges: { fiveMinutes: 2, oneHour: 5 },
    activity: { oneHour: { buyRatio: 0.65 } }
  });
  const trade = { orderId: "sell-1", costUsd: 20, realizedPnlUsd: 4, learningFeatures: features };
  assert.deepEqual(await brain.learnFromClosedTrades([trade, trade]), { learned: 1, examples: 1 });
  assert.equal((await brain.learnFromClosedTrades([trade])).learned, 0);
  const restarted = new PredatorBrain(file);
  await restarted.init();
  assert.equal(restarted.snapshot().examples, 1);
  assert.ok(Object.values(restarted.snapshot().weights).every(weight => Math.abs(weight) <= 1));
});

test("brain ranks candidates but does not alter eligibility or trade limits", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-rank-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const brain = new PredatorBrain(path.join(dir, "learning.json"));
  await brain.init();
  const candidates = [{ address: "a", eligible: true, score: 50 }, { address: "b", eligible: false, score: 99 }];
  const ranked = brain.rankCandidates(candidates);
  assert.equal(ranked.length, 2);
  assert.equal(ranked.find(item => item.address === "a").eligible, true);
  assert.equal(ranked.find(item => item.address === "b").eligible, false);
  assert.equal(brain.snapshot().trained, false);
});
