"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtimeMarketEngine, evaluateMomentumRollover } = require("../realtime-market-engine");

test("realtime engine rejects old provider events", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, maxEventAgeMs: 1_000 });
  const result = engine.ingestTrade({ mint: "MINT", signature: "old", side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 20_000, timestamp: now - 1_001 });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "TRADE_EVENT_STALE");
  assert.equal(engine.health().stale, 1);
});
test("realtime engine rejects out-of-order events for an existing mint", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  const base = { mint: "MINT", side: "BUY", priceUsd: 1, volumeUsd: 10,
    liquidityUsd: 20_000 };
  assert.equal(engine.ingestTrade({ ...base, signature: "new", timestamp: now }).accepted, true);
  const result = engine.ingestTrade({ ...base, signature: "old", timestamp: now - 1 });
  assert.equal(result.reason, "TRADE_EVENT_OUT_OF_ORDER");
  assert.equal(engine.health().outOfOrder, 1);
});
test("realtime engine caps retained markets and reports evictions", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, maxMarkets: 2 });
  const add = (mint, signature) => engine.ingestTrade({ mint, signature, side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 20_000, timestamp: now });
  add("A", "a"); add("B", "b"); add("C", "c");
  assert.equal(engine.health().marketCount, 2);
  assert.equal(engine.health().evictedMarkets, 1);
  assert.equal(engine.snapshot("A"), null);
});
test("realtime engine bounds duplicate event memory", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, maxSeenEvents: 2 });
  for (let i = 0; i < 3; i++) engine.ingestTrade({ mint: "MINT", signature: "sig-" + i,
    side: "BUY", priceUsd: 1, volumeUsd: 10, liquidityUsd: 20_000, timestamp: now });
  assert.equal(engine.health().seenEventCount, 2);
});
test("realtime engine rejects invalid resource limits", () => {
  assert.throws(() => createRealtimeMarketEngine({ maxMarkets: 0 }), /SETTINGS_INVALID/);
  assert.throws(() => createRealtimeMarketEngine({ maxSeenEvents: 0 }), /SETTINGS_INVALID/);
});
test("momentum rollover rejects invalid thresholds and negative trade counts", () => {
  assert.equal(evaluateMomentumRollover([], { minRedCandles: 0 }).triggered, false);
  assert.equal(evaluateMomentumRollover([
    { open: 2, close: 1, buys: -1, sells: 3 },
    { open: 2, close: 1, buys: 1, sells: 3 }
  ]).status, "INVALID_CANDLE_DATA");
});


test("realtime engine rejects invalid clocks without mutating market state", () => {
  const engine = createRealtimeMarketEngine({ now: () => NaN });
  const result = engine.ingestTrade({ mint: "MINT", signature: "bad-clock", side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 20_000, timestamp: Date.now() });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "TRADE_MARKET_DATA_INVALID");
  assert.equal(engine.health().marketCount, 0);
});

test("realtime engine rejects volume that would overflow retained candle totals", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  const base = { mint: "MINT", side: "BUY", priceUsd: 1, liquidityUsd: 20_000, timestamp: now };
  assert.equal(engine.ingestTrade({ ...base, signature: "huge-one", volumeUsd: Number.MAX_SAFE_INTEGER }).accepted, true);
  const result = engine.ingestTrade({ ...base, signature: "huge-two", volumeUsd: 1 });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "TRADE_AGGREGATE_OVERFLOW");
  assert.equal(engine.snapshot("MINT").candles.at(-1).volumeUsd, Number.MAX_SAFE_INTEGER);
});
