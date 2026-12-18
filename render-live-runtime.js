"use strict";

const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { startBot } = require("./bot");
const { RiskManager } = require("./risk-manager");
const { JupiterExecutor, createKeypairFromEnvironment } = require("./jupiter-executor");
const { JupiterTokenSafetyChecker } = require("./jupiter-token-safety");
const { scanTokens, discoverTokens, isValidSolanaAddress } = require("./scanner");
const { createRealtimeMarketEngine } = require("./realtime-market-engine");
const { startRealtimeWorker } = require("./realtime-worker");
const { LIVE_CONFIRMATION } = require("./jupiter-executor");
const { createBoundedTtlCache, safeErrorCode } = require("./runtime-hardening");

const DEFAULT_RISK_PATH = "/var/data/risk-state.json";
const DEFAULT_IMPORT_ID = "initial-main-ledger";

function createSerialQueue({ maxPending = 25 } = {}) {
  if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 1_000) {
    throw new Error("QUEUE_MAX_PENDING_INVALID");
  }
  let tail = Promise.resolve();
  let pending = 0;
  const keyedTasks = new Map();
  return {
    run(task, { key } = {}) {
      if (typeof task !== "function") return Promise.reject(new Error("QUEUE_TASK_REQUIRED"));
      if (key !== undefined && (typeof key !== "string" || !key.trim())) {
        return Promise.reject(new Error("QUEUE_TASK_KEY_INVALID"));
      }
      if (key && keyedTasks.has(key)) return keyedTasks.get(key);
      if (pending >= maxPending) return Promise.reject(new Error("QUEUE_CAPACITY_EXCEEDED"));
      pending += 1;
      const result = tail.then(task, task);
      const tracked = result.finally(() => {
        pending -= 1;
        if (key && keyedTasks.get(key) === tracked) keyedTasks.delete(key);
      });
      if (key) keyedTasks.set(key, tracked);
      tail = tracked.catch(() => {});
      return tracked;
    },
    idle() { return tail; },
    get pending() { return pending; },
    get maxPending() { return maxPending; },
    get queuedKeys() { return [...keyedTasks.keys()]; }
  };
}

function validateRenderRuntimeEnvironment(env = process.env) {
  if (!env || typeof env !== "object") throw new Error("RENDER_RUNTIME_ENV_INVALID");
  if (typeof env.SOLANA_RPC_URL !== "string" || !/^https:\/\//i.test(env.SOLANA_RPC_URL)) {
    throw new Error("SOLANA_RPC_URL_REQUIRED");
  }
  if (typeof env.SOLANA_RPC_WS_URL !== "string" || !/^wss:\/\//i.test(env.SOLANA_RPC_WS_URL)) {
    throw new Error("SOLANA_RPC_WS_URL_REQUIRED");
  }
  if (typeof env.EXPECTED_WALLET !== "string" || !env.EXPECTED_WALLET.trim()) {
    throw new Error("EXPECTED_WALLET_REQUIRED");
  }
  const riskPath = path.resolve(env.PREDATOR_X_RISK_STATE_PATH || DEFAULT_RISK_PATH);
  if (riskPath !== DEFAULT_RISK_PATH) {
    throw new Error("RENDER_PERSISTENT_RISK_PATH_REQUIRED");
  }
  const liveValue = env.PREDATOR_X_LIVE_TRADING_ENABLED;
  if (liveValue !== "true" && liveValue !== "false") {
    throw new Error("PREDATOR_X_LIVE_TRADING_ENABLED_MUST_BE_EXPLICIT");
  }
  const liveEnabled = liveValue === "true";
  if (liveEnabled) {
    if (env.PREDATOR_X_LIVE_CONFIRMATION !== LIVE_CONFIRMATION) {
      throw new Error("LIVE_AUTOMATION_CONFIRMATION_REQUIRED");
    }
    for (const key of ["BS58_PRIVATE_KEY", "JUPITER_API_KEY"]) {
      if (typeof env[key] !== "string" || !env[key].trim()) {
        throw new Error(key + "_REQUIRED_FOR_LIVE_TRADING");
      }
    }
  }
  return Object.freeze({ liveEnabled, riskPath, walletAddress: env.EXPECTED_WALLET.trim() });
}

async function seedPersistentRiskLedger({
  riskPath = DEFAULT_RISK_PATH,
  sourcePath = path.join(process.cwd(), "data", "risk-state.json"),
  markerPath = path.join(path.dirname(riskPath), ".risk-state-import.json"),
  importId = DEFAULT_IMPORT_ID
} = {}) {
  if (typeof importId !== "string" || !importId.trim()) {
    throw new Error("RENDER_RISK_LEDGER_IMPORT_ID_REQUIRED");
  }
  await fs.mkdir(path.dirname(riskPath), { recursive: true });
  let marker = null;
  try {
    marker = JSON.parse(await fs.readFile(markerPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("RENDER_RISK_LEDGER_IMPORT_MARKER_INVALID");
  }
  let targetExists = true;
  try { await fs.access(riskPath); }
  catch (error) {
    if (error.code === "ENOENT") targetExists = false;
    else throw error;
  }
  if (targetExists && marker?.importId === importId) {
    return Object.freeze({ status: "ALREADY_IMPORTED", importId });
  }
  if (targetExists && !marker) {
    throw new Error("RENDER_RISK_LEDGER_IMPORT_MARKER_MISSING");
  }

  const source = await fs.readFile(sourcePath, "utf8");
  let parsed;
  try { parsed = JSON.parse(source); }
  catch { throw new Error("RENDER_RISK_LEDGER_SOURCE_CORRUPT"); }
  if (!parsed || parsed.version !== 1 || !parsed.openPositions ||
      typeof parsed.openPositions !== "object" || Array.isArray(parsed.openPositions) ||
      !Array.isArray(parsed.pendingEntries)) {
    throw new Error("RENDER_RISK_LEDGER_SOURCE_INVALID");
  }

  const tempPath = riskPath + "." + randomUUID() + ".tmp";
  const markerTempPath = markerPath + "." + randomUUID() + ".tmp";
  const sourceHash = require("node:crypto").createHash("sha256").update(source).digest("hex");
  const nextMarker = {
    importId,
    sourceHash,
    importedAt: new Date().toISOString(),
    openPositions: Object.keys(parsed.openPositions).length,
    pendingEntries: parsed.pendingEntries.length
  };
  try {
    await fs.writeFile(tempPath, source, { flag: "wx", mode: 0o600 });
    await fs.rename(tempPath, riskPath);
    await fs.writeFile(markerTempPath, JSON.stringify(nextMarker, null, 2), {
      flag: "wx",
      mode: 0o600
    });
    await fs.rename(markerTempPath, markerPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    await fs.rm(markerTempPath, { force: true }).catch(() => {});
    throw error;
  }
  return Object.freeze({ status: "IMPORTED", ...nextMarker });
}

function createRealtimeHintScanner({
  mints = [],
  scan = scanTokens,
  discover = discoverTokens
} = {}) {
  if (typeof scan !== "function" || typeof discover !== "function" || !Array.isArray(mints)) {
    throw new Error("REALTIME_HINT_SCANNER_DEPENDENCIES_INVALID");
  }
  const hints = [...new Set(mints.filter(mint =>
    typeof mint === "string" && isValidSolanaAddress(mint.trim())
  ).map(mint => mint.trim()))];
  return () => scan({
    discover: async () => {
      const discovered = await discover();
      if (!Array.isArray(discovered)) throw new Error("DISCOVERY_TOKEN_COLLECTION_INVALID");
      const merged = discovered.slice();
      const known = new Set(merged.map(item => item?.address).filter(Boolean));
      for (const mint of hints) {
        if (!known.has(mint)) {
          merged.push({ address: mint, discoverySources: ["REALTIME_ONE_MINUTE_SIGNAL"] });
          known.add(mint);
        }
      }
      Object.defineProperties(merged, {
        discoveryCoverage: { value: discovered.discoveryCoverage || null, enumerable: false },
        discoveryDiagnostics: {
          value: Array.isArray(discovered.discoveryDiagnostics) ? discovered.discoveryDiagnostics : [],
          enumerable: false
        }
      });
      return merged;
    }
  });
}

function boundedInterval(value, fallback, minimum, maximum, name) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(name + "_INVALID");
  }
  return parsed;
}

function startRenderLiveRuntime({
  env = process.env,
  riskManager = new RiskManager(),
  executor = new JupiterExecutor(),
  mintSafetyChecker = new JupiterTokenSafetyChecker(),
  botRunner = startBot,
  realtimeWorkerFactory = startRealtimeWorker,
  scan = scanTokens,
  discover = discoverTokens,
  ledgerSeeder = seedPersistentRiskLedger,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  maxQueuedCycles = 25,
  maxQueuedSignalMints = 250,
  maxSignalAgeMs = 120_000,
  maxSignalFutureSkewMs = 30_000,
  now = () => Date.now()
} = {}) {
  if (typeof botRunner !== "function" || typeof realtimeWorkerFactory !== "function" ||
      typeof ledgerSeeder !== "function" || typeof setIntervalImpl !== "function" ||
      typeof clearIntervalImpl !== "function" || typeof now !== "function" ||
      !Number.isInteger(maxQueuedSignalMints) || maxQueuedSignalMints < 1 || maxQueuedSignalMints > 5_000 ||
      !Number.isFinite(maxSignalAgeMs) || maxSignalAgeMs < 1 || maxSignalAgeMs > 10 * 60_000 ||
      !Number.isFinite(maxSignalFutureSkewMs) || maxSignalFutureSkewMs < 0 || maxSignalFutureSkewMs > 5 * 60_000) {
    throw new Error("RENDER_RUNTIME_DEPENDENCIES_INVALID");
  }
  const config = validateRenderRuntimeEnvironment(env);
  const scanIntervalMs = boundedInterval(env.PREDATOR_X_RENDER_SCAN_INTERVAL_MS,
    60_000, 30_000, 600_000, "RENDER_SCAN_INTERVAL");
  const monitorIntervalMs = boundedInterval(env.PREDATOR_X_RENDER_MONITOR_INTERVAL_MS,
    20_000, 5_000, 120_000, "RENDER_MONITOR_INTERVAL");
  const queue = createSerialQueue({ maxPending: maxQueuedCycles });
  const lastSignalScanAt = createBoundedTtlCache({ maxEntries: 10_000, ttlMs: 60 * 60_000, now });
  const queuedSignalMints = new Set();
  const activeSignalMints = new Set();
  const hintDiagnostics = { droppedCapacity: 0, droppedQueueOverload: 0, droppedStaleOrFuture: 0, accepted: 0 };
  let signalDrainScheduled = false;
  let worker = null;
  let scanTimer = null;
  let monitorTimer = null;
  let started = false;
  let stopped = false;
  let lastCycleAt = null;
  let lastCycleError = null;

  async function runCycle({ signalMints = [], monitorOnly = false } = {}) {
    if (stopped) return { skipped: true, reason: "RUNTIME_STOPPING" };
    const scanner = createRealtimeHintScanner({ mints: signalMints, scan, discover });
    const result = await botRunner({
      riskManager,
      executor,
      mintSafetyChecker,
      scanner,
      reportPath: path.join(config.riskPath === DEFAULT_RISK_PATH ? "/var/data" : path.dirname(config.riskPath),
        "latest-run-report.json"),
      positionMonitorOnly: monitorOnly,
      ...(worker?.marketMomentumProvider ? { marketMomentumProvider: worker.marketMomentumProvider } : {})
    });
    lastCycleAt = new Date().toISOString();
    lastCycleError = null;
    return result;
  }

  function enqueue(task, label) {
    return queue.run(async () => {
      try {
        return await task();
      } catch (error) {
        lastCycleError = String(error?.message || error).slice(0, 200);
        console.error("PREDATOR X RENDER " + label + " FAILED:", lastCycleError);
        throw error;
      }
    }, ["SCHEDULED_SCAN", "POSITION_MONITOR"].includes(label) ? { key: label } : {});
  }

  async function onSignal(signal) {
    if (stopped || !signal || signal.eligible !== true ||
        typeof signal.mint !== "string" || !isValidSolanaAddress(signal.mint)) return false;
    const observedAt = now();
    const sourceObservedAt = signal.observedAt;
    if (!Number.isFinite(observedAt) || !Number.isFinite(sourceObservedAt) || sourceObservedAt <= 0) return false;
    const signalAgeMs = observedAt - sourceObservedAt;
    if (signalAgeMs > maxSignalAgeMs || signalAgeMs < -maxSignalFutureSkewMs) {
      hintDiagnostics.droppedStaleOrFuture += 1;
      return false;
    }
    const previous = lastSignalScanAt.get(signal.mint);
    if (previous !== undefined && observedAt - previous < 45_000) return false;
    if (!queuedSignalMints.has(signal.mint) && !activeSignalMints.has(signal.mint) &&
        queuedSignalMints.size + activeSignalMints.size >= maxQueuedSignalMints) {
      hintDiagnostics.droppedCapacity += 1;
      return false;
    }
    lastSignalScanAt.set(signal.mint, observedAt);
    queuedSignalMints.add(signal.mint);
    hintDiagnostics.accepted += 1;
    if (signalDrainScheduled) return true;
    signalDrainScheduled = true;
    return enqueue(async () => {
      const mints = [...queuedSignalMints];
      queuedSignalMints.clear();
      for (const mint of mints) activeSignalMints.add(mint);
      signalDrainScheduled = false;
      console.log("PREDATOR X REALTIME DISCOVERY HINTS QUEUED FOR FULL SCANNER:", mints);
      try {
        return await runCycle({ signalMints: mints });
      } catch (error) {
        for (const mint of mints) lastSignalScanAt.delete(mint);
        throw error;
      } finally {
        for (const mint of mints) activeSignalMints.delete(mint);
      }
    }, "SIGNAL_SCAN").catch(error => {
      signalDrainScheduled = false;
      hintDiagnostics.droppedQueueOverload += queuedSignalMints.size;
      for (const mint of queuedSignalMints) lastSignalScanAt.delete(mint);
      queuedSignalMints.clear();
      lastCycleError = String(error?.message || error).slice(0, 200);
      return false;
    });
  }

  async function start() {
    if (started) return status();
    if (stopped) throw new Error("RENDER_RUNTIME_ALREADY_STOPPED");
    // Validate the signing key against the configured wallet before allowing
    // any live scan, buy, or sell path to start.
    if (config.liveEnabled) createKeypairFromEnvironment(env);
    // Import the existing GitHub ledger before any monitoring or execution.
    // A changed import ID is an explicit one-time cutover refresh from the
    // repository snapshot; unchanged IDs never overwrite Render's live ledger.
    const ledgerImport = await ledgerSeeder({
      riskPath: config.riskPath,
      importId: env.PREDATOR_X_RENDER_RISK_STATE_IMPORT_ID || DEFAULT_IMPORT_ID
    });
    if (stopped) return status();
    console.log("PREDATOR X RENDER RISK LEDGER IMPORT:", JSON.stringify(ledgerImport));
    // Reconcile pending entries and run the standard scanner/preflight/execution
    // path before accepting real-time signals.
    await enqueue(() => runCycle(), "STARTUP_RECONCILIATION_AND_SCAN");
    if (stopped) return status();
    worker = realtimeWorkerFactory({
      engine: createRealtimeMarketEngine(),
      onSignal,
      onStatus: statusEvent => console.log("PREDATOR X RENDER FEED:", JSON.stringify(statusEvent))
    });
    if (!worker || typeof worker.start !== "function" || typeof worker.stop !== "function") {
      throw new Error("RENDER_REALTIME_WORKER_INVALID");
    }
    await worker.start();
    if (stopped) {
      await Promise.resolve(worker.stop()).catch(() => {});
      return status();
    }
    scanTimer = setIntervalImpl(() => {
      if (!stopped) enqueue(() => runCycle(), "SCHEDULED_SCAN").catch(() => {});
    }, scanIntervalMs);
    monitorTimer = setIntervalImpl(() => {
      if (!stopped) enqueue(() => runCycle({ monitorOnly: true }), "POSITION_MONITOR").catch(() => {});
    }, monitorIntervalMs);
    started = true;
    console.log("PREDATOR X RENDER RUNTIME STARTED:", JSON.stringify({
      liveTradingEnabled: config.liveEnabled,
      riskLedger: config.riskPath,
      scanIntervalMs,
      monitorIntervalMs,
      singleProcessQueue: true
    }));
    return status();
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (scanTimer !== null) clearIntervalImpl(scanTimer);
    if (monitorTimer !== null) clearIntervalImpl(monitorTimer);
    if (worker) await Promise.resolve(worker.stop()).catch(error =>
      console.error("PREDATOR X FEED SHUTDOWN ERROR:", String(error?.message || error)));
    await queue.idle();
  }

  function status() {
    return Object.freeze({
      started,
      stopped,
      liveTradingEnabled: config.liveEnabled,
      riskLedger: config.riskPath,
      feed: worker?.status?.() || null,
      queuedTasks: queue.pending,
      realtimeHints: Object.freeze({ queued: queuedSignalMints.size + activeSignalMints.size, maxQueued: maxQueuedSignalMints,
        recentMintCacheSize: lastSignalScanAt.size, ...hintDiagnostics }),
      lastCycleAt,
      lastCycleError
    });
  }

  return { start, stop, status, enqueueSignal: onSignal };
}

if (require.main === module) {
  const runtime = startRenderLiveRuntime();
  runtime.start().then(() => {
    let shuttingDown = false;
    const shutdown = async signal => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log("PREDATOR X RENDER SHUTDOWN:", signal);
      await runtime.stop();
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  }).catch(error => {
    console.error("PREDATOR X RENDER STARTUP FAILED:", safeErrorCode(error, "RENDER_STARTUP_FAILED", 240));
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_RISK_PATH,
  DEFAULT_IMPORT_ID,
  createSerialQueue,
  seedPersistentRiskLedger,
  validateRenderRuntimeEnvironment,
  createRealtimeHintScanner,
  startRenderLiveRuntime
};
