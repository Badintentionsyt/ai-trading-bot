"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtimeMomentumProvider } = require("../realtime-momentum-provider");

test("momentum provider returns only completed fresh one-minute candles", async () => {
  const now = 1_800_000_000_000;
  const engine = { snapshot: () => ({ candles: [
    { minute: now - 180_000, open: 1, close: 0.99, buys: 1, sells: 3, buyVolumeUsd: 10, sellVolumeUsd: 40 },
    { minute: now - 120_000, open: 0.99, close: 0.97, buys: 1, sells: 4, buyVolumeUsd: 5, sellVolumeUsd: 60 },
    { minute: now - 60_000, open: 0.97, close: 1.01, buys: 4, sells: 1, buyVolumeUsd: 50, sellVolumeUsd: 10 },
    { minute: now, open: 1.01, close: 1.02, buys: 3, sells: 0, buyVolumeUsd: 30, sellVolumeUsd: 0 }
  ] }) };
  const provider = createRealtimeMomentumProvider(engine, { now: () => now });
  const candles = await provider("TOKEN");
  assert.equal(candles.length, 3);
  assert.deepEqual(candles.map(c => c.minute), [now - 180_000, now - 120_000, now - 60_000]);
  assert.deepEqual(candles.map(c => [c.buyVolumeUsd, c.sellVolumeUsd]), [[10, 40], [5, 60], [50, 10]]);
});

test("momentum provider fails closed on missing, stale, or insufficient candle history", async () => {
  const now = 1_800_000_000_000;
  let snapshot = null;
  const engine = { snapshot: () => snapshot };
  const provider = createRealtimeMomentumProvider(engine, { now: () => now, maxAgeMs: 120_000 });
  assert.equal(await provider("TOKEN"), null);
  snapshot = { candles: [
    { minute: now - 600_000, open: 1, close: 0.9, buys: 1, sells: 4 },
    { minute: now - 540_000, open: 0.9, close: 0.8, buys: 1, sells: 4 }
  ] };
  assert.equal(await provider("TOKEN"), null);
  snapshot = { candles: [
    { minute: now - 120_000, open: 1, close: 0.9, buys: 1, sells: 4 }
  ] };
  assert.equal(await provider("TOKEN"), null);
});

test("momentum provider rejects invalid mint and incomplete candle fields", async () => {
  const now = 1_800_000_000_000;
  const engine = { snapshot: () => ({ candles: [
    { minute: now - 180_000, open: 1, close: 0.9, buys: 1, sells: 4 },
    { minute: now - 120_000, open: 0, close: 0.8, buys: 1, sells: 4 },
    { minute: now - 60_000, open: 0.8, close: 0.7, buys: 1, sells: 4 }
  ] }) };
  const provider = createRealtimeMomentumProvider(engine, { now: () => now, requiredCandles: 3 });
  assert.equal(await provider(""), null);
  assert.equal(await provider("TOKEN"), null);
});
