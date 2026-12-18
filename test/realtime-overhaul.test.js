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

test("momentum rollover rejects count-heavy sells when buyer dollar volume dominates", () => {
  const candles = [
    { open: 2, close: 1.9, buys: 1, sells: 3, buyVolumeUsd: 900, sellVolumeUsd: 100 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3, buyVolumeUsd: 900, sellVolumeUsd: 100 }
  ];
  const result = evaluateMomentumRollover(candles);
  assert.equal(result.sellRatio, 0.75);
  assert.equal(result.volumeWeightedSellRatio, 0.1);
  assert.equal(result.triggered, false);
  assert.equal(result.volumeWeightedValidation, "APPLIED");
});

test("momentum rollover confirms distribution when sell dollars dominate", () => {
  const candles = [
    { open: 2, close: 1.9, buys: 1, sells: 3, buyVolumeUsd: 100, sellVolumeUsd: 900 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3, buyVolumeUsd: 100, sellVolumeUsd: 900 }
  ];
  const result = evaluateMomentumRollover(candles);
  assert.equal(result.triggered, true);
  assert.equal(result.volumeWeightedSellRatio, 0.9);
  assert.equal(result.volumeWeightedValidation, "APPLIED");
});

test("momentum rollover preserves count-based compatibility for legacy candles", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1, sells: 3 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3 }
  ]);
  assert.equal(result.triggered, true);
  assert.equal(result.volumeWeightedSellRatio, null);
  assert.equal(result.volumeWeightedValidation, "LEGACY_COUNT_FALLBACK");
});

test("momentum rollover rejects fractional and unsafe trade counters", () => {
  const fractional = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1.5, sells: 3 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3 }
  ]);
  assert.equal(fractional.status, "INVALID_CANDLE_DATA");
  const unsafe = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: Number.MAX_SAFE_INTEGER, sells: 1 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3 }
  ]);
  assert.equal(unsafe.status, "INVALID_CANDLE_DATA");
});

test("momentum rollover fails closed when trade-count aggregates overflow", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: Number.MAX_VALUE, sells: Number.MAX_VALUE },
    { open: 1.9, close: 1.8, buys: Number.MAX_VALUE, sells: Number.MAX_VALUE }
  ]);
  assert.equal(result.triggered, false);
  assert.equal(result.status, "AGGREGATE_OVERFLOW");
});

test("momentum rollover fails closed when dollar-volume aggregates overflow", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1, sells: 3,
      buyVolumeUsd: Number.MAX_VALUE, sellVolumeUsd: Number.MAX_VALUE },
    { open: 1.9, close: 1.8, buys: 1, sells: 3,
      buyVolumeUsd: Number.MAX_VALUE, sellVolumeUsd: Number.MAX_VALUE }
  ]);
  assert.equal(result.triggered, false);
  assert.equal(result.status, "AGGREGATE_OVERFLOW");
});

test("momentum rollover fails closed when directional volume is present but empty", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1, sells: 3, buyVolumeUsd: 0, sellVolumeUsd: 0 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3, buyVolumeUsd: 0, sellVolumeUsd: 0 }
  ]);
  assert.equal(result.triggered, false);
  assert.equal(result.volumeWeightedSellRatio, null);
  assert.equal(result.volumeWeightedValidation, "APPLIED");
});

test("momentum rollover does not mix partial directional volume with legacy fallback", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1, sells: 3, buyVolumeUsd: 10, sellVolumeUsd: 20 },
    { open: 1.9, close: 1.8, buys: 1, sells: 3 }
  ]);
  assert.equal(result.triggered, false);
  assert.equal(result.status, "INVALID_CANDLE_DATA");
});

test("momentum rollover rejects malformed directional volume instead of trusting counts", () => {
  const result = evaluateMomentumRollover([
    { open: 2, close: 1.9, buys: 1, sells: 3, buyVolumeUsd: 10, sellVolumeUsd: NaN },
    { open: 1.9, close: 1.8, buys: 1, sells: 3, buyVolumeUsd: 10, sellVolumeUsd: 20 }
  ]);
  assert.equal(result.triggered, false);
  assert.equal(result.status, "INVALID_CANDLE_DATA");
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


test("pre-breakout diagnostics distinguish transaction-count pressure from dollar-weighted flow", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, minTradesPerMinute: 3,
    minBuyRatio: 0.60, minAccumulationVolumeUsd: 300, minOneMinuteMovePercent: 0.1 });
  const base = { mint: "FLOWMINT", liquidityUsd: 30_000, priceUsd: 1, timestamp: now };
  engine.ingestTrade({ ...base, signature: "buy-1", side: "BUY", volumeUsd: 10 });
  engine.ingestTrade({ ...base, signature: "buy-2", side: "BUY", volumeUsd: 10 });
  const result = engine.ingestTrade({ ...base, signature: "sell-1", side: "SELL", volumeUsd: 180 });
  assert.equal(result.signal.metrics.buyRatio, 0.6667);
  assert.equal(result.signal.metrics.volumeWeightedBuyRatio, 20 / 200);
  assert.equal(result.signal.metrics.netFlowUsd, -160);
  assert.equal(result.signal.metrics.buyVolumeUsd, 20);
  assert.equal(result.signal.metrics.sellVolumeUsd, 180);
});


test("realtime engine rejects permissive, contradictory and unbounded settings", () => {
  for (const options of [
    { minLiquidityUsd: 0 },
    { minTradesPerMinute: 0 },
    { minTradesPerMinute: 1.5 },
    { minBuyRatio: 0.5 },
    { minAccumulationVolumeUsd: 0 },
    { minOneMinuteMovePercent: 0 },
    { minOneMinuteMovePercent: 5 },
    { maxOneMinuteMovePercent: 0.35 },
    { candleRetention: 10_001 },
    { maxMarkets: 10_001 },
    { maxSeenEvents: 100_001 },
    { maxEventAgeMs: 60 * 60_000 + 1 },
    { maxFutureSkewMs: 5 * 60_000 + 1 }
  ]) {
    assert.throws(() => createRealtimeMarketEngine(options), /REALTIME_ENGINE_SETTINGS_INVALID/);
  }
});


test("realtime engine deduplicates signatures after trimming provider whitespace", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  const base = { mint: " MINT ", side: "BUY", priceUsd: 1, volumeUsd: 10,
    liquidityUsd: 20_000, timestamp: now };
  const first = engine.ingestTrade({ ...base, signature: " signature-1 " });
  const duplicate = engine.ingestTrade({ ...base, mint: "MINT", signature: "signature-1" });
  assert.equal(first.accepted, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, "DUPLICATE_TRADE");
  assert.equal(engine.health().accepted, 1);
  assert.equal(engine.health().duplicate, 1);
  assert.equal(engine.snapshot("MINT").candles.at(-1).trades, 1);
});


test("pre-breakout signal rejects high buy counts when sell dollars dominate", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, minTradesPerMinute: 3,
    minBuyRatio: 0.60, minVolumeWeightedBuyRatio: 0.55,
    minAccumulationVolumeUsd: 300, minOneMinuteMovePercent: 0.1 });
  const base = { mint: "WASHFLOW", liquidityUsd: 30_000, timestamp: now };
  engine.ingestTrade({ ...base, signature: "b1", side: "BUY", priceUsd: 1, volumeUsd: 10 });
  engine.ingestTrade({ ...base, signature: "b2", side: "BUY", priceUsd: 1.005, volumeUsd: 10 });
  engine.ingestTrade({ ...base, signature: "b3", side: "BUY", priceUsd: 1.01, volumeUsd: 10 });
  const result = engine.ingestTrade({ ...base, signature: "s1", side: "SELL", priceUsd: 1.02, volumeUsd: 1_000 });
  assert.equal(result.signal.metrics.buyRatio, 0.75);
  assert.ok(result.signal.metrics.volumeWeightedBuyRatio < 0.55);
  assert.ok(result.signal.reasons.includes("REALTIME_DOLLAR_WEIGHTED_BUY_PRESSURE_BELOW_MINIMUM"));
  assert.equal(result.signal.eligible, false);
});

test("pre-breakout signal accepts healthy dollar-weighted buy pressure", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now, minTradesPerMinute: 3,
    minBuyRatio: 0.60, minVolumeWeightedBuyRatio: 0.55,
    minAccumulationVolumeUsd: 300, minOneMinuteMovePercent: 0.1 });
  const base = { mint: "HEALTHYFLOW", liquidityUsd: 30_000, timestamp: now };
  const events = [
    { signature: "hb1", side: "BUY", priceUsd: 1, volumeUsd: 200 },
    { signature: "hb2", side: "BUY", priceUsd: 1.005, volumeUsd: 200 },
    { signature: "hs1", side: "SELL", priceUsd: 1.01, volumeUsd: 100 },
    { signature: "hb3", side: "BUY", priceUsd: 1.02, volumeUsd: 200 }
  ];
  let qualifiedSignal = null;
  for (const event of events) {
    const result = engine.ingestTrade({ ...base, ...event });
    if (result.signal?.eligible) qualifiedSignal = result.signal;
  }
  assert.ok(qualifiedSignal);
  assert.ok(qualifiedSignal.metrics.volumeWeightedBuyRatio >= 0.55);
});
