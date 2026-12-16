"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  PredatorBrain,
  extractLearningFeatures,
  MIN_TRAINING_EXAMPLES,
  FULL_CONFIDENCE_EXAMPLES
} = require("../learning-brain");

function sampleFeatures() {
  return extractLearningFeatures({
    liquidity: 50000, volumeLiquidityRatio: 2, buyRatio24h: 0.7,
    transactions24h: 500, pairQuality: 75,
    priceChanges: { fiveMinutes: 2, oneHour: 5 },
    activity: { oneHour: { buyRatio: 0.65 } }
  });
}

async function tempBrain(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-v2-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const brain = new PredatorBrain(path.join(dir, "learning.json"));
  await brain.init();
  return { brain, file: brain.filePath };
}

test("brain extracts finite, bounded market features", () => {
  const features = sampleFeatures();
  for (const value of Object.values(features)) {
    assert.ok(Number.isFinite(value));
    assert.ok(value >= -1 && value <= 1);
  }
});

test("v1 state migrates without fabricating historical outcomes", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-migrate-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "learning.json");
  await fs.writeFile(file, JSON.stringify({
    version: 1,
    examples: 4,
    weights: {
      liquidity: 0.1, volumeLiquidityRatio: 0, buyRatio24h: 0,
      fiveMinuteMomentum: 0, oneHourMomentum: 0, oneHourBuyRatio: 0,
      transactions24h: 0, pairQuality: 0
    },
    processedOrderIds: ["old-close-1", "old-close-2"]
  }));
  const brain = new PredatorBrain(file);
  const snapshot = await brain.init();
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.examples, 0);
  assert.equal(snapshot.legacyExamples, 4);
  assert.equal(snapshot.outcomeSamples, 0);
  assert.equal(snapshot.confidence, 0);
  assert.equal(snapshot.weights.liquidity, 0.1);
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.version, 3);
});

test("brain learns only from confirmed, valid, unique closed trades and persists", async t => {
  const { brain, file } = await tempBrain(t);
  const features = sampleFeatures();
  const trade = { orderId: "sell-1", costUsd: 20, realizedPnlUsd: 4, learningFeatures: features };
  assert.deepEqual(await brain.learnFromClosedTrades([trade, trade]), { learned: 1, examples: 1 });
  assert.equal((await brain.learnFromClosedTrades([trade])).learned, 0);
  const restarted = new PredatorBrain(file);
  await restarted.init();
  assert.equal(restarted.snapshot().examples, 1);
  assert.equal(restarted.snapshot().outcomeStats.wins, 1);
  assert.ok(Object.values(restarted.snapshot().weights).every(weight => Math.abs(weight) <= 1));
});

test("ranking confidence ramps from twenty to sixty new closes and never changes eligibility", async t => {
  const { brain } = await tempBrain(t);
  const features = sampleFeatures();
  const candidates = [{ address: "eligible", eligible: true, score: 50 }, { address: "blocked", eligible: false, score: 99 }];
  let ranked = brain.rankCandidates(candidates);
  assert.equal(ranked.find(item => item.address === "eligible").brainBonus, 0);
  assert.equal(ranked.find(item => item.address === "blocked").eligible, false);

  const trades = Array.from({ length: MIN_TRAINING_EXAMPLES }, (_, index) => ({
    orderId: "close-" + index,
    costUsd: 20,
    realizedPnlUsd: index % 2 ? -2 : 2,
    learningPrediction: index % 2 ? -0.5 : 0.5,
    learningConfidence: 0.2,
    learningFeatures: features
  }));
  await brain.learnFromClosedTrades(trades);
  assert.equal(brain.snapshot().trained, true);
  assert.ok(brain.snapshot().confidence > 0);
  assert.ok(brain.snapshot().confidence < 1);

  const more = Array.from({ length: FULL_CONFIDENCE_EXAMPLES - MIN_TRAINING_EXAMPLES }, (_, index) => ({
    orderId: "more-close-" + index,
    costUsd: 20,
    realizedPnlUsd: index % 2 ? -2 : 2,
    learningPrediction: index % 2 ? -0.5 : 0.5,
    learningConfidence: 0.2,
    learningFeatures: features
  }));
  await brain.learnFromClosedTrades(more);
  assert.equal(brain.snapshot().confidence, 1);
  ranked = brain.rankCandidates(candidates);
  assert.equal(ranked.find(item => item.address === "blocked").eligible, false);
  assert.ok(Math.abs(ranked[0].brainBonus) <= 10);
});

test("learning-state saves isolate concurrent temporary files and preserve a complete private model", async t => {
  const { brain, file } = await tempBrain(t);
  await Promise.all(Array.from({ length: 12 }, () => brain.save()));
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.version, brain.state.version);
  assert.deepEqual(saved, brain.state);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["learning.json"]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("failed learning persistence rolls back all in-memory model mutations", async t => {
  const { brain, file } = await tempBrain(t);
  const before = structuredClone(brain.state);
  const originalSave = brain.save.bind(brain);
  brain.save = async () => { throw new Error("learning disk unavailable"); };
  const trade = {
    orderId: "rollback-learning-1",
    costUsd: 20,
    realizedPnlUsd: 5,
    learningFeatures: sampleFeatures(),
    learningPrediction: 0.25,
    learningConfidence: 0.1
  };
  await assert.rejects(brain.learnFromClosedTrades([trade]), /learning disk unavailable/);
  assert.deepEqual(brain.state, before);
  brain.save = originalSave;
  assert.deepEqual(await brain.learnFromClosedTrades([trade]), { learned: 1, examples: 1 });
  const restarted = new PredatorBrain(file);
  await restarted.init();
  assert.equal(restarted.snapshot().examples, 1);
  assert.equal(restarted.snapshot().outcomeStats.wins, 1);
});

test("outlier outcomes cannot create unbounded weights or scores", async t => {
  const { brain } = await tempBrain(t);
  const features = sampleFeatures();
  const trades = Array.from({ length: 100 }, (_, index) => ({
    orderId: "outlier-" + index,
    costUsd: 20,
    realizedPnlUsd: index % 2 ? -200 : 200,
    learningPrediction: index % 2 ? -0.5 : 0.5,
    learningConfidence: 0.2,
    learningFeatures: features
  }));
  await brain.learnFromClosedTrades(trades);
  assert.ok(Object.values(brain.snapshot().weights).every(weight =>
    Number.isFinite(weight) && Math.abs(weight) <= 1
  ));
  assert.ok(Math.abs(brain.predict(features)) <= 1);
});

test("invalid persisted model state fails closed", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-invalid-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "learning.json");
  await fs.writeFile(file, JSON.stringify({ version: 2, examples: -1 }));
  const brain = new PredatorBrain(file);
  await assert.rejects(() => brain.init(), /PREDATOR_BRAIN_STATE_INVALID/);
});


test("extreme finite PnL inputs cannot overflow learning labels or cumulative statistics", async t => {
  const { brain } = await tempBrain(t);
  const result = await brain.learnFromClosedTrades([{
    orderId: "extreme-finite-outcome",
    costUsd: 0.01,
    realizedPnlUsd: Number.MAX_VALUE,
    learningFeatures: sampleFeatures(),
    learningPrediction: 0.5,
    learningConfidence: 0.2
  }]);
  assert.equal(result.learned, 1);
  const snapshot = brain.snapshot();
  assert.ok(Number.isFinite(snapshot.outcomeStats.cumulativeReturnPct));
  assert.equal(snapshot.recentOutcomeSamples, 1);
  assert.equal(snapshot.outcomeStats.cumulativeReturnPct, 1000);
});


test("model validator rejects invalid weights, outcome statistics, timestamps and recent samples", async t => {
  const { brain } = await tempBrain(t);
  const valid = structuredClone(brain.state);
  const cases = [
    [state => { state.weights.liquidity = Number.NaN; }, /PREDATOR_BRAIN_WEIGHT_INVALID/],
    [state => { state.outcomeStats = null; }, /PREDATOR_BRAIN_OUTCOME_STATS_INVALID/],
    [state => { state.outcomeStats.wins = -1; }, /PREDATOR_BRAIN_OUTCOME_STATS_INVALID/],
    [state => { state.outcomeStats.cumulativeReturnPct = Number.POSITIVE_INFINITY; }, /PREDATOR_BRAIN_OUTCOME_STATS_INVALID/],
    [state => { state.lastTrainedAt = "not-a-date"; }, /PREDATOR_BRAIN_TIMESTAMP_INVALID/],
    [state => { state.recentOutcomes = [{ returnPct: 1, outcome: "UNKNOWN" }]; }, /PREDATOR_BRAIN_RECENT_OUTCOMES_INVALID/],
    [state => { state.recentOutcomes = [{ returnPct: 1, outcome: "WIN", prediction: 2 }]; }, /PREDATOR_BRAIN_RECENT_OUTCOMES_INVALID/],
    [state => { state.recentOutcomes = [{ returnPct: 1, outcome: "WIN", entryConfidence: -0.1 }]; }, /PREDATOR_BRAIN_RECENT_OUTCOMES_INVALID/],
    [state => { state.processedOrderIds = ["duplicate", "duplicate"]; }, /PREDATOR_BRAIN_STATE_INVALID/]
  ];
  for (const [mutate, expected] of cases) {
    const invalid = structuredClone(valid);
    mutate(invalid);
    assert.throws(() => brain.validate(invalid), expected);
  }
});

test("unsupported model versions and malformed migration structures fail closed", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-brain-version-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "learning.json");
  await fs.writeFile(file, JSON.stringify({ version: 99 }));
  await assert.rejects(new PredatorBrain(file).init(), /PREDATOR_BRAIN_VERSION_UNSUPPORTED/);
  await fs.writeFile(file, JSON.stringify([]));
  await assert.rejects(new PredatorBrain(file).init(), /PREDATOR_BRAIN_STATE_INVALID/);
});


test("concurrent learning batches serialize rollback and cannot erase a later successful batch", async t => {
  const { brain, file } = await tempBrain(t);
  const originalSave = brain.save.bind(brain);
  let releaseFirstSave;
  let markFirstSaveStarted;
  const firstSaveStarted = new Promise(resolve => { markFirstSaveStarted = resolve; });
  const firstSaveGate = new Promise(resolve => { releaseFirstSave = resolve; });
  let saveCalls = 0;
  brain.save = async () => {
    saveCalls += 1;
    if (saveCalls === 1) {
      markFirstSaveStarted();
      await firstSaveGate;
      throw new Error("first batch disk failure");
    }
    return originalSave();
  };
  const makeTrade = orderId => ({
    orderId,
    costUsd: 20,
    realizedPnlUsd: 4,
    learningFeatures: sampleFeatures(),
    learningPrediction: 0.2,
    learningConfidence: 0.1
  });
  const first = brain.learnFromClosedTrades([makeTrade("concurrent-fail")]);
  await firstSaveStarted;
  const second = brain.learnFromClosedTrades([makeTrade("concurrent-success")]);
  releaseFirstSave();
  await assert.rejects(first, /first batch disk failure/);
  assert.deepEqual(await second, { learned: 1, examples: 1 });
  assert.deepEqual(brain.state.processedOrderIds, ["concurrent-success"]);
  assert.equal(brain.state.outcomeStats.wins, 1);
  const restarted = new PredatorBrain(file);
  await restarted.init();
  assert.deepEqual(restarted.state.processedOrderIds, ["concurrent-success"]);
  assert.equal(restarted.snapshot().examples, 1);
});
