"use strict";

const test = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const {
  DEFAULT_RISK_PATH,
  seedPersistentRiskLedger,
  createSerialQueue,
  validateRenderRuntimeEnvironment,
  createRealtimeHintScanner,
  startRenderLiveRuntime
} = require("../render-live-runtime");

const MINT = "So11111111111111111111111111111111111111112";

function baseEnv(overrides = {}) {
  return {
    SOLANA_RPC_URL: "https://rpc.example.test",
    SOLANA_RPC_WS_URL: "wss://rpc.example.test",
    EXPECTED_WALLET: "11111111111111111111111111111111",
    PREDATOR_X_RISK_STATE_PATH: DEFAULT_RISK_PATH,
    PREDATOR_X_LIVE_TRADING_ENABLED: "false",
    ...overrides
  };
}

test("persistent Render ledger imports once and only refreshes when the import ID changes", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-render-ledger-"));
  const riskPath = path.join(directory, "risk-state.json");
  const sourcePath = path.join(directory, "source-risk-state.json");
  const markerPath = path.join(directory, ".risk-state-import.json");
  try {
    const first = { version: 1, openPositions: { A: { mint: "A" } }, pendingEntries: [] };
    await fs.writeFile(sourcePath, JSON.stringify(first));
    const imported = await seedPersistentRiskLedger({
      riskPath, sourcePath, markerPath, importId: "staging-snapshot"
    });
    assert.equal(imported.status, "IMPORTED");
    assert.equal(imported.openPositions, 1);

    const changedSource = { version: 1, openPositions: { B: { mint: "B" } }, pendingEntries: [] };
    await fs.writeFile(sourcePath, JSON.stringify(changedSource));
    const skipped = await seedPersistentRiskLedger({
      riskPath, sourcePath, markerPath, importId: "staging-snapshot"
    });
    assert.equal(skipped.status, "ALREADY_IMPORTED");
    assert.deepEqual(JSON.parse(await fs.readFile(riskPath, "utf8")).openPositions, first.openPositions);

    const refreshed = await seedPersistentRiskLedger({
      riskPath, sourcePath, markerPath, importId: "final-cutover-snapshot"
    });
    assert.equal(refreshed.status, "IMPORTED");
    assert.deepEqual(JSON.parse(await fs.readFile(riskPath, "utf8")).openPositions, changedSource.openPositions);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("Render runtime environment requires explicit live mode and persistent disk path", () => {
  const config = validateRenderRuntimeEnvironment(baseEnv());
  assert.equal(config.liveEnabled, false);
  assert.equal(config.riskPath, DEFAULT_RISK_PATH);
  assert.throws(() => validateRenderRuntimeEnvironment(baseEnv({
    PREDATOR_X_RISK_STATE_PATH: "/tmp/risk-state.json"
  })), /RENDER_PERSISTENT_RISK_PATH_REQUIRED/);
  assert.throws(() => validateRenderRuntimeEnvironment(baseEnv({
    PREDATOR_X_LIVE_TRADING_ENABLED: "yes"
  })), /MUST_BE_EXPLICIT/);
});

test("live Render mode requires the explicit confirmation and signing credentials", () => {
  assert.throws(() => validateRenderRuntimeEnvironment(baseEnv({
    PREDATOR_X_LIVE_TRADING_ENABLED: "true"
  })), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/);
  assert.throws(() => validateRenderRuntimeEnvironment(baseEnv({
    PREDATOR_X_LIVE_TRADING_ENABLED: "true",
    PREDATOR_X_LIVE_CONFIRMATION: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK",
    BS58_PRIVATE_KEY: "configured"
  })), /JUPITER_API_KEY_REQUIRED/);
  const config = validateRenderRuntimeEnvironment(baseEnv({
    PREDATOR_X_LIVE_TRADING_ENABLED: "true",
    PREDATOR_X_LIVE_CONFIRMATION: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK",
    BS58_PRIVATE_KEY: "configured",
    JUPITER_API_KEY: "configured"
  }));
  assert.equal(config.liveEnabled, true);
});

test("live startup validates the configured signing key before importing or trading", async () => {
  let ledgerImported = false;
  const runtime = startRenderLiveRuntime({
    env: baseEnv({
      PREDATOR_X_LIVE_TRADING_ENABLED: "true",
      PREDATOR_X_LIVE_CONFIRMATION: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK",
      BS58_PRIVATE_KEY: "not-a-valid-key",
      JUPITER_API_KEY: "configured"
    }),
    riskManager: {},
    executor: {},
    mintSafetyChecker: {},
    ledgerSeeder: async () => { ledgerImported = true; },
    botRunner: async () => ({})
  });
  await assert.rejects(runtime.start());
  assert.equal(ledgerImported, false);
});

test("realtime discovery hints enter the standard scanner discovery list without bypassing it", async () => {
  const original = [{ address: "11111111111111111111111111111111", discoverySources: ["BASE_FEED"] }];
  Object.defineProperty(original, "discoveryCoverage", { value: { complete: true } });
  let scannerOptions;
  const scanner = createRealtimeHintScanner({
    mints: [MINT, MINT, "not-a-mint"],
    discover: async () => original,
    scan: async options => {
      scannerOptions = options;
      return options.discover();
    }
  });
  const result = await scanner();
  assert.equal(result.length, 2);
  assert.equal(result[1].address, MINT);
  assert.deepEqual(result[1].discoverySources, ["REALTIME_ONE_MINUTE_SIGNAL"]);
  assert.deepEqual(result.discoveryCoverage, { complete: true });
  assert.equal(typeof scannerOptions.discover, "function");
});

test("serial queue never runs two trading tasks concurrently", async () => {
  const queue = createSerialQueue();
  let active = 0;
  let maximum = 0;
  const task = async value => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return value;
  };
  const results = await Promise.all([
    queue.run(() => task("a")),
    queue.run(() => task("b")),
    queue.run(() => task("c"))
  ]);
  assert.deepEqual(results, ["a", "b", "c"]);
  assert.equal(maximum, 1);
  await queue.idle();
  assert.equal(queue.pending, 0);
});

test("Render runtime starts with reconciliation, serializes a signal scan, and stops cleanly", async () => {
  const calls = [];
  let signalHandler;
  let stoppedWorker = false;
  const runtime = startRenderLiveRuntime({
    env: baseEnv(),
    riskManager: {},
    executor: {},
    mintSafetyChecker: {},
    botRunner: async options => {
      calls.push(options);
      return { liveExecution: { submitted: 0 } };
    },
    realtimeWorkerFactory: options => {
      signalHandler = options.onSignal;
      return {
        start: async () => {},
        stop: async () => { stoppedWorker = true; },
        status: () => ({ connected: true })
      };
    },
    scan: async options => options.discover(),
    discover: async () => [],
    ledgerSeeder: async () => ({ status: "IMPORTED", openPositions: 0 }),
    setIntervalImpl: () => ({ timer: true }),
    clearIntervalImpl: () => {}
  });

  await runtime.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].positionMonitorOnly, false);
  await signalHandler({ eligible: true, mint: MINT, sourceSignature: "test-signature", observedAt: Date.now() });
  assert.equal(calls.length, 2);
  const hinted = await calls[1].scanner();
  assert.equal(hinted[0].address, MINT);
  assert.equal(runtime.status().started, true);
  await runtime.stop();
  assert.equal(stoppedWorker, true);
  assert.equal(runtime.status().stopped, true);
});


test("serial queue coalesces duplicate keyed work", async () => {
  const queue = createSerialQueue();
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = queue.run(async () => { calls++; await gate; return "done"; }, { key: "monitor" });
  const second = queue.run(async () => { calls++; return "duplicate"; }, { key: "monitor" });
  assert.equal(queue.pending, 1);
  assert.equal(first, second);
  release();
  assert.equal(await first, "done");
  assert.equal(calls, 1);
  assert.deepEqual(queue.queuedKeys, []);
});

test("serial queue rejects overload instead of growing without bound", async () => {
  const queue = createSerialQueue({ maxPending: 1 });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = queue.run(() => gate);
  await assert.rejects(queue.run(async () => "overflow"), /QUEUE_CAPACITY_EXCEEDED/);
  release();
  await first;
  assert.equal(queue.pending, 0);
});

test("serial queue validates queue capacity and task keys", async () => {
  assert.throws(() => createSerialQueue({ maxPending: 0 }), /QUEUE_MAX_PENDING_INVALID/);
  const queue = createSerialQueue();
  await assert.rejects(queue.run(async () => {}, { key: " " }), /QUEUE_TASK_KEY_INVALID/);
});


test("realtime hint deduplication and queued-mint memory remain bounded", async () => {
  const calls = [];
  let signalHandler;
  const runtime = startRenderLiveRuntime({
    env: baseEnv(), maxQueuedSignalMints: 2,
    riskManager: {}, executor: {}, mintSafetyChecker: {},
    botRunner: async options => { calls.push(options); return {}; },
    realtimeWorkerFactory: options => {
      signalHandler = options.onSignal;
      return { start: async () => {}, stop: async () => {}, status: () => ({ connected: true }) };
    },
    discover: async () => [], scan: async options => options.discover(),
    ledgerSeeder: async () => ({ status: "IMPORTED" }),
    setIntervalImpl: () => ({}), clearIntervalImpl: () => {}
  });
  await runtime.start();
  const second = "11111111111111111111111111111111";
  const third = "Vote111111111111111111111111111111111111111";
  const firstHint = signalHandler({ eligible: true, mint: MINT, observedAt: Date.now() });
  const secondHint = signalHandler({ eligible: true, mint: second, observedAt: Date.now() });
  const rejected = await signalHandler({ eligible: true, mint: third, observedAt: Date.now() });
  assert.equal(rejected, false);
  assert.equal(runtime.status().realtimeHints.queued, 2);
  assert.equal(runtime.status().realtimeHints.droppedCapacity, 1);
  await Promise.all([firstHint, secondHint]);
  assert.equal(calls.length, 2);
  await runtime.stop();
});

test("signal queue recovers after queue overload instead of remaining permanently scheduled", async () => {
  const calls = [];
  const timers = [];
  let signalHandler;
  let release;
  let blocked = false;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = startRenderLiveRuntime({
    env: baseEnv(), maxQueuedCycles: 1,
    riskManager: {}, executor: {}, mintSafetyChecker: {},
    botRunner: async options => {
      calls.push(options);
      if (blocked) await gate;
      return {};
    },
    realtimeWorkerFactory: options => {
      signalHandler = options.onSignal;
      return { start: async () => {}, stop: async () => {}, status: () => ({ connected: true }) };
    },
    discover: async () => [], scan: async options => options.discover(),
    ledgerSeeder: async () => ({ status: "IMPORTED" }),
    setIntervalImpl: callback => { timers.push(callback); return callback; },
    clearIntervalImpl: () => {}
  });
  await runtime.start();
  blocked = true;
  timers[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  const rejected = await signalHandler({ eligible: true, mint: MINT, observedAt: Date.now() });
  assert.equal(rejected, false);
  release();
  await new Promise(resolve => setImmediate(resolve));
  await signalHandler({ eligible: true, mint: MINT, observedAt: Date.now() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 3);
  assert.equal(runtime.status().realtimeHints.droppedQueueOverload, 1);
  await runtime.stop();
});

test("Render runtime validates realtime hint capacity and injected clock", () => {
  assert.throws(() => startRenderLiveRuntime({ env: baseEnv(), maxQueuedSignalMints: 0 }), /DEPENDENCIES_INVALID/);
  assert.throws(() => startRenderLiveRuntime({ env: baseEnv(), now: null }), /DEPENDENCIES_INVALID/);
});


test("Render runtime rejects stale and future-dated realtime signals", async () => {
  let signalHandler;
  const runtime = startRenderLiveRuntime({
    env: baseEnv(), maxSignalAgeMs: 1_000, maxSignalFutureSkewMs: 100,
    riskManager: {}, executor: {}, mintSafetyChecker: {},
    botRunner: async () => ({}),
    realtimeWorkerFactory: options => {
      signalHandler = options.onSignal;
      return { start: async () => {}, stop: async () => {}, status: () => ({ connected: true }) };
    },
    scan: async options => options.discover(), discover: async () => [],
    ledgerSeeder: async () => ({ status: "IMPORTED" }),
    setIntervalImpl: () => ({}), clearIntervalImpl: () => {}
  });
  await runtime.start();
  const stale = await signalHandler({ eligible: true, mint: MINT, observedAt: Date.now() - 2_000 });
  const future = await signalHandler({ eligible: true, mint: MINT, observedAt: Date.now() + 2_000 });
  const missingTimestamp = await signalHandler({ eligible: true, mint: MINT });
  assert.equal(stale, false);
  assert.equal(future, false);
  assert.equal(missingTimestamp, false);
  assert.equal(runtime.status().realtimeHints.queued, 0);
  assert.equal(runtime.status().realtimeHints.droppedStaleOrFuture, 2);
  await runtime.stop();
});


test("Render runtime does not start workers or timers after stop during ledger import", async () => {
  let releaseImport;
  const importGate = new Promise(resolve => { releaseImport = resolve; });
  let workerCreated = false, intervalCount = 0;
  const runtime = startRenderLiveRuntime({
    env: baseEnv(),
    riskManager: {}, executor: {}, mintSafetyChecker: {},
    botRunner: async () => ({}),
    realtimeWorkerFactory: () => {
      workerCreated = true;
      return { start: async () => {}, stop: async () => {}, status: () => ({ connected: true }) };
    },
    discover: async () => [], scan: async options => options.discover(),
    ledgerSeeder: async () => { await importGate; return { status: "IMPORTED" }; },
    setIntervalImpl: () => { intervalCount++; return {}; },
    clearIntervalImpl: () => {}
  });
  const starting = runtime.start();
  await new Promise(resolve => setImmediate(resolve));
  await runtime.stop();
  releaseImport();
  await starting;
  assert.equal(workerCreated, false);
  assert.equal(intervalCount, 0);
  assert.equal(runtime.status().stopped, true);
  assert.equal(runtime.status().started, false);
});
