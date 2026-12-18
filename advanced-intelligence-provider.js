"use strict";

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_CANDIDATES = 12;
const MAX_HOLDER_ACCOUNTS = 5;
const MAX_TRANSACTIONS = 16;
const MAX_CANDLES = 48;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeAddress(value) {
  return typeof value === "string" && value.trim() && value.length <= 128 ? value.trim() : null;
}

function finiteTokenAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pearsonCorrelation(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || left.length < 8) return null;
  const pairs = left.map((x, index) => [x, right[index]])
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (pairs.length < 8) return null;
  const meanX = pairs.reduce((sum, pair) => sum + pair[0], 0) / pairs.length;
  const meanY = pairs.reduce((sum, pair) => sum + pair[1], 0) / pairs.length;
  const numerator = pairs.reduce((sum, pair) => sum + (pair[0] - meanX) * (pair[1] - meanY), 0);
  const denominatorX = Math.sqrt(pairs.reduce((sum, pair) => sum + (pair[0] - meanX) ** 2, 0));
  const denominatorY = Math.sqrt(pairs.reduce((sum, pair) => sum + (pair[1] - meanY) ** 2, 0));
  if (!denominatorX || !denominatorY) return null;
  return Math.max(-1, Math.min(1, numerator / (denominatorX * denominatorY)));
}

function extractWalletEvidence(transactions, tokenAccountOwners, nowMs = Date.now(), maxAgeMs = 24 * 60 * 60_000) {
  const feePayersByOwner = new Map();
  const events = [];
  const recentTransactions = transactions.filter(transaction => {
    const blockTime = finite(transaction?.blockTime);
    return blockTime !== null && blockTime * 1000 <= nowMs &&
      nowMs - blockTime * 1000 <= maxAgeMs;
  });
  for (const transaction of recentTransactions) {
    const message = transaction?.transaction?.message;
    const keys = Array.isArray(message?.accountKeys) ? message.accountKeys : [];
    const keyStrings = keys.map(key => typeof key === "string" ? key : key?.pubkey?.toString?.() || key?.pubkey || null);
    const feePayer = safeAddress(keyStrings[0]);
    const signature = transaction?.transaction?.signatures?.[0] || null;
    const timestamp = finite(transaction?.blockTime) === null ? null : transaction.blockTime * 1000;
    const touchedOwners = [...new Set(keyStrings.map(key => tokenAccountOwners.get(key)).filter(Boolean))];
    if (feePayer) {
      for (const owner of touchedOwners) {
        if (owner === feePayer) continue;
        const signatures = feePayersByOwner.get(owner) || new Set();
        signatures.add(feePayer);
        feePayersByOwner.set(owner, signatures);
      }
    }
    const meta = transaction?.meta;
    const pre = Array.isArray(meta?.preTokenBalances) ? meta.preTokenBalances : [];
    const post = Array.isArray(meta?.postTokenBalances) ? meta.postTokenBalances : [];
    const before = new Map(pre.map(item => [String(item.accountIndex),
      finiteTokenAmount(item.uiTokenAmount?.uiAmountString ?? item.uiTokenAmount?.uiAmount)]));
    for (const item of post) {
      const prior = before.get(String(item.accountIndex));
      const after = finiteTokenAmount(item.uiTokenAmount?.uiAmountString ?? item.uiTokenAmount?.uiAmount);
      if (Number.isFinite(prior) && Number.isFinite(after) && Math.abs(after - prior) > 0) {
        const accountKey = keyStrings[Number(item.accountIndex)];
        const owner = tokenAccountOwners.get(accountKey) || null;
        const deltaUi = Number((after - prior).toFixed(9));
        events.push({ type: "TOKEN_BALANCE_CHANGE", timestamp, signature,
          accountIndex: item.accountIndex, owner, mint: item.mint || null, deltaUi,
          side: deltaUi > 0 ? "BUY" : "SELL" });
      }
    }
  }
  const owners = [...feePayersByOwner.keys()];
  const edges = [];
  for (let i = 0; i < owners.length; i++) {
    for (let j = i + 1; j < owners.length; j++) {
      const shared = [...feePayersByOwner.get(owners[i])].filter(value => feePayersByOwner.get(owners[j]).has(value));
      if (shared.length) edges.push({ from: owners[i], to: owners[j], type: "SHARED_FUNDER",
        evidenceCount: shared.length, evidence: "COMMON_TRANSACTION_FEE_PAYER" });
    }
  }
  const newestTransactionTimestamp = recentTransactions.length
    ? Math.max(...recentTransactions.map(item => item.blockTime * 1000)) : null;
  return { wallets: owners.map(address => ({ address })), edges,
    transactionEvidenceCount: recentTransactions.length, newestTransactionTimestamp, events };
}

function createAdvancedIntelligenceProvider({
  rpcUrl = process.env.SOLANA_RPC_URL ||
    (process.env.HELIUS_API_KEY
      ? "https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(process.env.HELIUS_API_KEY)
      : null),
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  geckoTerminalBaseUrl = "https://api.geckoterminal.com/api/v2",
  enabled = process.env.PREDATOR_X_ADVANCED_INTELLIGENCE_ENABLED === "true" || Boolean(rpcUrl)
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("ADVANCED_INTELLIGENCE_FETCH_REQUIRED");

  async function requestJson(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { ...options, signal: controller.signal,
        headers: { accept: "application/json", ...(options.headers || {}) } });
      if (!response.ok) throw new Error("HTTP_" + response.status);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  let rpcId = 0;
  async function rpc(method, params) {
    if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) throw new Error("SOLANA_RPC_URL_UNAVAILABLE");
    const payload = await requestJson(rpcUrl, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
    if (payload?.error) throw new Error("SOLANA_RPC_" + (payload.error.code || "ERROR"));
    return payload?.result;
  }

  async function collectMintEvidence(candidate) {
    const mint = safeAddress(candidate?.address);
    if (!mint || !rpcUrl) return { walletNetwork: null, events: [], health: { status: "DISABLED", reason: "SOLANA_RPC_URL_UNAVAILABLE" } };
    const signatures = await rpc("getSignaturesForAddress", [mint, { limit: 12, commitment: "confirmed" }]);
    if (!Array.isArray(signatures)) throw new Error("MINT_SIGNATURES_INVALID");
    const poolAddress = safeAddress(candidate?.pairAddress);
    const poolSignatures = poolAddress
      ? await rpc("getSignaturesForAddress", [poolAddress, { limit: 8, commitment: "confirmed" }]).catch(() => [])
      : [];
    const txResults = await Promise.all(signatures.slice(0, 8).map(item =>
      rpc("getTransaction", [item.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }])
        .catch(() => null)));
    const mintTransactions = txResults.filter(Boolean);
    const poolTxResults = await Promise.all((Array.isArray(poolSignatures) ? poolSignatures : []).slice(0, 6).map(item =>
      rpc("getTransaction", [item.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }])
        .catch(() => null)));
    const poolTransactions = poolTxResults.filter(Boolean);
    const events = [];
    const liquidityRemovalTypes = new Set([
      "removeLiquidity", "removeLiquidityV2", "removeLiquidityOneCoin",
      "removeLiquiditySingleToken", "remove_liquidity", "remove_liquidity_v2"
    ]);
    for (const transaction of poolTransactions) {
      const message = transaction.transaction?.message;
      const keys = Array.isArray(message?.accountKeys) ? message.accountKeys.map(key =>
        typeof key === "string" ? key : key?.pubkey?.toString?.() || key?.pubkey || null) : [];
      if (!poolAddress || !keys.includes(poolAddress)) continue;
      const instructions = [
        ...(Array.isArray(message?.instructions) ? message.instructions : []),
        ...(Array.isArray(transaction.meta?.innerInstructions)
          ? transaction.meta.innerInstructions.flatMap(group => Array.isArray(group?.instructions) ? group.instructions : [])
          : [])
      ];
      for (const instruction of instructions) {
        const parsedType = instruction?.parsed?.type;
        if (typeof parsedType !== "string" || !liquidityRemovalTypes.has(parsedType)) continue;
        events.push({ type: "LIQUIDITY_REMOVAL",
          timestamp: finite(transaction.blockTime) === null ? null : transaction.blockTime * 1000,
          signature: transaction.transaction?.signatures?.[0] || null,
          mint, poolAddress, instructionType: parsedType, verifiedBy: "PARSED_ONCHAIN_POOL_INSTRUCTION" });
      }
    }
    for (const transaction of mintTransactions) {
      const timestamp = finite(transaction.blockTime) === null ? null : transaction.blockTime * 1000;
      const signature = transaction.transaction?.signatures?.[0] || null;
      const instructions = transaction.transaction?.message?.instructions || [];
      for (const instruction of instructions) {
        const type = instruction?.parsed?.type;
        const info = instruction?.parsed?.info || {};
        if (type === "mintTo" || type === "mintToChecked") {
          events.push({ type: "TOKEN_MINT", timestamp, signature, mint, amount: info.tokenAmount?.uiAmountString ?? info.amount ?? null, verifiedBy: "PARSED_ONCHAIN_TRANSACTION" });
        }
        if (type === "setAuthority" && ["mintTokens", "freezeAccount"].includes(info.authorityType) && info.newAuthority) {
          events.push({ type: info.authorityType === "mintTokens" ? "MINT_AUTHORITY_ENABLED" : "FREEZE_AUTHORITY_ENABLED",
            timestamp, signature, mint, verifiedBy: "PARSED_ONCHAIN_TRANSACTION" });
        }
      }
    }

    const [largest, supplyResponse] = await Promise.all([
      rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]),
      rpc("getTokenSupply", [mint, { commitment: "confirmed" }]).catch(() => null)
    ]);
    const supplyUi = finiteTokenAmount(supplyResponse?.value?.uiAmountString ?? supplyResponse?.value?.uiAmount);
    const accounts = (Array.isArray(largest?.value) ? largest.value : []).slice(0, MAX_HOLDER_ACCOUNTS);
    const accountDetails = await Promise.all(accounts.map(async item => {
      const address = safeAddress(item?.address);
      if (!address) return null;
      const [accountInfo, history] = await Promise.all([
        rpc("getAccountInfo", [address, { encoding: "jsonParsed", commitment: "confirmed" }]).catch(() => null),
        rpc("getSignaturesForAddress", [address, { limit: 6, commitment: "confirmed" }]).catch(() => [])
      ]);
      const owner = safeAddress(accountInfo?.value?.data?.parsed?.info?.owner);
      return owner ? { address, owner, signatures: Array.isArray(history) ? history : [] } : null;
    }));
    const tokenAccountOwners = new Map(accountDetails.filter(Boolean).map(item => [item.address, item.owner]));
    const allSignatures = [...new Set(accountDetails.flatMap(item => item?.signatures || []).map(item => item.signature).filter(Boolean))].slice(0, MAX_TRANSACTIONS);
    const holderTransactions = await Promise.all(allSignatures.map(signature =>
      rpc("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }])
        .catch(() => null)));
    const walletEvidence = extractWalletEvidence(holderTransactions.filter(Boolean), tokenAccountOwners, now());
    const largeHolderEvents = Number.isFinite(supplyUi) && supplyUi > 0
      ? walletEvidence.events.filter(item => item.timestamp !== null &&
          Math.abs(item.deltaUi) / supplyUi >= 0.05).map(item => ({
            type: "LARGE_HOLDER_TRANSFER", timestamp: item.timestamp, signature: item.signature,
            mint, accountIndex: item.accountIndex, supplySharePercent: Number((Math.abs(item.deltaUi) / supplyUi * 100).toFixed(3))
          }))
      : [];
    return {
      walletNetwork: { wallets: walletEvidence.wallets, edges: walletEvidence.edges,
        events: walletEvidence.events,
        source: "SOLANA_RPC_TOKEN_ACCOUNT_HISTORY", evidenceCount: walletEvidence.transactionEvidenceCount },
      events: [...events, ...largeHolderEvents],
      health: { status: "AVAILABLE", source: "SOLANA_RPC", checkedAt: now(),
        mintSignatures: signatures.length, mintTransactions: mintTransactions.length,
        poolSignatures: Array.isArray(poolSignatures) ? poolSignatures.length : 0,
        poolTransactions: poolTransactions.length,
        verifiedLiquidityRemovalEvents: events.filter(event => event.type === "LIQUIDITY_REMOVAL").length,
        holderAccounts: tokenAccountOwners.size, holderTransactions: holderTransactions.filter(Boolean).length,
        holderEvidenceAgeSeconds: walletEvidence.newestTransactionTimestamp === null ? null :
          Math.max(0, (now() - walletEvidence.newestTransactionTimestamp) / 1000),
        poolHistoryAgeSeconds: poolSignatures[0]?.blockTime ?
          Math.max(0, (now() / 1000) - poolSignatures[0].blockTime) : null,
        freshnessSeconds: signatures[0]?.blockTime ? Math.max(0, (now() / 1000) - signatures[0].blockTime) : null,
        liquidityRemovalDetection: "PARSED_DEX_INSTRUCTION_ALLOWLIST_ONLY" }
    };
  }

  async function fetchHourlyReturns(candidate) {
    const pool = safeAddress(candidate?.pairAddress);
    if (!pool) return null;
    const url = geckoTerminalBaseUrl.replace(/\/$/, "") +
      "/networks/solana/pools/" + encodeURIComponent(pool) + "/ohlcv/hour?aggregate=1&limit=" + MAX_CANDLES;
    const payload = await requestJson(url, { headers: { "accept": "application/json;version=20230302" } });
    const rows = payload?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(rows)) return null;
    const candles = rows.filter(row => Array.isArray(row) && finiteTokenAmount(row[0]) !== null &&
      finiteTokenAmount(row[0]) <= now() / 1000 && finiteTokenAmount(row[4]) !== null && finiteTokenAmount(row[4]) > 0)
      .map(row => ({ timestamp: finiteTokenAmount(row[0]), close: finiteTokenAmount(row[4]) }))
      .sort((a, b) => a.timestamp - b.timestamp);
    if (candles.length < 9 || now() / 1000 - candles[candles.length - 1].timestamp > 7200) return null;
    const returns = new Map();
    for (let i = 1; i < candles.length; i++) {
      const previous = candles[i - 1], current = candles[i];
      if (current.timestamp - previous.timestamp !== 3600) continue;
      returns.set(current.timestamp, Math.log(current.close / previous.close));
    }
    return returns.size >= 8 ? { returns, newestCandleTimestamp: candles[candles.length - 1].timestamp } : null;
  }

  async function collectCorrelationPairs(candidates) {
    const selected = candidates.slice(0, MAX_CANDIDATES);
    const series = await Promise.all(selected.map(async candidate => {
      try { return { candidate, series: await fetchHourlyReturns(candidate) }; }
      catch (error) { return { candidate, series: null, error: String(error?.message || error).slice(0, 120) }; }
    }));
    const pairs = [];
    for (let i = 0; i < series.length; i++) {
      for (let j = i + 1; j < series.length; j++) {
        const left = series[i], right = series[j];
        if (!left.series || !right.series) continue;
        const alignedTimes = [...left.series.returns.keys()].filter(timestamp => right.series.returns.has(timestamp)).sort((a, b) => a - b);
        if (alignedTimes.length < 8) continue;
        const correlation = pearsonCorrelation(alignedTimes.map(timestamp => left.series.returns.get(timestamp)),
          alignedTimes.map(timestamp => right.series.returns.get(timestamp)));
        if (correlation === null) continue;
        pairs.push({ assetA: left.candidate.address, assetB: right.candidate.address,
          symbolA: left.candidate.symbol || "UNKNOWN", symbolB: right.candidate.symbol || "UNKNOWN",
          correlation: Number(correlation.toFixed(4)), sampleCount: alignedTimes.length,
          interval: "1h", source: "GECKOTERMINAL_OHLCV" });
      }
    }
    const successfulSeries = series.filter(item => item.series);
    const newestCandleTimestamp = successfulSeries.length
      ? Math.max(...successfulSeries.map(item => item.series.newestCandleTimestamp)) : null;
    return { pairs, checkedPools: successfulSeries.length,
      failedPools: series.filter(item => !item.series).length,
      newestCandleTimestamp,
      status: pairs.length ? "AVAILABLE" : "NO_ALIGNED_CANDLE_HISTORY" };
  }

  async function collect({ candidates = [] } = {}) {
    const startedAt = now();
    const selected = Array.isArray(candidates) ? candidates.filter(item =>
      safeAddress(item?.address) && safeAddress(item?.pairAddress)).slice(0, MAX_CANDIDATES) : [];
    const result = {
      walletNetwork: { wallets: [], edges: [], source: "SOLANA_RPC_TOKEN_ACCOUNT_HISTORY" },
      onChainEvents: [],
      correlationPairs: [],
      providerHealth: {
        status: "PARTIAL",
        checkedAt: startedAt,
        freshness: { status: "UNKNOWN", maxAgeSeconds: 900 },
        providers: {}
      }
    };
    if (!enabled) {
      result.providerHealth.status = "DISABLED";
      result.providerHealth.providers.solanaRpc = { status: "DISABLED", reason: "ADVANCED_INTELLIGENCE_PROVIDER_NOT_ENABLED" };
      result.providerHealth.providers.geckoTerminal = { status: "DISABLED", reason: "ADVANCED_INTELLIGENCE_PROVIDER_NOT_ENABLED" };
      return result;
    }
    if (!selected.length) {
      result.providerHealth.status = "NO_CANDIDATES";
      return result;
    }
    const rpcEnabled = typeof rpcUrl === "string" && /^https:\/\//i.test(rpcUrl);
    const rpcResults = rpcEnabled
      ? await Promise.all(selected.slice(0, 4).map(async candidate => {
        try { return { candidate, value: await collectMintEvidence(candidate) }; }
        catch (error) { return { candidate, error: String(error?.message || error).slice(0, 160) }; }
      }))
      : [];
    const walletFeeds = rpcResults.map(item => item.value?.walletNetwork).filter(Boolean);
    result.walletNetwork = {
      wallets: [...new Map(walletFeeds.flatMap(item => item.wallets).map(item => [item.address, item])).values()],
      edges: walletFeeds.flatMap(item => item.edges),
      events: walletFeeds.flatMap(item => Array.isArray(item.events) ? item.events : []),
      source: "SOLANA_RPC_TOKEN_ACCOUNT_HISTORY",
      evidenceCount: walletFeeds.reduce((sum, item) => sum + (item.evidenceCount || 0), 0)
    };
    const eventCutoff = now() - 15 * 60_000;
    result.onChainEvents = rpcResults.flatMap(item => (item.value?.events || []).map(event => ({
      ...event, mint: event.mint || item.candidate.address
    }))).filter(event => Number.isFinite(event.timestamp) &&
      event.timestamp <= now() && event.timestamp >= eventCutoff);
    result.providerHealth.providers.solanaRpc = {
      status: !rpcEnabled ? "DISABLED" : rpcResults.some(item => item.value) ? "AVAILABLE" : "FAILED",
      candidatesChecked: rpcResults.length,
      candidatesSucceeded: rpcResults.filter(item => item.value).length,
      errors: rpcResults.filter(item => item.error).map(item => item.error).slice(0, 4)
    };

    const correlation = await collectCorrelationPairs(selected);
    result.correlationPairs = correlation.pairs;
    result.providerHealth.providers.geckoTerminal = {
      status: correlation.status,
      checkedPools: correlation.checkedPools,
      failedPools: correlation.failedPools,
      interval: "1h",
      sampleWindow: "up to 48 hourly candles"
    };
    const eventTimes = result.onChainEvents.map(item => item.timestamp).filter(Number.isFinite);
    const rpcAges = rpcResults.flatMap(item => [
      item.value?.health?.freshnessSeconds,
      item.value?.health?.holderEvidenceAgeSeconds,
      item.value?.health?.poolHistoryAgeSeconds
    ]).filter(Number.isFinite);
    const newestAge = rpcAges.length ? Math.min(...rpcAges) : null;
    const newest = eventTimes.length ? Math.max(...eventTimes) : null;
    const eventAge = newest === null ? null : Math.max(0, (now() - newest) / 1000);
    const ageSeconds = newestAge === null ? eventAge : eventAge === null ? newestAge : Math.min(newestAge, eventAge);
    result.providerHealth.freshness = {
      status: ageSeconds === null ? "UNKNOWN" : ageSeconds <= 900 ? "FRESH" : "STALE",
      newestEvidenceAgeSeconds: ageSeconds,
      maxAgeSeconds: 900
    };
    const availableProviders = Object.values(result.providerHealth.providers)
      .filter(item => item.status === "AVAILABLE").length;
    result.providerHealth.status = availableProviders === 2 ? "HEALTHY" :
      availableProviders === 1 ? "PARTIAL" : "UNAVAILABLE";
    const marketDataAgeSeconds = Number.isFinite(correlation.newestCandleTimestamp)
      ? Math.max(0, now() / 1000 - correlation.newestCandleTimestamp) : null;
    result.providerHealth.freshness = {
      status: (Number.isFinite(ageSeconds) && ageSeconds <= 900) ||
        (Number.isFinite(marketDataAgeSeconds) && marketDataAgeSeconds <= 7200)
        ? "FRESH" : Number.isFinite(ageSeconds) || Number.isFinite(marketDataAgeSeconds) ? "STALE" : "UNKNOWN",
      onChainAgeSeconds: ageSeconds,
      marketDataAgeSeconds,
      maxOnChainAgeSeconds: 900,
      maxMarketDataAgeSeconds: 7200
    };
    result.providerHealth.durationMs = Math.max(0, now() - startedAt);
    return result;
  }

  return { collect };
}

module.exports = { createAdvancedIntelligenceProvider, pearsonCorrelation, extractWalletEvidence };
