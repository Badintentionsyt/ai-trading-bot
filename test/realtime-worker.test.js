"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startRealtimeWorker } = require("../realtime-worker");

function fixture(overrides = {}) {
  const state = { starts: 0, stops: 0, statuses: [], signals: [], ingested: [], callbacks: null };
  const worker = startRealtimeWorker({
    feedFactory: callbacks => {
      state.callbacks = callbacks;
      return {
        start() { state.starts++; },
        stop() { state.stops++; },
        status() { return { connected: true }; }
      };
    },
    engine: { ingestTrade(event) {
      state.ingested.push(event);
      return { accepted: true, signal: { eligible: false } };
    }, snapshot() { return null; }, health() { return { accepted: state.ingested.length }; } },
    marketDataProvider: async mint => ({ mint, liquidityUsd: 20_000, source: "TEST" }),
    onStatus: async status => { state.statuses.push(status); },
    onSignal: async signal => { state.signals.push(signal); },
    ...overrides
  });
  return { worker, state };
}

test("realtime worker starts idempotently and stops idempotently", async () => {
  const { worker, state } = fixture();
  await worker.start(); await worker.start();
  assert.equal(state.starts, 1);
  await worker.stop(); await worker.stop();
  assert.equal(state.stops, 1);
  assert.equal(worker.status().stopped, true);
});
test("realtime worker rejects start after stop", async () => {
  const { worker } = fixture();
  await worker.stop();
  await assert.rejects(worker.start(), /ALREADY_STOPPED/);
});
test("realtime worker validates injected dependencies", () => {
  assert.throws(() => startRealtimeWorker({ marketDataProvider: null }), /DEPENDENCY_INVALID/);
});
test("realtime worker rejects malformed trade events before enrichment", async () => {
  let calls = 0;
  const { state } = fixture({ marketDataProvider: async () => { calls++; } });
  await state.callbacks.onTrade({ mint: "", signature: "sig" });
  assert.equal(calls, 0);
  assert.equal(state.statuses[0].status, "TRADE_SKIPPED_INVALID_EVENT");
});
test("realtime worker enriches accepted trades and reports health", async () => {
  const { worker, state } = fixture();
  await state.callbacks.onTrade({ mint: "MINT", signature: "sig", side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 1, timestamp: Date.now() });
  assert.equal(state.ingested.length, 1);
  assert.equal(state.ingested[0].liquidityUsd, 20_000);
  assert.equal(worker.status().metrics.counters.trades_accepted, 1);
});
test("realtime worker reports market enrichment failures without crashing feed callback", async () => {
  const { worker, state } = fixture({ marketDataProvider: async () => { throw new Error("provider down"); } });
  await state.callbacks.onTrade({ mint: "MINT", signature: "sig", side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 1, timestamp: Date.now() });
  assert.equal(state.ingested.length, 0);
  assert.equal(state.statuses[0].status, "TRADE_SKIPPED_MARKET_ENRICHMENT_FAILED");
  assert.equal(worker.status().metrics.counters.market_enrichment_failures, 1);
});
test("realtime worker isolates signal callback errors", async () => {
  const { worker, state } = fixture({
    engine: { ingestTrade: () => ({ accepted: true, signal: { eligible: true } }), snapshot: () => null },
    onSignal: async () => { throw new Error("callback failed"); }
  });
  await state.callbacks.onTrade({ mint: "MINT", signature: "sig", side: "BUY",
    priceUsd: 1, volumeUsd: 10, liquidityUsd: 1, timestamp: Date.now() });
  assert.equal(state.statuses[0].status, "REALTIME_SIGNAL_CALLBACK_FAILED");
  assert.equal(worker.status().metrics.counters.signal_callback_failures, 1);
});
test("realtime worker isolates status callback errors", async () => {
  const { worker, state } = fixture({ onStatus: async () => { throw new Error("status callback failed"); } });
  await state.callbacks.onTrade({ mint: "", signature: "" });
  assert.equal(worker.status().metrics.counters.status_callback_failures, 1);
});
test("realtime worker exposes feed, engine and provider health", async () => {
  const { worker } = fixture();
  await worker.start();
  const status = worker.status();
  assert.equal(status.started, true);
  assert.equal(status.feed.connected, true);
  assert.equal(status.engine.accepted, 0);
  assert.equal(typeof status.metrics.counters, "object");
  await worker.stop();
});


test("worker shutdown waits for enrichment and prevents post-stop signals", async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const { worker, state } = fixture({
    engine: { ingestTrade: event => {
      state.ingested.push(event);
      return { accepted: true, signal: { eligible: true } };
    }, snapshot: () => null, health: () => ({ accepted: state.ingested.length }) },
    marketDataProvider: async mint => {
      started();
      await gate;
      return { mint, liquidityUsd: 20_000 };
    }
  });
  await worker.start();
  const inFlight = state.callbacks.onTrade({ mint: "MINT", signature: "shutdown-sig",
    side: "BUY", priceUsd: 1, volumeUsd: 10, liquidityUsd: 1, timestamp: Date.now() });
  await ready;
  const stopping = worker.stop();
  release();
  await Promise.all([inFlight, stopping]);
  assert.equal(state.ingested.length, 0);
  assert.equal(state.signals.length, 0);
  assert.equal(worker.status().activeTradeCallbacks, 0);
  assert.equal(worker.status().stopped, true);
});

test("concurrent worker stop callers share one shutdown operation", async () => {
  const { worker, state } = fixture();
  await worker.start();
  await Promise.all([worker.stop(), worker.stop(), worker.stop()]);
  assert.equal(state.stops, 1);
});


test("worker rejects invalid trade direction and non-positive market amounts before enrichment", async () => {
  let calls = 0;
  const { state } = fixture({ marketDataProvider: async mint => { calls++; return { mint, liquidityUsd: 20_000 }; } });
  for (const event of [
    { mint: "MINT", signature: "bad-side", side: "HOLD", priceUsd: 1, volumeUsd: 10, timestamp: Date.now() },
    { mint: "MINT", signature: "bad-price", side: "BUY", priceUsd: 0, volumeUsd: 10, timestamp: Date.now() },
    { mint: "MINT", signature: "bad-volume", side: "BUY", priceUsd: 1, volumeUsd: -1, timestamp: Date.now() },
    { mint: "MINT", signature: "bad-time", side: "BUY", priceUsd: 1, volumeUsd: 10, timestamp: NaN }
  ]) await state.callbacks.onTrade(event);
  assert.equal(calls, 0);
  assert.equal(state.ingested.length, 0);
  assert.equal(state.statuses.filter(item => item.status === "TRADE_SKIPPED_INVALID_EVENT").length, 4);
});

test("worker rejects stale or future market enrichment before engine ingestion", async () => {
  const fixedNow = 1_800_000_000_000;
  const { state } = fixture({
    now: () => fixedNow,
    marketDataProvider: async mint => ({ mint, liquidityUsd: 20_000, observedAt: fixedNow - 60_001 })
  });
  await state.callbacks.onTrade({ mint: "MINT", signature: "stale-market", side: "BUY",
    priceUsd: 1, volumeUsd: 10, timestamp: fixedNow });
  assert.equal(state.ingested.length, 0);
  assert.equal(state.statuses[0].reason, "REALTIME_MARKET_ENRICHMENT_STALE");
});

test("worker rejects implausibly future-dated market enrichment", async () => {
  const fixedNow = 1_800_000_000_000;
  const { state } = fixture({
    now: () => fixedNow,
    marketDataProvider: async mint => ({ mint, liquidityUsd: 20_000, observedAt: fixedNow + 10_001 })
  });
  await state.callbacks.onTrade({ mint: "MINT", signature: "future-market", side: "BUY",
    priceUsd: 1, volumeUsd: 10, timestamp: fixedNow });
  assert.equal(state.ingested.length, 0);
  assert.equal(state.statuses[0].reason, "REALTIME_MARKET_ENRICHMENT_STALE");
});

test("worker rejects a market provider result for a different mint", async () => {
  const { state } = fixture({ marketDataProvider: async () => ({ mint: "OTHER", liquidityUsd: 20_000 }) });
  await state.callbacks.onTrade({ mint: "MINT", signature: "wrong-mint", side: "BUY",
    priceUsd: 1, volumeUsd: 10, timestamp: Date.now() });
  assert.equal(state.ingested.length, 0);
  assert.equal(state.statuses[0].reason, "REALTIME_MARKET_ENRICHMENT_INVALID");
});
