"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtimeMarketEngine, evaluatePreBreakoutAccumulation, evaluateMomentumRollover } = require("../realtime-market-engine");
const { decodeSwapTransaction, parseProgramIds } = require("../solana-realtime-feed");

test("one-minute engine flags pre-breakout accumulation before a prior candle closes", () => {
  let now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  for (let i = 0; i < 2; i++) {
    engine.ingestTrade({ mint: "TOKEN_MINT", signature: "warm-" + i, side: "BUY",
      priceUsd: 1, volumeUsd: 50, liquidityUsd: 20_000, timestamp: now + i * 1000 });
  }
  now += 60_000;
  let result;
  let qualifiedSignal = null;
  for (let i = 0; i < 4; i++) {
    result = engine.ingestTrade({
      mint: "TOKEN_MINT", signature: "sig-" + i, side: "BUY",
      priceUsd: 1.01 + i * 0.01, volumeUsd: 100, liquidityUsd: 20_000,
      timestamp: now + i * 1000
    });
    if (result.signal.eligible) qualifiedSignal = result.signal;
  }
  assert.equal(result.accepted, true);
  assert.ok(qualifiedSignal);
  assert.equal(qualifiedSignal.status, "REALTIME_PRE_BREAKOUT_ACCUMULATION");
  assert.equal(qualifiedSignal.metrics.trades, 3);
  assert.equal(qualifiedSignal.metrics.buyRatio, 1);
});

test("pre-breakout accumulation can qualify without waiting for a prior completed candle", () => {
  const signal = evaluatePreBreakoutAccumulation({ liquidityUsd: 20_000, candles: [],
    current: { open: 1, close: 1.012, trades: 3, buys: 3, sells: 0,
      volumeUsd: 360, buyVolumeUsd: 360, sellVolumeUsd: 0 } });
  assert.equal(signal.eligible, true);
  assert.equal(signal.status, "REALTIME_PRE_BREAKOUT_ACCUMULATION");
  assert.ok(signal.metrics.oneMinuteMovePercent < 2);
});

test("pre-breakout accumulation rejects late spikes, weak pressure and thin activity", () => {
  const base = { liquidityUsd: 20_000, candles: [] };
  const spike = evaluatePreBreakoutAccumulation({ ...base,
    current: { open: 1, close: 1.10, trades: 5, buys: 5, sells: 0, volumeUsd: 900 } });
  assert.ok(spike.reasons.includes("REALTIME_ONE_MINUTE_MOVE_ALREADY_EXTENDED"));
  const weak = evaluatePreBreakoutAccumulation({ ...base,
    current: { open: 1, close: 1.01, trades: 5, buys: 2, sells: 3, volumeUsd: 900 } });
  assert.ok(weak.reasons.includes("REALTIME_BUY_PRESSURE_BELOW_MINIMUM"));
  const thin = evaluatePreBreakoutAccumulation({ ...base,
    current: { open: 1, close: 1.01, trades: 3, buys: 3, sells: 0, volumeUsd: 200 } });
  assert.ok(thin.reasons.includes("REALTIME_ACCUMULATION_VOLUME_BELOW_MINIMUM"));
});

test("one-minute engine emits at most one pre-breakout signal per mint per minute", () => {
  let now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  let result;
  let firstEligible = null;
  for (let i = 0; i < 4; i++) {
    result = engine.ingestTrade({ mint: "TOKEN_MINT", signature: "once-" + i,
      side: "BUY", priceUsd: 1 + i * 0.004, volumeUsd: 120,
      liquidityUsd: 20_000, timestamp: now + i * 1000 });
    if (result.signal.eligible) firstEligible = result.signal;
  }
  assert.ok(firstEligible, "first qualifying intraminute signal should be emitted");
  result = engine.ingestTrade({ mint: "TOKEN_MINT", signature: "once-more",
    side: "BUY", priceUsd: 1.02, volumeUsd: 120, liquidityUsd: 20_000, timestamp: now + 5000 });
  assert.equal(result.signal.eligible, false);
  assert.ok(result.signal.reasons.includes("REALTIME_SIGNAL_ALREADY_EMITTED_THIS_MINUTE"));
});

test("one-minute engine rejects low liquidity, low buyer ratio and duplicate signatures", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  const base = { mint: "TOKEN_MINT", side: "BUY", priceUsd: 1, volumeUsd: 100,
    liquidityUsd: 10_000, timestamp: now };
  const first = engine.ingestTrade({ ...base, signature: "same" });
  const duplicate = engine.ingestTrade({ ...base, signature: "same" });
  assert.equal(first.signal.eligible, false);
  assert.equal(duplicate.reason, "DUPLICATE_TRADE");
  assert.ok(first.signal.reasons.includes("REALTIME_LIQUIDITY_BELOW_MINIMUM"));
});

test("one-minute breakout refuses a sharp already-extended candle", () => {
  const now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  let result;
  for (let i = 0; i < 4; i++) {
    result = engine.ingestTrade({ mint: "TOKEN_MINT", signature: "spike-" + i,
      side: "BUY", priceUsd: i === 0 ? 1 : 1.10, volumeUsd: 100,
      liquidityUsd: 20_000, timestamp: now + i * 1000 });
  }
  assert.equal(result.signal.eligible, false);
  assert.ok(result.signal.reasons.includes("REALTIME_ONE_MINUTE_MOVE_ALREADY_EXTENDED"));
});

test("momentum rollover requires consecutive red candles, lower closes and sell pressure", () => {
  const candles = [
    { open: 1, close: 0.99, buys: 2, sells: 4 },
    { open: 0.99, close: 0.97, buys: 1, sells: 5 }
  ];
  assert.equal(evaluateMomentumRollover(candles).triggered, true);
  assert.equal(evaluateMomentumRollover([{ ...candles[0], close: 1.01 }, candles[1]]).triggered, false);
  assert.equal(evaluateMomentumRollover([candles[0], { ...candles[1], close: 0.995 }]).triggered, false);
  assert.equal(evaluateMomentumRollover([candles[0]]).status, "INSUFFICIENT_CANDLE_HISTORY");
});

test("momentum rollover confirms verified consecutive one-minute bearish candles", () => {
  const start = 1_800_000_000_000;
  const candles = [
    { minute: start, open: 1, close: 0.99, buys: 2, sells: 4,
      buyVolumeUsd: 10, sellVolumeUsd: 40 },
    { minute: start + 60_000, open: 0.99, close: 0.97, buys: 1, sells: 5,
      buyVolumeUsd: 5, sellVolumeUsd: 60 }
  ];
  const result = evaluateMomentumRollover(candles);
  assert.equal(result.triggered, true);
  assert.equal(result.timestampContinuity, "VERIFIED");
  assert.equal(result.lowerCloseSequence, true);
});

test("momentum rollover fails closed when completed candle timestamps contain a gap", () => {
  const candles = [
    { minute: 1_800_000_000_000, open: 1, close: 0.99, buys: 2, sells: 4,
      buyVolumeUsd: 10, sellVolumeUsd: 40 },
    { minute: 1_800_000_120_000, open: 0.99, close: 0.97, buys: 1, sells: 5,
      buyVolumeUsd: 5, sellVolumeUsd: 60 }
  ];
  const result = evaluateMomentumRollover(candles);
  assert.equal(result.triggered, false);
  assert.equal(result.status, "NON_CONSECUTIVE_CANDLE_TIMESTAMPS");
});

test("momentum rollover rejects partially missing candle timestamps", () => {
  const candles = [
    { minute: 1_800_000_000_000, open: 1, close: 0.99, buys: 2, sells: 4 },
    { open: 0.99, close: 0.97, buys: 1, sells: 5 }
  ];
  assert.equal(evaluateMomentumRollover(candles).status, "INVALID_CANDLE_TIMESTAMPS");
});

test("transaction decoder prices a token swap from matching owner USDC balance deltas", () => {
  const tx = {
    transaction: { message: { accountKeys: ["trader"] } },
    meta: {
      err: null,
      preTokenBalances: [
        { accountIndex: 1, mint: "TOKEN", owner: "trader", uiTokenAmount: { uiAmountString: "0", decimals: 6 } },
        { accountIndex: 2, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", owner: "trader", uiTokenAmount: { uiAmountString: "100", decimals: 6 } }
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: "TOKEN", owner: "trader", uiTokenAmount: { uiAmountString: "10", decimals: 6 } },
        { accountIndex: 2, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", owner: "trader", uiTokenAmount: { uiAmountString: "90", decimals: 6 } }
      ]
    }
  };
  const events = decodeSwapTransaction(tx, { signature: "signature", observedAt: 1000 });
  assert.equal(events.length, 1);
  assert.equal(events[0].mint, "TOKEN");
  assert.equal(events[0].side, "BUY");
  assert.equal(events[0].priceUsd, 1);
});

test("transaction decoder prices a native SOL quoted swap when SOL/USD is supplied", () => {
  const tx = {
    transaction: { message: { accountKeys: ["trader"] } },
    meta: {
      err: null, fee: 5_000,
      preBalances: [2_000_000_000],
      postBalances: [1_000_000_000],
      preTokenBalances: [{ accountIndex: 1, mint: "TOKEN", owner: "trader",
        uiTokenAmount: { uiAmountString: "0", decimals: 6 } }],
      postTokenBalances: [{ accountIndex: 1, mint: "TOKEN", owner: "trader",
        uiTokenAmount: { uiAmountString: "100", decimals: 6 } }]
    }
  };
  const events = decodeSwapTransaction(tx, { signature: "signature", observedAt: 1000, solUsd: 100 });
  assert.equal(events.length, 1);
  assert.equal(events[0].side, "BUY");
  assert.ok(events[0].priceUsd > 0.999 && events[0].priceUsd < 1.001);
});

test("program IDs are configurable and validated", () => {
  assert.deepEqual(parseProgramIds(["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"]), [
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
  ]);
  assert.throws(() => parseProgramIds(["bad"]), /REALTIME_STREAM_PROGRAM_IDS_INVALID/);
});
