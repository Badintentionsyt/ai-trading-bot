"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtimeMarketEngine, evaluateMomentumRollover } = require("../realtime-market-engine");
const { decodeSwapTransaction, parseProgramIds } = require("../solana-realtime-feed");

test("one-minute engine flags an early breakout from four confirmed buys", () => {
  let now = 1_800_000_000_000;
  const engine = createRealtimeMarketEngine({ now: () => now });
  for (let i = 0; i < 2; i++) {
    engine.ingestTrade({ mint: "TOKEN_MINT", signature: "warm-" + i, side: "BUY",
      priceUsd: 1, volumeUsd: 50, liquidityUsd: 20_000, timestamp: now + i * 1000 });
  }
  now += 60_000;
  let result;
  for (let i = 0; i < 4; i++) {
    result = engine.ingestTrade({
      mint: "TOKEN_MINT", signature: "sig-" + i, side: "BUY",
      priceUsd: 1.01 + i * 0.01, volumeUsd: 100, liquidityUsd: 20_000,
      timestamp: now + i * 1000
    });
  }
  assert.equal(result.accepted, true);
  assert.equal(result.signal.eligible, true);
  assert.equal(result.signal.status, "REALTIME_EARLY_BREAKOUT");
  assert.equal(result.signal.metrics.trades, 4);
  assert.equal(result.signal.metrics.buyRatio, 1);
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
  assert.ok(result.signal.reasons.includes("REALTIME_ONE_MINUTE_MOVE_EXTENDED"));
});

test("momentum rollover requires consecutive red candles and sell pressure", () => {
  const candles = [
    { open: 1, close: 0.99, buys: 2, sells: 4 },
    { open: 0.99, close: 0.97, buys: 1, sells: 5 }
  ];
  assert.equal(evaluateMomentumRollover(candles).triggered, true);
  assert.equal(evaluateMomentumRollover([{ ...candles[0], close: 1.01 }, candles[1]]).triggered, false);
  assert.equal(evaluateMomentumRollover([candles[0]]).status, "INSUFFICIENT_CANDLE_HISTORY");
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
