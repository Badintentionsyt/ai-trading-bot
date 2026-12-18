"use strict";

const { createBoundedTtlCache, createCircuitBreaker, createRollingMetrics, safeErrorCode } = require("./runtime-hardening");

function createDexScreenerMarketDataProvider({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheTtlMs = 15_000,
  requestTimeoutMs = 8_000,
  maxCacheEntries = 2_000,
  circuitFailureThreshold = 5,
  circuitCooldownMs = 30_000,
  baseUrl = "https://api.dexscreener.com/latest/dex/tokens"
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("REALTIME_MARKET_FETCH_REQUIRED");
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0 ||
      !Number.isFinite(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 60_000 ||
      !Number.isInteger(maxCacheEntries) || maxCacheEntries < 1 ||
      typeof now !== "function") throw new Error("REALTIME_MARKET_OPTIONS_INVALID");
  let parsedBase;
  try { parsedBase = new URL(baseUrl); } catch { throw new Error("REALTIME_MARKET_BASE_URL_INVALID"); }
  if (parsedBase.protocol !== "https:" || parsedBase.username || parsedBase.password ||
      parsedBase.search || parsedBase.hash) throw new Error("REALTIME_MARKET_BASE_URL_INVALID");

  let lastClockValue = null;
  function readClock() {
    const value = now();
    if (!Number.isFinite(value) || (lastClockValue !== null && value < lastClockValue)) {
      throw new Error("REALTIME_MARKET_CLOCK_INVALID");
    }
    lastClockValue = value;
    return value;
  }

  const cache = createBoundedTtlCache({ maxEntries: maxCacheEntries, ttlMs: cacheTtlMs, now: readClock });
  const breaker = createCircuitBreaker({ failureThreshold: circuitFailureThreshold, cooldownMs: circuitCooldownMs, now: readClock });
  const metrics = createRollingMetrics({ now: readClock });
  const inFlight = new Map();

  async function load(mint) {
    if (!breaker.canRequest()) {
      metrics.increment("circuit_open_rejections");
      throw new Error("REALTIME_MARKET_PROVIDER_CIRCUIT_OPEN");
    }
    const startedAt = readClock();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetchImpl(parsedBase.toString().replace(/\/+$/, "") + "/" + encodeURIComponent(mint), {
        headers: { accept: "application/json" },
        signal: controller.signal
      });
      if (!response || typeof response.ok !== "boolean" ||
          (response.status !== undefined && !Number.isInteger(response.status))) {
        throw new Error("REALTIME_MARKET_RESPONSE_INVALID");
      }
      if (!response.ok) {
        const error = new Error("REALTIME_MARKET_DATA_HTTP_" + response.status);
        error.code = "HTTP_" + response.status;
        throw error;
      }
      if (typeof response.json !== "function") throw new Error("REALTIME_MARKET_RESPONSE_BODY_INVALID");
      const payload = await response.json();
      if (!Array.isArray(payload?.pairs) || payload.pairs.length > 5_000) {
        throw new Error("REALTIME_MARKET_PAYLOAD_INVALID");
      }
      const matching = payload.pairs.filter(pair => {
        const rawLiquidity = pair?.liquidity?.usd;
        const liquidityIsNumeric = typeof rawLiquidity === "number" ||
          (typeof rawLiquidity === "string" && rawLiquidity.trim().length > 0);
        return pair?.chainId === "solana" &&
          (pair?.baseToken?.address === mint || pair?.quoteToken?.address === mint) &&
          liquidityIsNumeric && Number.isFinite(Number(rawLiquidity)) && Number(rawLiquidity) > 0;
      });
      matching.sort((a, b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
      if (!matching.length) throw new Error("REALTIME_MARKET_LIQUIDITY_UNAVAILABLE");
      const pair = matching[0];
      const observedAt = readClock();
      const requestDurationMs = observedAt - startedAt;
      if (!Number.isFinite(requestDurationMs) || requestDurationMs > requestTimeoutMs + 1_000) {
        throw new Error("REALTIME_MARKET_REQUEST_DURATION_INVALID");
      }
      const isBase = pair.baseToken?.address === mint;
      const symbol = isBase ? pair.baseToken?.symbol : pair.quoteToken?.symbol;
      const value = Object.freeze({
        mint,
        symbol: typeof symbol === "string" && symbol.length <= 32 ? symbol : "UNKNOWN",
        liquidityUsd: Number(pair.liquidity.usd),
        pairAddress: typeof pair.pairAddress === "string" && pair.pairAddress.length <= 64 ? pair.pairAddress : null,
        source: "DEXSCREENER_LIQUIDITY_CROSSCHECK",
        observedAt
      });
      cache.set(mint, value);
      breaker.recordSuccess();
      metrics.increment("requests_succeeded");
      metrics.observe("request_duration_ms", requestDurationMs);
      return value;
    } catch (error) {
      // Preserve the original provider error if the injected clock itself is
      // broken; observability must never mask the failure being reported.
      try { breaker.recordFailure(); } catch { /* clock failure */ }
      try { metrics.increment("requests_failed"); } catch { /* clock failure */ }
      throw new Error(safeErrorCode(error, "REALTIME_MARKET_PROVIDER_FAILED"));
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getMarketData(mint) {
    if (typeof mint !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint.trim())) {
      throw new Error("REALTIME_MARKET_MINT_INVALID");
    }
    const key = mint.trim();
    const cached = cache.get(key);
    if (cached) { metrics.increment("cache_hits"); return cached; }
    if (inFlight.has(key)) { metrics.increment("inflight_deduplications"); return inFlight.get(key); }
    metrics.increment("cache_misses");
    const request = load(key).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  getMarketData.status = () => Object.freeze({
    cache: cache.snapshot(),
    circuit: breaker.snapshot(),
    inFlight: inFlight.size,
    metrics: metrics.snapshot()
  });
  getMarketData.clearCache = () => cache.clear();
  return getMarketData;
}

module.exports = { createDexScreenerMarketDataProvider };
