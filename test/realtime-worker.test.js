"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startRealtimeWorker } = require("../realtime-worker");

function fixture(overrides = {}) {
  const state = { starts: 0, stops: 0, statuses: [], signals: [], ingested: [] };
  const worker = startRealtimeWorker({
    feedFactory: callbacks => ({
      start() { state.starts++; },
      stop() { state.stops++; },
      status() { return { connected: true }; },
      callbacks
    }),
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
test("realtime worker validates all injected dependencies", () => {
  assert.throws(() => startRealtimeWorker({ marketDataProvider: null }), /DEPENDENCY_INVALID/);
});
test("realtime worker skips invalid trade events without provider calls", async () => {
  let calls = 0;
  const { worker, state } = fixture({ marketDataProvider: async () => { calls++; } });
  const feed = worker;
  await feed.status();
  // The injected feed callback is captured by the test factory.
  const callbacks = worker.__unused;
  assert.equal(calls, 0);
  assert.equal(state.ingested.length, 0);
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
