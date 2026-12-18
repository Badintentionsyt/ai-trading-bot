"use strict";

function createDexScreenerMarketDataProvider({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheTtlMs = 15_000,
  baseUrl = "https://api.dexscreener.com/latest/dex/tokens"
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("REALTIME_MARKET_FETCH_REQUIRED");
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) throw new Error("REALTIME_MARKET_CACHE_TTL_INVALID");
  const cache = new Map();

  return async function getMarketData(mint) {
    if (typeof mint !== "string" || !mint.trim()) throw new Error("REALTIME_MARKET_MINT_REQUIRED");
    const cached = cache.get(mint);
    if (cached && now() - cached.at < cacheTtlMs) return cached.value;
    const response = await fetchImpl(baseUrl + "/" + encodeURIComponent(mint), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) throw new Error("REALTIME_MARKET_DATA_HTTP_" + response.status);
    const payload = await response.json();
    const pairs = Array.isArray(payload?.pairs) ? payload.pairs : [];
    const matching = pairs.filter(pair => pair?.chainId === "solana" &&
      (pair?.baseToken?.address === mint || pair?.quoteToken?.address === mint) &&
      Number.isFinite(Number(pair?.liquidity?.usd)) && Number(pair.liquidity.usd) > 0);
    matching.sort((a, b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
    if (!matching.length) throw new Error("REALTIME_MARKET_LIQUIDITY_UNAVAILABLE");
    const pair = matching[0];
    const value = {
      mint, symbol: typeof (pair.baseToken?.address === mint ? pair.baseToken.symbol : pair.quoteToken?.symbol) === "string"
        ? (pair.baseToken?.address === mint ? pair.baseToken.symbol : pair.quoteToken.symbol) : "UNKNOWN",
      liquidityUsd: Number(pair.liquidity.usd),
      pairAddress: typeof pair.pairAddress === "string" ? pair.pairAddress : null,
      source: "DEXSCREENER_LIQUIDITY_CROSSCHECK"
    };
    cache.set(mint, { at: now(), value });
    if (cache.size > 2_000) cache.delete(cache.keys().next().value);
    return value;
  };
}

module.exports = { createDexScreenerMarketDataProvider };
