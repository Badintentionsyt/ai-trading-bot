"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { MarketMemory } = require("../market-memory");

async function tempMemory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-market-memory-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const memory = new MarketMemory(path.join(dir, "market-memory.json"));
  return { memory, file: memory.filePath };
}

function candidate(overrides = {}) {
  return {
    address: "So11111111111111111111111111111111111111112",
    eligible: true,
    liquidity: 100000,
    activity: { oneHour: { volume: 50000, transactions: 100 } },
    priceChanges: { fiveMinutes: 2 },
    rejectionReasons: [],
    ...overrides
  };
}

test("first observation creates persistent memory without inventing acceleration", async t => {
  const { memory, file } = await tempMemory(t);
  const token = candidate();
  const result = await memory.observe([token], { now: 1_800_000_000_000 });
  assert.equal(result.observed, 1);
  assert.equal(token.candidateMemory.status, "NEW");
  assert.equal(token.marketAcceleration.volumeGrowthPercent, null);
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.version, 1);
});

test("second observation measures volume, transaction and liquidity acceleration", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  await memory.observe([candidate()], { now });
  const next = candidate({
    liquidity: 120000,
    activity: { oneHour: { volume: 75000, transactions: 150 } },
    priceChanges: { fiveMinutes: 3 }
  });
  const result = await memory.observe([next], { now: now + 60_000 });
  assert.equal(result.compared, 1);
  assert.equal(next.marketAcceleration.volumeGrowthPercent, 50);
  assert.equal(next.marketAcceleration.transactionGrowthPercent, 50);
  assert.equal(next.marketAcceleration.liquidityGrowthPercent, 20);
  assert.equal(next.marketAcceleration.price5mChangeDelta, 1);
  assert.equal(next.candidateMemory.status, "SEEN_BEFORE");
});

test("unchanged rejected candidates are remembered but never promoted", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  const rejected = candidate({ eligible: false, rejectionReasons: ["LOW_LIQUIDITY"], liquidity: 5000 });
  await memory.observe([rejected], { now });
  const repeated = candidate({ eligible: false, rejectionReasons: ["LOW_LIQUIDITY"], liquidity: 5000 });
  const result = await memory.observe([repeated], { now: now + 60_000 });
  assert.equal(result.unchangedRejected, 1);
  assert.equal(repeated.candidateMemory.status, "UNCHANGED_REJECTION");
  assert.equal(repeated.eligible, false);
});

test("stale observations do not produce acceleration and are pruned", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  await memory.observe([candidate()], { now });
  const next = candidate({ liquidity: 200000 });
  await memory.observe([next], { now: now + 31 * 60_000 });
  assert.equal(next.marketAcceleration.liquidityGrowthPercent, null);
  assert.equal(next.candidateMemory.status, "SEEN_BEFORE");
});

test("invalid persisted memory fails closed instead of resetting history", async t => {
  const { memory, file } = await tempMemory(t);
  await fs.writeFile(file, JSON.stringify({ version: 99, tokens: {} }));
  await assert.rejects(memory.observe([candidate()], { now: 1_800_000_000_000 }), /MARKET_MEMORY_STATE_INVALID/);
});


test("twelve-hour price movement uses a real stored price observation and stays unavailable before history exists", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  const first = candidate({ price: 2, priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 3, twentyFourHours: 4 } });
  await memory.observe([first], { now });
  assert.equal(first.priceChanges.twelveHours, null);

  const second = candidate({ price: 3, priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 3, twentyFourHours: 4 } });
  await memory.observe([second], { now: now + 12 * 60 * 60 * 1000 });
  assert.equal(second.priceChanges.twelveHours, 50);
});


test("market-cap journey records observed low-to-high growth and first conservative rollover signal", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  const low = candidate({
    marketCap: 45_000,
    price: 0.000045,
    priceChanges: { fiveMinutes: 2 },
    activity: { oneHour: { volume: 10_000, transactions: 100 } }
  });
  await memory.observe([low], { now });
  assert.equal(low.marketCapJourney.observedLowUsd, 45_000);
  assert.equal(low.marketCapJourney.observedHighUsd, 45_000);
  assert.equal(low.marketCapJourney.gainFromObservedLowPercent, 0);
  assert.equal(low.marketCapJourney.potentialRolloverObserved, false);

  const peak = candidate({
    marketCap: 260_000,
    price: 0.00026,
    priceChanges: { fiveMinutes: 1 },
    activity: { oneHour: { volume: 12_000, transactions: 110 } }
  });
  await memory.observe([peak], { now: now + 60_000 });
  assert.equal(peak.marketCapJourney.observedLowUsd, 45_000);
  assert.equal(peak.marketCapJourney.observedHighUsd, 260_000);
  assert.equal(peak.marketCapJourney.gainFromObservedLowPercent, 477.778);

  const rollover = candidate({
    marketCap: 230_000,
    price: 0.00023,
    priceChanges: { fiveMinutes: -2 },
    activity: { oneHour: { volume: 9_000, transactions: 90 } }
  });
  await memory.observe([rollover], { now: now + 120_000 });
  assert.equal(rollover.marketCapJourney.potentialRolloverObserved, true);
  assert.equal(rollover.marketCapJourney.firstRolloverAt, now + 120_000);
  assert.equal(rollover.marketCapJourney.firstRolloverMarketCapUsd, 230_000);
  assert.equal(rollover.marketCapJourney.firstRolloverPeakAt, now + 60_000);
  assert.equal(rollover.marketCapJourney.firstRolloverPeakMarketCapUsd, 260_000);
  assert.equal(rollover.marketCapJourney.signalLagFromObservedHighSeconds, 60);
  assert.equal(rollover.marketCapJourney.peakToFirstSignalDropPercent, -11.538);
  assert.equal(rollover.marketCapJourney.policy, "OBSERVATIONAL_ONLY_NOT_A_BUY_OR_SELL_TRIGGER");
});

test("market-cap history stays bounded and missing market cap remains unknown", async t => {
  const { memory } = await tempMemory(t);
  const now = 1_800_000_000_000;
  const token = candidate({ marketCap: null, fdv: null });
  await memory.observe([token], { now });
  assert.equal(token.marketCapJourney.observedLowUsd, null);
  assert.equal(token.marketCapJourney.observedHighUsd, null);
  assert.equal(token.marketCapJourney.gainFromObservedLowPercent, null);
});
