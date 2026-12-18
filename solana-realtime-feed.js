"use strict";

const { createRollingMetrics, safeErrorCode, createTokenBucketRateLimiter } = require("./runtime-hardening");

const DEFAULT_PROGRAM_IDS = Object.freeze([
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
]);
const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
]);

function parseProgramIds(value = process.env.PREDATOR_X_STREAM_PROGRAM_IDS) {
  const ids = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : DEFAULT_PROGRAM_IDS;
  if (!Array.isArray(ids) || ids.length > 20) throw new Error("REALTIME_STREAM_PROGRAM_IDS_INVALID");
  const normalized = [...new Set(ids.map(id => String(id).trim()).filter(Boolean))];
  if (!normalized.length || normalized.some(id => !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id))) {
    throw new Error("REALTIME_STREAM_PROGRAM_IDS_INVALID");
  }
  return normalized;
}

function decodeSwapTransaction(transaction, { signature, observedAt = Date.now(), solUsd = null } = {}) {
  const meta = transaction?.meta;
  const message = transaction?.transaction?.message;
  if (!meta || !message || meta.err) return [];
  const keys = (message.accountKeys || []).map(key =>
    typeof key === "string" ? key : key?.pubkey?.toString?.() || String(key?.pubkey || ""));
  const pre = Array.isArray(meta.preTokenBalances) ? meta.preTokenBalances : [];
  const post = Array.isArray(meta.postTokenBalances) ? meta.postTokenBalances : [];
  const balances = new Map();
  for (const item of [...pre, ...post]) {
    const key = String(item.accountIndex) + ":" + String(item.mint) + ":" + String(item.owner || "");
    if (!balances.has(key)) balances.set(key, { mint: item.mint, owner: item.owner || null, before: 0, after: 0, decimals: item.uiTokenAmount?.decimals ?? 0 });
  }
  for (const item of pre) {
    const row = balances.get(String(item.accountIndex) + ":" + String(item.mint) + ":" + String(item.owner || ""));
    row.before = Number(item.uiTokenAmount?.uiAmountString ?? item.uiTokenAmount?.uiAmount ?? 0);
  }
  for (const item of post) {
    const row = balances.get(String(item.accountIndex) + ":" + String(item.mint) + ":" + String(item.owner || ""));
    row.after = Number(item.uiTokenAmount?.uiAmountString ?? item.uiTokenAmount?.uiAmount ?? 0);
  }
  const byOwner = new Map();
  for (const row of balances.values()) {
    if (!row.owner || !Number.isFinite(row.before) || !Number.isFinite(row.after)) continue;
    const delta = row.after - row.before;
    if (!delta) continue;
    const group = byOwner.get(row.owner) || [];
    group.push({ ...row, delta });
    byOwner.set(row.owner, group);
  }
  const events = [];
  const preBalances = Array.isArray(meta.preBalances) ? meta.preBalances : [];
  const postBalances = Array.isArray(meta.postBalances) ? meta.postBalances : [];
  const feePayer = keys[0] || null;
  const ownerEntries = [...byOwner.entries()].sort(([left], [right]) =>
    Number(right === feePayer) - Number(left === feePayer));
  for (const [owner, rows] of ownerEntries) {
    const byMint = new Map();
    for (const row of rows) {
      const aggregate = byMint.get(row.mint) || { ...row, delta: 0 };
      aggregate.delta += row.delta;
      byMint.set(row.mint, aggregate);
    }
    const ownerRows = [...byMint.values()].filter(row => row.delta !== 0);
    const quoteRows = ownerRows.filter(row => QUOTE_MINTS.has(row.mint));
    const tokenRows = ownerRows.filter(row => !QUOTE_MINTS.has(row.mint));
    if (tokenRows.length !== 1 || quoteRows.length > 1) continue;
    const token = tokenRows[0];
    let quoteUsd = 0;
    let quoteDelta = null;
    if (quoteRows.length === 1 && quoteRows[0].mint !== "So11111111111111111111111111111111111111112") {
      quoteDelta = quoteRows[0].delta;
      quoteUsd = Math.abs(quoteDelta);
    } else if (quoteRows.length === 1 && Number.isFinite(solUsd) && solUsd > 0) {
      quoteDelta = quoteRows[0].delta;
      quoteUsd = Math.abs(quoteDelta) * solUsd;
    } else if (quoteRows.length === 0 && Number.isFinite(solUsd) && solUsd > 0) {
      const ownerIndex = keys.indexOf(owner);
      if (ownerIndex < 0 || !Number.isFinite(preBalances[ownerIndex]) || !Number.isFinite(postBalances[ownerIndex])) continue;
      quoteDelta = (postBalances[ownerIndex] - preBalances[ownerIndex]) / 1_000_000_000;
      if (owner === feePayer && Number.isFinite(meta.fee)) quoteDelta += meta.fee / 1_000_000_000;
      quoteUsd = Math.abs(quoteDelta) * solUsd;
    } else {
      continue;
    }
    // A swap must move token and quote balances in opposite directions.
    // Same-direction transfers are not treated as buys or sells.
    if (!Number.isFinite(quoteDelta) || quoteDelta === 0 || token.delta * quoteDelta >= 0) continue;
    const tokenAmount = Math.abs(token.delta);
    const priceUsd = tokenAmount > 0 ? quoteUsd / tokenAmount : 0;
    if (!(priceUsd > 0) || !Number.isFinite(priceUsd)) continue;
    events.push({
      signature, mint: token.mint, owner,
      side: token.delta > 0 ? "BUY" : "SELL",
      priceUsd, volumeUsd: quoteUsd, timestamp: observedAt,
      source: "SOLANA_TRANSACTION_BALANCE_DELTAS"
    });
  }
  return events;
}


function createSolanaRealtimeFeed({
  wsUrl = process.env.SOLANA_RPC_WS_URL,
  rpcUrl = process.env.SOLANA_RPC_URL,
  programIds = parseProgramIds(),
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = globalThis.fetch,
  solUsdProvider = async () => null,
  onTrade = async () => {},
  onPoolActivity = async () => {},
  onStatus = () => {},
  reconnectDelayMs = 1_000,
  maxReconnectDelayMs = 30_000,
  requestTimeoutMs = 8_000,
  maxConcurrentEvents = 4,
  maxQueuedEvents = 500,
  maxSeenSignatures = 20_000,
  solUsdCacheMs = 15_000,
  rpcRateLimitPerSecond = 10,
  rpcBurstCapacity = 20,
  maxRpcWaitMs = 60_000,
  waitImpl = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(new Error("REALTIME_FEED_STOPPED")); };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }),
  now = () => Date.now(),
  random = Math.random,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout
} = {}) {
  if (typeof wsUrl !== "string" || !/^wss:\/\//i.test(wsUrl)) throw new Error("SOLANA_RPC_WS_URL_REQUIRED");
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) throw new Error("SOLANA_RPC_URL_REQUIRED");
  if (typeof WebSocketImpl !== "function" || typeof fetchImpl !== "function") throw new Error("REALTIME_STREAM_RUNTIME_UNAVAILABLE");
  if (typeof onTrade !== "function" || typeof onPoolActivity !== "function" || typeof onStatus !== "function" ||
      typeof solUsdProvider !== "function" || typeof now !== "function" || typeof random !== "function" ||
      typeof setTimeoutImpl !== "function" || typeof clearTimeoutImpl !== "function") {
    throw new Error("REALTIME_STREAM_CALLBACK_REQUIRED");
  }
  if (!Number.isInteger(reconnectDelayMs) || reconnectDelayMs < 100 || reconnectDelayMs > 60_000 ||
      !Number.isInteger(maxReconnectDelayMs) || maxReconnectDelayMs < reconnectDelayMs || maxReconnectDelayMs > 300_000 ||
      !Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 60_000 ||
      !Number.isInteger(maxConcurrentEvents) || maxConcurrentEvents < 1 || maxConcurrentEvents > 32 ||
      !Number.isInteger(maxQueuedEvents) || maxQueuedEvents < 1 || maxQueuedEvents > 10_000 ||
      !Number.isInteger(maxSeenSignatures) || maxSeenSignatures < 1 || maxSeenSignatures > 1_000_000 ||
      !Number.isFinite(solUsdCacheMs) || solUsdCacheMs < 0 ||
      !Number.isFinite(rpcRateLimitPerSecond) || rpcRateLimitPerSecond <= 0 ||
      !Number.isFinite(rpcBurstCapacity) || rpcBurstCapacity < 1 ||
      !Number.isFinite(maxRpcWaitMs) || maxRpcWaitMs < 1 || maxRpcWaitMs > 120_000 ||
      typeof waitImpl !== "function") {
    throw new Error("REALTIME_STREAM_OPTIONS_INVALID");
  }

  const normalizedProgramIds = parseProgramIds(programIds);
  let socket = null, stopped = false, started = false, reconnectTimer = null;
  let reconnectDelay = reconnectDelayMs, reconnectCount = 0, rpcId = 0, heartbeatAt = now(), connectionGeneration = 0;
  let cachedSolUsd = null, cachedSolUsdAt = 0;
  const subscriptions = new Map(), pending = new Map(), seenSignatures = new Set();
  const pendingSignatures = new Set(), activeControllers = new Set(), rpcWaitControllers = new Set();
  const eventQueue = [];
  let activeEvents = 0;
  const metrics = createRollingMetrics({ now });
  const rpcRateLimiter = createTokenBucketRateLimiter({
    capacity: rpcBurstCapacity, refillPerSecond: rpcRateLimitPerSecond, now
  });

  async function notifyStatus(status) {
    try { await onStatus(status); }
    catch { metrics.increment("status_callback_failures"); }
  }

  async function acquireRpcToken() {
    let waitedMs = 0;
    while (!rpcRateLimiter.tryTake()) {
      if (stopped) throw new Error("REALTIME_FEED_STOPPED");
      const waitMs = rpcRateLimiter.timeUntilAvailable();
      if (!Number.isFinite(waitMs) || waitMs < 0 || waitedMs + waitMs > maxRpcWaitMs) {
        metrics.increment("rpc_requests_rate_limited_locally");
        throw new Error("REALTIME_RPC_RATE_LIMIT_WAIT_EXCEEDED");
      }
      metrics.increment("rpc_rate_limit_waits");
      const delay = Math.max(1, waitMs);
      const waitController = new AbortController();
      rpcWaitControllers.add(waitController);
      try {
        await Promise.race([
          waitImpl(delay, waitController.signal),
          new Promise((resolve, reject) => waitController.signal.addEventListener(
            "abort", () => reject(new Error("REALTIME_FEED_STOPPED")), { once: true }
          ))
        ]);
      } finally {
        rpcWaitControllers.delete(waitController);
      }
      waitedMs += delay;
    }
  }

  async function fetchTransaction(signature) {
    await acquireRpcToken();
    const controller = new AbortController();
    activeControllers.add(controller);
    const timeout = setTimeoutImpl(() => controller.abort(), requestTimeoutMs);
    const startedAt = now();
    try {
      const response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "getTransaction",
          params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }),
        signal: controller.signal
      });
      if (!response || response.ok !== true || typeof response.json !== "function") {
        throw new Error("REALTIME_TRANSACTION_HTTP_" + (response?.status || "INVALID"));
      }
      const payload = await response.json();
      if (payload?.error) throw new Error("REALTIME_TRANSACTION_RPC_" + (payload.error.code || "ERROR"));
      metrics.increment("transaction_fetches_succeeded");
      metrics.observe("transaction_fetch_duration_ms", Math.max(0, now() - startedAt));
      return payload?.result || null;
    } catch (error) {
      metrics.increment("transaction_fetches_failed");
      throw new Error(safeErrorCode(error, "REALTIME_TRANSACTION_FETCH_FAILED"));
    } finally {
      clearTimeoutImpl(timeout);
      activeControllers.delete(controller);
    }
  }

  async function getSolUsd() {
    if (cachedSolUsd !== null && now() - cachedSolUsdAt < solUsdCacheMs) {
      metrics.increment("sol_usd_cache_hits");
      return cachedSolUsd;
    }
    try {
      const value = await solUsdProvider();
      cachedSolUsd = Number.isFinite(value) && value > 0 ? value : null;
      cachedSolUsdAt = now();
      return cachedSolUsd;
    } catch {
      metrics.increment("sol_usd_provider_failures");
      return null;
    }
  }

  async function handleNotification(message) {
    const result = message?.params?.result?.value;
    const signature = result?.signature;
    if (typeof signature !== "string" || !signature || result.err) {
      metrics.increment("notifications_without_successful_signature");
      return;
    }
    const logs = Array.isArray(result.logs) ? result.logs.slice(0, 100) : [];
    const poolLike = logs.some(line => typeof line === "string" && /initialize|create.*pool|initialize.*pool/i.test(line));
    const tx = await fetchTransaction(signature);
    if (stopped) return;
    if (poolLike) {
      const observedMints = [...new Set((tx?.meta?.postTokenBalances || [])
        .map(item => item?.mint).filter(mint => typeof mint === "string" && !QUOTE_MINTS.has(mint)))].slice(0, 32);
      try {
        await onPoolActivity({ signature, programId: subscriptions.get(message.params.subscription) || null,
          tokenMints: observedMints, logs, observedAt: now(),
          status: observedMints.length ? "POOL_ACTIVITY_MINTS_OBSERVED_UNVERIFIED" : "POOL_ACTIVITY_UNVERIFIED" });
        metrics.increment("pool_activity_events");
      } catch { metrics.increment("pool_activity_callback_failures"); }
    }
    if (!tx) return;
    const solUsd = await getSolUsd();
    for (const event of decodeSwapTransaction(tx, { signature, observedAt: now(), solUsd })) {
      if (stopped) break;
      try {
        await onTrade(event);
        metrics.increment("decoded_trade_events");
      } catch { metrics.increment("trade_callback_failures"); }
    }
  }

  function drainEvents() {
    while (!stopped && activeEvents < maxConcurrentEvents && eventQueue.length) {
      const message = eventQueue.shift();
      activeEvents += 1;
      const signature = message?.params?.result?.value?.signature;
      handleNotification(message).then(() => {
        if (typeof signature === "string" && signature) {
          pendingSignatures.delete(signature);
          seenSignatures.add(signature);
          if (seenSignatures.size > maxSeenSignatures) seenSignatures.delete(seenSignatures.values().next().value);
        }
      }).catch(error => {
        if (typeof signature === "string" && signature) pendingSignatures.delete(signature);
        notifyStatus({ status: "EVENT_PROCESSING_FAILED", signature,
          error: safeErrorCode(error, "EVENT_PROCESSING_FAILED") });
      }).finally(() => {
        activeEvents -= 1;
        metrics.increment("notifications_processed");
        drainEvents();
      });
    }
  }

  function enqueueNotification(message) {
    const signature = message?.params?.result?.value?.signature;
    if (typeof signature !== "string" || !signature) return;
    if (seenSignatures.has(signature) || pendingSignatures.has(signature)) {
      metrics.increment("duplicate_notifications");
      return;
    }
    if (eventQueue.length >= maxQueuedEvents) {
      metrics.increment("notifications_dropped_backpressure");
      notifyStatus({ status: "EVENT_QUEUE_FULL", signature, maxQueuedEvents });
      return;
    }
    pendingSignatures.add(signature);
    eventQueue.push(message);
    metrics.increment("notifications_queued");
    drainEvents();
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const jittered = Math.round(reconnectDelay * (0.75 + Math.max(0, Math.min(1, random())) * 0.5));
    reconnectTimer = setTimeoutImpl(() => {
      reconnectTimer = null;
      connect();
    }, jittered);
    reconnectDelay = Math.min(maxReconnectDelayMs, reconnectDelay * 2);
    reconnectCount += 1;
    notifyStatus({ status: "RECONNECTING", delayMs: jittered, reconnectCount });
  }

  function connect() {
    if (stopped) return;
    const generation = ++connectionGeneration;
    let currentSocket;
    try {
      currentSocket = new WebSocketImpl(wsUrl);
      socket = currentSocket;
    } catch (error) {
      notifyStatus({ status: "SOCKET_CREATE_FAILED", error: safeErrorCode(error) });
      scheduleReconnect();
      return;
    }
    const isCurrentSocket = () => !stopped && generation === connectionGeneration && socket === currentSocket;
    currentSocket.addEventListener("open", () => {
      if (!isCurrentSocket()) return;
      reconnectDelay = reconnectDelayMs;
      heartbeatAt = now();
      notifyStatus({ status: "CONNECTED", programCount: normalizedProgramIds.length });
      for (const programId of normalizedProgramIds) {
        const id = ++rpcId;
        pending.set(id, programId);
        try {
          currentSocket.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe",
            params: [{ mentions: [programId] }, { commitment: "confirmed" }] }));
        } catch (error) {
          pending.delete(id);
          notifyStatus({ status: "SUBSCRIPTION_SEND_FAILED", programId, error: safeErrorCode(error) });
        }
      }
    });
    currentSocket.addEventListener("message", event => {
      if (!isCurrentSocket()) return;
      let message;
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)); }
      catch { metrics.increment("malformed_websocket_messages"); return; }
      if (Number.isInteger(message.id) && pending.has(message.id)) {
        const programId = pending.get(message.id);
        pending.delete(message.id);
        if (Number.isInteger(message.result)) {
          subscriptions.set(message.result, programId);
          metrics.increment("subscriptions_established");
        } else {
          metrics.increment("subscription_failures");
          notifyStatus({ status: "SUBSCRIPTION_FAILED", programId,
            error: safeErrorCode(message.error, "SUBSCRIPTION_FAILED") });
        }
        return;
      }
      if (message.method === "logsNotification") {
        heartbeatAt = now();
        enqueueNotification(message);
      }
    });
    currentSocket.addEventListener("error", () => {
      if (!isCurrentSocket()) return;
      metrics.increment("socket_errors");
      notifyStatus({ status: "SOCKET_ERROR" });
    });
    currentSocket.addEventListener("close", () => {
      if (generation !== connectionGeneration || socket !== currentSocket) return;
      subscriptions.clear();
      pending.clear();
      if (stopped) return;
      scheduleReconnect();
    });
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      connect();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      connectionGeneration += 1;
      if (reconnectTimer !== null) clearTimeoutImpl(reconnectTimer);
      reconnectTimer = null;
      eventQueue.length = 0;
      pendingSignatures.clear();
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      for (const controller of rpcWaitControllers) controller.abort();
      rpcWaitControllers.clear();
      subscriptions.clear();
      pending.clear();
      socket?.close();
      socket = null;
    },
    status() {
      return Object.freeze({ connected: socket?.readyState === 1, lastEventAt: heartbeatAt,
        subscriptions: subscriptions.size, pendingSubscriptions: pending.size,
        queuedEvents: eventQueue.length, activeEvents, reconnectCount, stopped,
        rpcRateLimit: rpcRateLimiter.snapshot(), metrics: metrics.snapshot() });
    }
  };
}

module.exports = { createSolanaRealtimeFeed, decodeSwapTransaction, parseProgramIds, DEFAULT_PROGRAM_IDS };
