"use strict";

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
  const normalized = [...new Set(ids.map(id => String(id).trim()).filter(Boolean))];
  if (!normalized.length || normalized.some(id => id.length < 32 || id.length > 44)) {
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
    if (quoteRows.length === 1 && quoteRows[0].mint !== "So11111111111111111111111111111111111111112") {
      quoteUsd = Math.abs(quoteRows[0].delta);
    } else if (quoteRows.length === 1 && Number.isFinite(solUsd) && solUsd > 0) {
      quoteUsd = Math.abs(quoteRows[0].delta) * solUsd;
    } else if (quoteRows.length === 0 && Number.isFinite(solUsd) && solUsd > 0) {
      const ownerIndex = keys.indexOf(owner);
      if (ownerIndex < 0 || !Number.isFinite(preBalances[ownerIndex]) || !Number.isFinite(postBalances[ownerIndex])) continue;
      let nativeDelta = (postBalances[ownerIndex] - preBalances[ownerIndex]) / 1_000_000_000;
      if (owner === feePayer && Number.isFinite(meta.fee)) nativeDelta += meta.fee / 1_000_000_000;
      quoteUsd = Math.abs(nativeDelta) * solUsd;
    } else {
      continue;
    }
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
  maxReconnectDelayMs = 30_000
} = {}) {
  if (typeof wsUrl !== "string" || !/^wss:\/\//i.test(wsUrl)) throw new Error("SOLANA_RPC_WS_URL_REQUIRED");
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) throw new Error("SOLANA_RPC_URL_REQUIRED");
  if (typeof WebSocketImpl !== "function" || typeof fetchImpl !== "function") throw new Error("REALTIME_STREAM_RUNTIME_UNAVAILABLE");
  if (typeof onTrade !== "function" || typeof onPoolActivity !== "function") throw new Error("REALTIME_STREAM_CALLBACK_REQUIRED");
  let socket = null, stopped = false, reconnectTimer = null, reconnectDelay = reconnectDelayMs, rpcId = 0;
  const subscriptions = new Map();
  const pending = new Map();
  let heartbeatAt = Date.now();

  async function fetchTransaction(signature) {
    const response = await fetchImpl(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "getTransaction",
        params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) });
    if (!response.ok) throw new Error("REALTIME_TRANSACTION_HTTP_" + response.status);
    const payload = await response.json();
    if (payload?.error) throw new Error("REALTIME_TRANSACTION_RPC_" + (payload.error.code || "ERROR"));
    return payload.result;
  }

  async function handleNotification(message) {
    const result = message?.params?.result?.value;
    const signature = result?.signature;
    if (!signature || result.err) return;
    const logs = Array.isArray(result.logs) ? result.logs : [];
    const poolLike = logs.some(line => /initialize|create.*pool|initialize.*pool/i.test(line));
    const tx = await fetchTransaction(signature);
    if (poolLike) {
      const observedMints = [...new Set((tx?.meta?.postTokenBalances || [])
        .map(item => item?.mint).filter(mint => typeof mint === "string" && !QUOTE_MINTS.has(mint)))];
      await onPoolActivity({ signature, programId: subscriptions.get(message.params.subscription) || null,
        tokenMints: observedMints, logs: logs.slice(0, 80), observedAt: Date.now(),
        status: observedMints.length ? "POOL_ACTIVITY_MINTS_OBSERVED_UNVERIFIED" : "POOL_ACTIVITY_UNVERIFIED" });
    }
    if (!tx) return;
    const solUsd = await solUsdProvider().catch(() => null);
    for (const event of decodeSwapTransaction(tx, { signature, observedAt: Date.now(), solUsd })) {
      await onTrade(event);
    }
  }

  function connect() {
    if (stopped) return;
    socket = new WebSocketImpl(wsUrl);
    socket.addEventListener("open", () => {
      reconnectDelay = reconnectDelayMs;
      onStatus({ status: "CONNECTED", programCount: programIds.length });
      for (const programId of programIds) {
        const id = ++rpcId;
        pending.set(id, programId);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe",
          params: [{ mentions: [programId] }, { commitment: "confirmed" }] }));
      }
    });
    socket.addEventListener("message", event => {
      let message;
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)); }
      catch { return; }
      if (Number.isInteger(message.id) && pending.has(message.id)) {
        const programId = pending.get(message.id); pending.delete(message.id);
        if (Number.isInteger(message.result)) subscriptions.set(message.result, programId);
        else onStatus({ status: "SUBSCRIPTION_FAILED", programId, error: message.error?.message || "SUBSCRIPTION_FAILED" });
        return;
      }
      if (message.method === "logsNotification") {
        heartbeatAt = Date.now();
        handleNotification(message).catch(error => onStatus({ status: "EVENT_PROCESSING_FAILED",
          error: String(error?.message || error).slice(0, 160) }));
      }
    });
    socket.addEventListener("error", () => onStatus({ status: "SOCKET_ERROR" }));
    socket.addEventListener("close", () => {
      subscriptions.clear(); pending.clear();
      if (stopped) return;
      onStatus({ status: "RECONNECTING", delayMs: reconnectDelay });
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(maxReconnectDelayMs, reconnectDelay * 2);
    });
  }

  return {
    start() { if (socket || stopped) return; connect(); },
    stop() { stopped = true; if (reconnectTimer) clearTimeout(reconnectTimer); socket?.close(); },
    status() { return { connected: socket?.readyState === 1, lastEventAt: heartbeatAt,
      subscriptions: subscriptions.size, stopped }; }
  };
}

module.exports = { createSolanaRealtimeFeed, decodeSwapTransaction, parseProgramIds, DEFAULT_PROGRAM_IDS };
