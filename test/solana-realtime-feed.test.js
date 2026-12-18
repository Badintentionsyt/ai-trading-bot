"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createSolanaRealtimeFeed, parseProgramIds, decodeSwapTransaction } = require("../solana-realtime-feed");

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url; this.readyState = 0; this.listeners = new Map(); this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  addEventListener(name, callback) {
    const list = this.listeners.get(name) || [];
    list.push(callback); this.listeners.set(name, list);
  }
  emit(name, event = {}) {
    for (const callback of this.listeners.get(name) || []) callback(event);
  }
  open() { this.readyState = 1; this.emit("open"); }
  send(value) { this.sent.push(JSON.parse(value)); }
  message(value) { this.emit("message", { data: JSON.stringify(value) }); }
  close() { this.readyState = 3; this.emit("close"); }
}

function txFixture() {
  return {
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
}
function notification(signature) {
  return { method: "logsNotification", params: { subscription: 77,
    result: { value: { signature, err: null, logs: [] } } } };
}
function setup(overrides = {}) {
  FakeWebSocket.instances = [];
  const trades = [], statuses = [];
  const feed = createSolanaRealtimeFeed({
    wsUrl: "wss://rpc.example.test", rpcUrl: "https://rpc.example.test",
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => ({ ok: true, async json() { return { result: txFixture() }; } }),
    onTrade: async event => { trades.push(event); },
    onStatus: status => { statuses.push(status); },
    ...overrides
  });
  return { feed, trades, statuses, socket: () => FakeWebSocket.instances[0] };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("feed validates stream configuration and bounds subscription program IDs", () => {
  assert.throws(() => parseProgramIds(Array.from({ length: 21 }, () => "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P")),
    /PROGRAM_IDS_INVALID/);
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "http://bad", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}) }), /WS_URL_REQUIRED/);
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "wss://rpc.test", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}), maxQueuedEvents: 0 }), /OPTIONS_INVALID/);
});

test("feed subscribes, decodes confirmed trade events, and exposes status", async () => {
  const { feed, trades, socket } = setup();
  feed.start();
  socket().open();
  assert.equal(socket().sent[0].method, "logsSubscribe");
  socket().message({ jsonrpc: "2.0", id: 1, result: 77 });
  socket().message(notification("signature-one"));
  await tick(); await tick();
  assert.equal(trades.length, 1);
  assert.equal(trades[0].mint, "TOKEN");
  assert.equal(trades[0].side, "BUY");
  assert.equal(feed.status().subscriptions, 1);
  assert.equal(feed.status().metrics.counters.decoded_trade_events, 1);
  feed.stop();
});

test("feed deduplicates a signature while its transaction is in flight", async () => {
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const { feed, socket } = setup({ fetchImpl: async () => {
    calls++; await gate; return { ok: true, async json() { return { result: txFixture() }; } };
  } });
  feed.start(); socket().open();
  socket().message(notification("duplicate-signature"));
  socket().message(notification("duplicate-signature"));
  await tick();
  assert.equal(calls, 1);
  assert.equal(feed.status().metrics.counters.duplicate_notifications, 1);
  release(); await tick(); await tick(); feed.stop();
});

test("feed applies bounded event queue backpressure", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { feed, socket } = setup({ maxConcurrentEvents: 1, maxQueuedEvents: 1,
    fetchImpl: async () => { await gate; return { ok: true, async json() { return { result: txFixture() }; } }; } });
  feed.start(); socket().open();
  socket().message(notification("first"));
  socket().message(notification("second"));
  socket().message(notification("third"));
  assert.equal(feed.status().queuedEvents, 1);
  assert.equal(feed.status().metrics.counters.notifications_dropped_backpressure, 1);
  release(); await tick(); await tick(); feed.stop();
});

test("feed retries delivery after transient transaction lookup failure", async () => {
  let calls = 0;
  const { feed, socket, statuses } = setup({ fetchImpl: async () => {
    calls++;
    if (calls === 1) throw new Error("temporary provider error");
    return { ok: true, async json() { return { result: txFixture() }; } };
  } });
  feed.start(); socket().open();
  socket().message(notification("retryable-signature"));
  await tick(); await tick();
  socket().message(notification("retryable-signature"));
  await tick(); await tick();
  assert.equal(calls, 2);
  assert.ok(statuses.some(item => item.status === "EVENT_PROCESSING_FAILED"));
  feed.stop();
});

test("feed stop aborts in-flight transaction requests and clears queued work", async () => {
  let requestSignal;
  let requestStarted;
  const started = new Promise(resolve => { requestStarted = resolve; });
  const { feed, socket, trades } = setup({ fetchImpl: async (_url, options) => {
    requestSignal = options.signal; requestStarted();
    return new Promise((resolve, reject) => options.signal.addEventListener("abort",
      () => reject(new Error("aborted")), { once: true }));
  } });
  feed.start(); socket().open(); socket().message(notification("abort-me"));
  await started;
  feed.stop();
  assert.equal(requestSignal.aborted, true);
  await tick();
  assert.equal(trades.length, 0);
  assert.equal(feed.status().stopped, true);
});

test("feed reconnect uses bounded jitter and does not reconnect after stop", () => {
  const timers = [];
  const cleared = [];
  const { feed, socket } = setup({
    random: () => 1,
    setTimeoutImpl: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimeoutImpl: timer => cleared.push(timer)
  });
  feed.start(); socket().open(); socket().close();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 1_250);
  feed.stop();
  assert.equal(cleared.length, 1);
  assert.equal(feed.status().stopped, true);
});



test("feed paces RPC bursts through the local token bucket instead of dropping valid events", async () => {
  let now = 0, calls = 0;
  const waits = [];
  const { feed, socket } = setup({
    now: () => now,
    rpcRateLimitPerSecond: 1,
    rpcBurstCapacity: 1,
    waitImpl: async ms => { waits.push(ms); now += ms; },
    fetchImpl: async () => { calls++; return { ok: true, async json() { return { result: txFixture() }; } }; }
  });
  await feed.start(); socket().open();
  socket().message(notification("rate-limit-one"));
  await tick(); await tick();
  socket().message(notification("rate-limit-two"));
  await tick(); await tick();
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1000]);
  assert.equal(feed.status().metrics.counters.rpc_requests_rate_limited_locally || 0, 0);
  assert.equal(feed.status().metrics.counters.rpc_rate_limit_waits, 1);
  await feed.stop();
});

test("feed validates RPC token bucket settings", () => {
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "wss://rpc.test", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}), rpcRateLimitPerSecond: 0 }), /OPTIONS_INVALID/);
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "wss://rpc.test", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}), rpcBurstCapacity: 0 }), /OPTIONS_INVALID/);
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "wss://rpc.test", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}), maxRpcWaitMs: 0 }), /OPTIONS_INVALID/);
  assert.throws(() => createSolanaRealtimeFeed({ wsUrl: "wss://rpc.test", rpcUrl: "https://rpc.test",
    WebSocketImpl: FakeWebSocket, fetchImpl: async () => ({}), waitImpl: null }), /OPTIONS_INVALID/);
});


test("transaction decoder rejects same-direction token and quote balance changes", () => {
  const transaction = txFixture();
  transaction.meta.postTokenBalances[1].uiTokenAmount.uiAmountString = "110";
  assert.deepEqual(decodeSwapTransaction(transaction, { signature: "same-direction", observedAt: 1_000 }), []);
});

test("transaction decoder classifies opposite-direction balance deltas as a sell", () => {
  const transaction = txFixture();
  transaction.meta.preTokenBalances[0].uiTokenAmount.uiAmountString = "10";
  transaction.meta.postTokenBalances[0].uiTokenAmount.uiAmountString = "0";
  transaction.meta.postTokenBalances[1].uiTokenAmount.uiAmountString = "110";
  const events = decodeSwapTransaction(transaction, { signature: "confirmed-sell", observedAt: 1_000 });
  assert.equal(events.length, 1);
  assert.equal(events[0].side, "SELL");
  assert.equal(events[0].volumeUsd, 10);
});

test("transaction decoder requires SOL balance movement to oppose token movement", () => {
  const transaction = {
    transaction: { message: { accountKeys: ["trader"] } },
    meta: {
      err: null, fee: 5_000,
      preTokenBalances: [{ accountIndex: 1, mint: "TOKEN", owner: "trader",
        uiTokenAmount: { uiAmountString: "0", decimals: 6 } }],
      postTokenBalances: [{ accountIndex: 1, mint: "TOKEN", owner: "trader",
        uiTokenAmount: { uiAmountString: "10", decimals: 6 } }],
      preBalances: [2_000_000_000, 0],
      postBalances: [1_900_000_000, 0]
    }
  };
  const events = decodeSwapTransaction(transaction, { signature: "native-buy", observedAt: 1_000, solUsd: 100 });
  assert.equal(events.length, 1);
  assert.equal(events[0].side, "BUY");
  transaction.meta.postBalances[0] = 2_100_000_000;
  assert.deepEqual(decodeSwapTransaction(transaction, { signature: "native-false-buy", observedAt: 1_000, solUsd: 100 }), []);
});


test("feed program ID parser rejects invalid base58 characters and short addresses", () => {
  assert.throws(() => parseProgramIds(["I".repeat(32)]), /PROGRAM_IDS_INVALID/);
  assert.throws(() => parseProgramIds(["1234"]), /PROGRAM_IDS_INVALID/);
});


test("stale websocket callbacks from an earlier connection cannot alter the active feed", () => {
  const timers = [];
  const { feed, socket } = setup({
    setTimeoutImpl: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimeoutImpl: () => {}
  });
  feed.start();
  const oldSocket = socket();
  oldSocket.open();
  oldSocket.close();
  assert.equal(timers.length, 1);
  timers[0].fn();
  const activeSocket = FakeWebSocket.instances[1];
  assert.ok(activeSocket);
  activeSocket.open();
  const before = feed.status().lastEventAt;
  oldSocket.open();
  oldSocket.message(notification("stale-socket-signature"));
  oldSocket.emit("error");
  oldSocket.close();
  assert.equal(feed.status().connected, true);
  assert.equal(feed.status().lastEventAt, before);
  assert.equal(feed.status().reconnectCount, 1);
  assert.equal(feed.status().metrics.counters.socket_errors || 0, 0);
  feed.stop();
});


test("feed cancels a queued local RPC pacing wait when stopped", async () => {
  let now = 0, calls = 0, releaseWait, signalWaitStarted;
  const waitGate = new Promise(resolve => { releaseWait = resolve; });
  const waitStarted = new Promise(resolve => { signalWaitStarted = resolve; });
  const { feed, socket } = setup({
    now: () => now,
    rpcRateLimitPerSecond: 1,
    rpcBurstCapacity: 1,
    waitImpl: async ms => { signalWaitStarted(); await waitGate; now += ms; },
    fetchImpl: async () => { calls++; return { ok: true, async json() { return { result: txFixture() }; } }; }
  });
  await feed.start(); socket().open();
  socket().message(notification("stop-rate-limit-one"));
  await tick(); await tick();
  socket().message(notification("stop-rate-limit-two"));
  await waitStarted;
  feed.stop();
  releaseWait();
  await tick(); await tick();
  assert.equal(calls, 1);
  assert.equal(feed.status().stopped, true);
});
