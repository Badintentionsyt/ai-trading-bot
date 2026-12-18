
"use strict";

const { scoreCandidate, scorePairForSelection, rankCandidates } = require("./trade-selection");
const bs58 = require("bs58");
const { MarketMemory } = require("./market-memory");
const { evaluateActivityQuality, evaluateLiquidityDurability } = require("./market-quality");
const { evaluateLiquidityTrap } = require("./predator-gadgets");
const { evaluateFakeVolume, evaluateMicrostructure, evaluateMomentumExhaustion } = require("./predator-elite-intelligence");
const { evaluateEarlyEntry, EARLY_ENTRY_LIMITS } = require("./early-entry");
const { evaluateDipRunnerIntelligence } = require("./dip-runner-intelligence");

/*
=========================================================
 PREDATOR X — ADVANCED SOLANA MARKET SCANNER
=========================================================

FREE DATA:
DexScreener public API.

DISCOVERY:
- Latest token profiles
- Latest boosted tokens
- Top boosted tokens
- Community takeover listings
- User-defined token watchlist

MARKET DATA:
- Multiple pairs per token
- 5m / 1h / 6h / 24h volume
- 5m / 1h / 6h / 24h transactions
- Buy/sell imbalance
- Liquidity and price changes
- Pair age and market information

IMPORTANT:
This scanner does NOT execute trades.
It does NOT provide complete Solana transaction coverage.
Its rolling time windows are not a substitute for a
true real-time transaction stream.
=========================================================
*/

const API_BASE = "https://api.dexscreener.com";
const JUPITER_TOKENS_API_BASE = "https://api.jup.ag/tokens/v2";
const JUPITER_DISCOVERY_ENDPOINTS = Object.freeze([
  { source: "JUPITER_RECENT", path: "/recent" },
  ...["toptraded", "toptrending", "toporganicscore"].flatMap(category =>
    ["5m", "1h", "6h", "24h"].map(interval => ({
      source: "JUPITER_" + category.toUpperCase() + "_" + interval.toUpperCase(),
      path: "/" + category + "/" + interval + "?limit=100"
    }))
  )
]);

// =======================================================
// 1. SETTINGS
// =======================================================

const SETTINGS = {
  network: "solana",

  minLiquidity: 10_000,
  // Require meaningful pair-level turnover; volume is not a substitute for liquidity.
  // Premium tier retains the original $10M volume requirement.
  minVolume24h: 10_000_000,
  // Qualified tier admits $2M-$10M volume only with materially stronger depth/activity.
  minQualifiedVolume24h: 2_000_000,
  // Exploratory tier retains its higher-volume confirmation profile.
  minExploratoryVolume24h: 1_000_000,
  // Active-market tier expands the candidate pool for established markets without
  // waiving minimum depth, turnover, transaction count, or buy-pressure evidence.
  minActiveVolume24h: 150_000,
  minActiveLiquidity: 75_000,
  minActiveTransactions24h: 100,
  minActiveBuyRatio24h: 0.60,
  minActiveOneHourVolume: 5_000,
  minActiveOneHourTransactions: 50,
  minActiveOneHourBuyRatio: 0.60,
  minActiveSixHourTransactions: 50,
  minActiveSixHourBuyRatio: 0.60,
  minExploratoryLiquidity: 75_000,
  minExploratoryTransactions24h: 200,
  // Modestly widen the exploratory lane's buy-pressure tolerance while
  // retaining its liquidity, volume, activity, momentum and six-hour checks.
  minExploratoryBuyRatio24h: 0.60,
  minExploratoryOneHourTransactions: 25,
  minExploratoryOneHourBuyRatio: 0.60,
  minQualifiedLiquidity: 50_000,
  minQualifiedTransactions24h: 250,
  // Qualified markets already require $50K depth and strong transaction
  // counts; a 52% buy floor broadens borderline candidates without waiving
  // the independent six-hour confirmation gate.
  minQualifiedBuyRatio24h: 0.60,
  minQualifiedOneHourTransactions: 30,
  minQualifiedOneHourBuyRatio: 0.60,
  minQualifiedSixHourTransactions: 100,
  minQualifiedSixHourBuyRatio: 0.60,
  minTransactions24h: 50,
  useGeckoTerminalMarketMetrics: true,
  geckoTerminalMaxMetricPools: 30,

  // Broad discovery pool; only the highest-volume qualified candidates advance.
  maxTokensToCheck: 2_000,
  // Rotate broad discovery feeds every scan window so capped scans do not
  // repeatedly inspect only the first page of the same search results.
  discoveryRotationIntervalMs: 5 * 60 * 1000,
  maxCandidatesToReturn: 100,
  batchSize: 30,
  // Bounded per-token fallback recovers pools omitted by the 30-mint batch endpoint.
  // The 80-request cap stays below DexScreener's 300 RPM tier alongside batch calls.
  maxFallbackTokenLookups: 80,
  fallbackLookupConcurrency: 4,
  batchRecoveryAttempts: 1,
  batchRecoveryDelayMs: 500,
  jupiterPriceCrossCheckLimit: 50,
  jupiterPriceDivergenceWarningPercent: 15,
  jupiterPriceDivergenceSeverePercent: 30,
  // Broader but bounded fresh-launch coverage; the overall 2,000-token cap remains unchanged.
  maxTrendingMetasToFetch: 100,
  searchDiscoveryQueries: [
    "pump", "meme", "bonk", "pepe", "dog", "cat", "ai", "wif", "frog", "trump",
    "pumpfun", "solana", "raydium", "jupiter", "launch", "solana meme", "new pair solana",
    "ai agent", "pump.fun", "launchpad", "solana meme coin", "solana token",
    "new solana token", "raydium meme", "pump fun", "pumpfun token", "bonk ecosystem",
    "solana ai", "ai meme", "cat meme", "dog meme", "frog meme", "gaming solana",
    "depin solana", "defi solana", "community takeover", "cto solana", "launch token",
    "new launch", "trending solana", "solana trending", "wif dog", "pepe solana",
    "trump solana", "meme launchpad", "solana coin", "solana pump", "raydium token",
    "orca solana", "meteora solana", "bonk solana", "slerf", "bome", "mew", "popcat",
    "myro", "goat", "ai16z", "jito", "jupiter solana", "launchpad solana",
    "community takeover solana", "new pair", "solana pairs", "trending meme coin",
    "solana agent", "agent token", "meme coin", "memecoin", "solana dex",
    "solana new pool", "newly launched solana", "recent solana launch", "fresh solana token",
    "raydium new pool", "meteora new pool", "pumpfun fresh", "pump.fun launch",
    "moonshot solana", "letsbonk solana", "boop solana", "bags fm solana",
    "believe app solana", "launchlab solana", "solana token launch", "new meme launch solana",
    "solana cto token", "recently created solana pair", "new raydium token", "new meteora token"
  ],

  requestTimeoutMs: 15_000,
  retryAttempts: 3,
  retryDelayMs: 1_000,

  newTokenHours: 48,

  // Pair quality settings.
  preferredQuoteTokens: [
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
  ],

  // Minimum quality for an eligible candidate.
  minimumScore: 0,

  // Discovery sources.
  useLatestProfiles: true,
  useLatestBoosts: true,
  useTopBoosts: true,
  useCommunityTakeovers: true,
  useRecentProfileUpdates: true,
  useLatestAds: true,
  useJupiterTokenDiscovery: true,
  useDexPaprikaDiscovery: true,
  dexPaprikaMaxPages: 8,
  useGeckoTerminalDiscovery: true,
  geckoTerminalMaxPages: 8,
  // Conservative pacing for GeckoTerminal's shared public API.
  geckoTerminalPageDelayMs: 7_000
};

// =======================================================
// 2. HELPERS
// =======================================================

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function getErrorMessage(error, fallback = "UNKNOWN_PROVIDER_ERROR") {
  try {
    const message = error && typeof error === "object" && typeof error.message === "string"
      ? error.message
      : typeof error === "string" ? error
        : error === null || error === undefined ? fallback : String(error);
    return String(message || fallback).slice(0, 180);
  } catch {
    return String(fallback || "UNKNOWN_PROVIDER_ERROR").slice(0, 180);
  }
}

function number(value, fallback = 0) {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function isValidSolanaAddress(address) {
  if (typeof address !== "string" || !address || address.trim() !== address) return false;
  try {
    const decoded = bs58.decode(address);
    return decoded.length === 32 && bs58.encode(decoded) === address;
  } catch {
    return false;
  }
}

function filterValidDiscoveryQueue(queue) {
  const items = Array.isArray(queue) ? queue : [];
  const valid = items.filter(item => isValidSolanaAddress(item?.address));
  const source = queue?.source || "UNKNOWN";
  const original = queue?.diagnostic || {};
  const filtered = tagDiscoveryFeed(
    valid,
    source,
    original.status || "UNKNOWN",
    original.error || null
  );
  Object.defineProperty(filtered, "diagnostic", {
    value: Object.freeze({
      ...filtered.diagnostic,
      rawCount: items.length,
      invalidAddressCount: items.length - valid.length
    }),
    enumerable: false,
    configurable: true
  });
  return filtered;
}

function tagDiscoveryFeed(items, source, status = "OK", error = null, metadata = {}) {
  const feed = Array.isArray(items) ? items : [];
  Object.defineProperty(feed, "source", {
    value: source, enumerable: false, configurable: true
  });
  Object.defineProperty(feed, "diagnostic", {
    value: Object.freeze({
      source, status, count: feed.length,
      error: error === null ? null : String(error).slice(0, 180),
      ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {})
    }),
    enumerable: false, configurable: true
  });
  return feed;
}

function getTokenAgeDetails(createdAt, now = Date.now()) {
  if (createdAt === null || createdAt === undefined || createdAt === "") {
    return { status: "UNKNOWN", ageHours: null, timestamp: null };
  }

  let timestamp;
  if (typeof createdAt === "number") {
    timestamp = createdAt;
  } else if (typeof createdAt === "string" && createdAt.trim()) {
    const numeric = Number(createdAt);
    timestamp = Number.isFinite(numeric) ? numeric : Date.parse(createdAt);
  } else {
    timestamp = NaN;
  }

  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return { status: "INVALID", ageHours: null, timestamp: null };
  }

  // Some providers encode Unix seconds; DexScreener normally uses milliseconds.
  if (timestamp >= 1_000_000_000 && timestamp < 100_000_000_000) {
    timestamp *= 1000;
  }
  if (timestamp < 946_684_800_000) {
    return { status: "INVALID", ageHours: null, timestamp: null };
  }
  if (!Number.isFinite(now) || now <= 0) {
    return { status: "INVALID", ageHours: null, timestamp: null };
  }
  if (timestamp > now + 60_000) {
    return { status: "FUTURE", ageHours: null, timestamp };
  }

  const ageHours = Math.max(0, (now - timestamp) / 3_600_000);
  return {
    status: ageHours <= SETTINGS.newTokenHours ? "NEW_LAUNCH" : "ESTABLISHED",
    ageHours,
    timestamp
  };
}

function getTokenAgeHours(createdAt, now = Date.now()) {
  return getTokenAgeDetails(createdAt, now).ageHours;
}

function classifyToken(ageHours) {
  if (ageHours === null) {
    return "ESTABLISHED_OR_UNKNOWN";
  }

  return ageHours <= SETTINGS.newTokenHours
    ? "NEW_LAUNCH"
    : "ESTABLISHED";
}

// =======================================================
// 3. HTTP ENGINE WITH RETRIES
// =======================================================

async function fetchJSON(url, extraHeaders = {}) {
  let lastError;

  for (
    let attempt = 1;
    attempt <= SETTINGS.retryAttempts;
    attempt++
  ) {
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      SETTINGS.requestTimeoutMs
    );

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: "no-store",
        headers: {
          accept: "application/json",
          "cache-control": "no-cache",
          pragma: "no-cache",
          "user-agent": "PredatorX/1.0",
          ...extraHeaders
        }
      });

      if (!response.ok) {
        const error = new Error(response.status === 429
          ? "Rate limited by API (429)"
          : "HTTP " + response.status);
        error.retryable = response.status === 429 || response.status >= 500;
        const retryAfter = response.headers?.get?.("retry-after");
        if (retryAfter !== null && retryAfter !== undefined) {
          const seconds = Number(retryAfter);
          if (Number.isFinite(seconds) && seconds >= 0) {
            error.retryAfterMs = Math.min(120_000, seconds * 1000);
          } else {
            const dateDelay = Date.parse(retryAfter) - Date.now();
            if (Number.isFinite(dateDelay) && dateDelay > 0) {
              error.retryAfterMs = Math.min(120_000, dateDelay);
            }
          }
        }
        throw error;
      }

      return await response.json();

    } catch (error) {
      lastError = error;

      console.error(
        `API request attempt ${attempt}/${SETTINGS.retryAttempts}:`,
        getErrorMessage(error)
      );

      if (error?.retryable === false || attempt >= SETTINGS.retryAttempts) {
        throw error;
      }
      await wait(
        Number.isFinite(error?.retryAfterMs)
          ? error.retryAfterMs
          : SETTINGS.retryDelayMs * attempt
      );

    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error("API request failed");
}

// =======================================================
// 4. TOKEN DISCOVERY
// =======================================================

async function fetchDiscoveryFeed(name, enabled, url) {
  if (!enabled) return tagDiscoveryFeed([], name, "DISABLED");

  try {
    const result = await fetchJSON(url);
    if (!Array.isArray(result)) return tagDiscoveryFeed([], name, "INVALID_RESPONSE", "DISCOVERY_FEED_RESPONSE_NOT_ARRAY");

    const tokens = result
      .filter(item =>
        item?.chainId === "solana" &&
        typeof item.tokenAddress === "string" && item.tokenAddress.trim().length > 0
      )
      .map(item => ({
        address: item.tokenAddress.trim(),
        source: name
      }));
    return tagDiscoveryFeed(tokens, name, "OK");
  } catch (error) {
    console.error(
      `Discovery feed ${name} failed:`,
      getErrorMessage(error)
    );
    const message = getErrorMessage(error);
    return tagDiscoveryFeed([], name, "FAILED", message);
  }
}

function extractSolanaMetaTokens(metaResponse, slug) {
  if (!metaResponse || !Array.isArray(metaResponse.pairs)) return [];
  const source = "TRENDING_META:" + String(slug || "UNKNOWN").slice(0, 80);
  const seen = new Set();
  const tokens = [];
  for (const pair of metaResponse.pairs) {
    const rawAddress = pair?.baseToken?.address;
    const address = typeof rawAddress === "string" ? rawAddress.trim() : "";
    if (pair?.chainId !== "solana" || !address || seen.has(address)) continue;
    seen.add(address);
    tokens.push({ address, source });
  }
  return tokens;
}

function extractSolanaSearchTokens(searchResponse, query) {
  if (!searchResponse || !Array.isArray(searchResponse.pairs)) return [];
  const source = "PAIR_SEARCH:" + String(query || "UNKNOWN").slice(0, 40);
  const seen = new Set();
  const tokens = [];
  for (const pair of searchResponse.pairs) {
    const rawAddress = pair?.baseToken?.address;
    const address = typeof rawAddress === "string" ? rawAddress.trim() : "";
    if (pair?.chainId !== "solana" || !address || seen.has(address)) continue;
    seen.add(address);
    tokens.push({ address, source });
  }
  return tokens;
}

async function mapWithConcurrency(items, limit, mapper) {
  if (!Array.isArray(items)) throw new Error("CONCURRENCY_ITEMS_INVALID");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("CONCURRENCY_LIMIT_INVALID");
  if (typeof mapper !== "function") throw new Error("CONCURRENCY_MAPPER_INVALID");
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}


function extractJupiterDiscoveryTokens(payload, source) {
  if (!Array.isArray(payload)) return [];
  const seen = new Set();
  const tokens = [];
  for (const item of payload) {
    const address = typeof item?.id === "string" ? item.id.trim() : "";
    if (!address || seen.has(address)) continue;
    seen.add(address);
    tokens.push({
      address,
      source,
      organicScore: Number.isFinite(item?.organicScore) &&
        item.organicScore >= 0 && item.organicScore <= 100 ? item.organicScore : null,
      isVerified: typeof item?.isVerified === "boolean" ? item.isVerified : null,
      holderCount: Number.isSafeInteger(item?.holderCount) && item.holderCount >= 0
        ? item.holderCount : null
    });
  }
  return tokens;
}



const DEXPAPRIKA_API_BASE_URL = "https://api.dexpaprika.com";

function extractDexPaprikaNewPoolTokens(payload, source = "DEXPAPRIKA_NEW_POOLS") {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Array.isArray(payload.results)) return [];
  const seen = new Set();
  const tokens = [];
  const quoteTokens = new Set(SETTINGS.preferredQuoteTokens);
  for (const pool of payload.results) {
    if (pool?.chain !== "solana" || !Array.isArray(pool.tokens)) continue;
    for (const token of pool.tokens) {
      const address = typeof token?.id === "string" ? token.id.trim() : "";
      if (token?.chain !== "solana" || !isValidSolanaAddress(address) ||
          quoteTokens.has(address) || seen.has(address)) continue;
      seen.add(address);
      tokens.push({ address, source });
    }
  }
  return tokens;
}

async function fetchDexPaprikaNewPoolFeed() {
  if (!SETTINGS.useDexPaprikaDiscovery) {
    return tagDiscoveryFeed([], "DEXPAPRIKA_NEW_POOLS", "DISABLED");
  }
  const configuredPages = Number.isSafeInteger(SETTINGS.dexPaprikaMaxPages)
    ? Math.max(1, Math.min(8, SETTINGS.dexPaprikaMaxPages)) : 1;
  const apiKey = typeof process.env.DEXPAPRIKA_API_KEY === "string"
    ? process.env.DEXPAPRIKA_API_KEY.trim() : "";
  // Keyless search is first-page-only. Free keys allow five pages per search;
  // cap at five because the configured key's plan is not known to the bot.
  const maxPages = apiKey ? Math.min(5, configuredPages) : 1;
  const baseUrl = DEXPAPRIKA_API_BASE_URL +
    "/networks/solana/pools/search?order_by=created_at&sort=desc&limit=100&created_after=-24h&liquidity_usd_min=50000";
  const headers = apiKey ? { Authorization: apiKey } : {};
  const pools = [];
  let cursor = null;
  let pagesFetched = 0;
  let paginationLimitedByCredentials = false;
  let hasMorePages = false;
  for (let page = 0; page < maxPages; page++) {
    const url = cursor ? baseUrl + "&cursor=" + encodeURIComponent(cursor) : baseUrl;
    try {
      const payload = await fetchJSON(url, headers);
      pagesFetched++;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
          !Array.isArray(payload.results)) {
        const status = pools.length ? "PARTIAL" : "INVALID_RESPONSE";
        return tagDiscoveryFeed(extractDexPaprikaNewPoolTokens({ results: pools }),
          "DEXPAPRIKA_NEW_POOLS", status, "DEXPAPRIKA_NEW_POOLS_RESPONSE_INVALID",
          { pagesFetched, credentialMode: apiKey ? "KEY_CONFIGURED" : "KEYLESS" });
      }
      pools.push(...payload.results);
      hasMorePages = payload.has_next_page === true;
      if (!hasMorePages) break;
      if (typeof payload.next_cursor !== "string" || !payload.next_cursor.trim()) {
        return tagDiscoveryFeed(extractDexPaprikaNewPoolTokens({ results: pools }),
          "DEXPAPRIKA_NEW_POOLS", "PARTIAL", "DEXPAPRIKA_NEXT_CURSOR_MISSING",
          { pagesFetched, hasMorePages: true, credentialMode: apiKey ? "KEY_CONFIGURED" : "KEYLESS" });
      }
      if (!apiKey) {
        paginationLimitedByCredentials = true;
        break;
      }
      if (page + 1 >= maxPages) break;
      cursor = payload.next_cursor;
    } catch (error) {
      const message = getErrorMessage(error);
      console.error("DexPaprika new-pool discovery failed:", message);
      return tagDiscoveryFeed(extractDexPaprikaNewPoolTokens({ results: pools }),
        "DEXPAPRIKA_NEW_POOLS", pools.length ? "PARTIAL" : "FAILED", message,
        { pagesFetched, credentialMode: apiKey ? "KEY_CONFIGURED" : "KEYLESS" });
    }
  }
  return tagDiscoveryFeed(
    extractDexPaprikaNewPoolTokens({ results: pools }),
    "DEXPAPRIKA_NEW_POOLS",
    pools.length ? "OK" : "EMPTY",
    null,
    {
      pagesFetched,
      hasMorePages,
      paginationLimitedByCredentials,
      credentialMode: apiKey ? "KEY_CONFIGURED" : "KEYLESS",
      pageLimit: maxPages
    }
  );
}

function extractGeckoTerminalNewPoolTokens(payload, source = "GECKOTERMINAL_NEW_POOLS") {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Array.isArray(payload.data)) return [];
  const seen = new Set();
  const tokens = [];
  const quoteTokens = new Set(SETTINGS.preferredQuoteTokens);
  for (const pool of payload.data) {
    const relationships = pool?.relationships;
    for (const side of ["base_token", "quote_token"]) {
      const rawId = relationships?.[side]?.data?.id;
      if (typeof rawId !== "string" || !rawId.startsWith("solana_")) continue;
      const address = rawId.slice("solana_".length);
      if (!isValidSolanaAddress(address) || quoteTokens.has(address) || seen.has(address)) continue;
      seen.add(address);
      tokens.push({ address, source });
    }
  }
  return tokens;
}

async function fetchGeckoTerminalNewPoolFeed() {
  if (!SETTINGS.useGeckoTerminalDiscovery) {
    return tagDiscoveryFeed([], "GECKOTERMINAL_NEW_POOLS", "DISABLED");
  }
  const maxPages = Number.isSafeInteger(SETTINGS.geckoTerminalMaxPages)
    ? Math.max(1, Math.min(8, SETTINGS.geckoTerminalMaxPages)) : 1;
  const pageDelayMs = Number.isFinite(SETTINGS.geckoTerminalPageDelayMs)
    ? Math.max(0, Math.min(60_000, SETTINGS.geckoTerminalPageDelayMs)) : 7_000;
  const pools = [];
  let pagesFetched = 0;
  for (let page = 1; page <= maxPages; page++) {
    // Seven seconds between pages stays below the public API's approximate
    // ten-calls-per-minute limit and leaves headroom for shared-IP traffic.
    if (page > 1) await wait(pageDelayMs);
    const url = GECKOTERMINAL_API_BASE_URL +
      "/networks/solana/new_pools?page=" + page + "&include=base_token,quote_token";
    try {
      const payload = await fetchJSON(url, {
        Accept: "application/json;version=20230203"
      });
      pagesFetched++;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
          !Array.isArray(payload.data)) {
        const status = pools.length ? "PARTIAL" : "INVALID_RESPONSE";
        return tagDiscoveryFeed(
          extractGeckoTerminalNewPoolTokens({ data: pools }),
          "GECKOTERMINAL_NEW_POOLS", status, "GECKOTERMINAL_NEW_POOLS_RESPONSE_INVALID_PAGE_" + page,
          { pagesFetched, pageDelayMs, rateLimitPolicy: "ONE_REQUEST_PER_7_SECONDS" }
        );
      }
      pools.push(...payload.data);
      if (payload.data.length === 0) break;
    } catch (error) {
      const message = getErrorMessage(error);
      console.error("GeckoTerminal new-pool discovery failed:", message);
      return tagDiscoveryFeed(
        extractGeckoTerminalNewPoolTokens({ data: pools }),
        "GECKOTERMINAL_NEW_POOLS", pools.length ? "PARTIAL" : "FAILED", message,
        { pagesFetched, failedPage: page, pageDelayMs, rateLimitPolicy: "ONE_REQUEST_PER_7_SECONDS" }
      );
    }
  }
  return tagDiscoveryFeed(
    extractGeckoTerminalNewPoolTokens({ data: pools }),
    "GECKOTERMINAL_NEW_POOLS",
    pools.length ? "OK" : "EMPTY",
    null,
    { pagesFetched, pageDelayMs, rateLimitPolicy: "ONE_REQUEST_PER_7_SECONDS" }
  );
}

async function fetchJupiterDiscoveryFeeds() {
  if (!SETTINGS.useJupiterTokenDiscovery) {
    return JUPITER_DISCOVERY_ENDPOINTS.map(endpoint => tagDiscoveryFeed([], endpoint.source, "DISABLED"));
  }
  const apiKey = process.env.JUPITER_API_KEY;
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    console.log("Jupiter Token API discovery skipped: JUPITER_API_KEY is not configured.");
    return JUPITER_DISCOVERY_ENDPOINTS.map(endpoint => tagDiscoveryFeed([], endpoint.source, "SKIPPED_NO_API_KEY"));
  }

  const feeds = [];
  // Jupiter's free production tier starts at 1 request/second. Keep this
  // provider serial and paced so discovery does not burst past the free limit.
  for (let index = 0; index < JUPITER_DISCOVERY_ENDPOINTS.length; index++) {
    if (index > 0) await wait(1_000);
    const endpoint = JUPITER_DISCOVERY_ENDPOINTS[index];
    try {
      const payload = await fetchJSON(
        JUPITER_TOKENS_API_BASE + endpoint.path,
        { "x-api-key": apiKey.trim() }
      );
      const items = extractJupiterDiscoveryTokens(payload, endpoint.source);
      feeds.push(tagDiscoveryFeed(items, endpoint.source, Array.isArray(payload) ? "OK" : "INVALID_RESPONSE",
        Array.isArray(payload) ? null : "JUPITER_DISCOVERY_RESPONSE_NOT_ARRAY"));
    } catch (error) {
      const message = getErrorMessage(error);
      console.error("Jupiter discovery feed failed:", endpoint.source, message);
      feeds.push(tagDiscoveryFeed([], endpoint.source, "FAILED", message));
    }
  }
  return feeds;
}

async function fetchSearchDiscoveryFeeds() {
  const results = await mapWithConcurrency(SETTINGS.searchDiscoveryQueries, 3, async query => {
    try {
      const payload = await fetchJSON(
        `${API_BASE}/latest/dex/search?q=${encodeURIComponent(query)}`
      );
      const items = extractSolanaSearchTokens(payload, query);
      return tagDiscoveryFeed(items, "PAIR_SEARCH:" + query,
        Array.isArray(payload?.pairs) ? "OK" : "INVALID_RESPONSE",
        Array.isArray(payload?.pairs) ? null : "PAIR_SEARCH_RESPONSE_INVALID");
    } catch (error) {
      const message = getErrorMessage(error);
      console.error("Pair search discovery failed:", query, message);
      return tagDiscoveryFeed([], "PAIR_SEARCH:" + query, "FAILED", message);
    }
  });
  return results;
}

async function fetchTrendingMetaFeed() {
  try {
    const metas = await fetchJSON(`${API_BASE}/metas/trending/v1`);
    if (!Array.isArray(metas)) return tagDiscoveryFeed([], "TRENDING_META", "INVALID_RESPONSE", "TRENDING_META_RESPONSE_NOT_ARRAY");
    const selected = metas
      .filter(meta => meta && typeof meta.slug === "string" && meta.slug)
      .slice(0, SETTINGS.maxTrendingMetasToFetch);
    let failedDetails = 0;
    const results = await mapWithConcurrency(selected, 3, async meta => {
      try {
        const detail = await fetchJSON(
          `${API_BASE}/metas/meta/v1/${encodeURIComponent(meta.slug)}`
        );
        return extractSolanaMetaTokens(detail, meta.slug);
      } catch (error) {
        failedDetails++;
        console.error("Trending meta feed failed:", String(meta.slug).slice(0, 80), getErrorMessage(error));
        return [];
      }
    });
    return tagDiscoveryFeed(results.flat(), "TRENDING_META",
      failedDetails ? "PARTIAL" : "OK",
      failedDetails ? failedDetails + " meta detail request(s) failed" : null);
  } catch (error) {
    const message = getErrorMessage(error);
    console.error("Trending meta discovery failed:", message);
    return tagDiscoveryFeed([], "TRENDING_META", "FAILED", message);
  }
}

function getManualWatchlist() {
  const raw = process.env.WATCHLIST_TOKENS || "";

  return tagDiscoveryFeed(raw
    .split(",")
    .map(address => address.trim())
    .filter(Boolean)
    .map(address => ({
      address,
      source: "MANUAL_WATCHLIST"
    })), "MANUAL_WATCHLIST");
}

function buildDiscoveryCoverage(queues, limit = SETTINGS.maxTokensToCheck) {
  if (!Array.isArray(queues) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("DISCOVERY_QUEUE_OR_LIMIT_INVALID");
  }

  const seen = new Set();
  let rawEntries = 0;
  const sources = queues.map((queue, index) => {
    const items = Array.isArray(queue) ? queue : [];
    const rawCount = Number.isSafeInteger(queue?.diagnostic?.rawCount) &&
      queue.diagnostic.rawCount >= items.length
      ? queue.diagnostic.rawCount : items.length;
    // Invalid rows are a subset of raw rows omitted from the filtered queue.
    // Clamp provider diagnostics so inconsistent counters cannot inflate coverage.
    const rejectedCapacity = Math.max(0, rawCount - items.length);
    const reportedInvalidCount = Number.isSafeInteger(queue?.diagnostic?.invalidAddressCount)
      ? Math.max(0, queue.diagnostic.invalidAddressCount) : 0;
    const invalidAddressCount = Math.min(rejectedCapacity, reportedInvalidCount);
    rawEntries += rawCount;
    const source = items.find(item => item && typeof item === "object" && item.source)?.source
      || items.source || queue?.diagnostic?.source || "DISCOVERY_QUEUE_" + (index + 1);
    const local = new Set();
    for (const item of items) {
      const rawAddress = typeof item === "string" ? item : item?.address;
      const address = typeof rawAddress === "string" ? rawAddress.trim() : "";
      if (address) local.add(address);
    }
    let newUniqueAddresses = 0;
    for (const address of local) {
      if (seen.has(address)) continue;
      seen.add(address);
      newUniqueAddresses++;
    }
    return {
      source,
      rawEntries: rawCount,
      validEntries: items.length,
      invalidAddressCount,
      uniqueWithinSource: local.size,
      newUniqueAddresses,
      overlapsWithEarlierSources: local.size - newUniqueAddresses
    };
  });

  const uniqueBeforeCap = seen.size;
  const selectedUnique = Math.min(uniqueBeforeCap, limit);
  const invalidAddressCount = sources.reduce((sum, source) => sum + source.invalidAddressCount, 0);
  return {
    target: limit,
    rawEntries,
    validEntries: sources.reduce((sum, source) => sum + source.validEntries, 0),
    invalidAddressCount,
    uniqueBeforeCap,
    selectedUnique,
    shortfall: Math.max(0, limit - selectedUnique),
    capReached: uniqueBeforeCap >= limit,
    sources
  };
}

function selectBalancedAddresses(queues, limit = SETTINGS.maxTokensToCheck, rotationWindow = Math.floor(Date.now() / SETTINGS.discoveryRotationIntervalMs)) {
  if (!Array.isArray(queues) || !Number.isInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(rotationWindow) || rotationWindow < 0) {
    throw new Error("DISCOVERY_QUEUE_OR_LIMIT_INVALID");
  }
  // Treat malformed individual provider queues as empty. A null or string
  // feed must never crash selection or be interpreted as a list of addresses.
  const sourcePriority = source => {
    const name = String(source || "").toUpperCase();
    if (name.includes("MANUAL_WATCHLIST")) return 0;
    if (name.includes("JUPITER_RECENT") || name.includes("GECKOTERMINAL_NEW_POOLS")) return 1;
    if (name.includes("LATEST_PROFILES")) return 2;
    if (name.includes("DEXPAPRIKA_NEW_POOLS")) return 3;
    if (name.includes("RECENT_PROFILE_UPDATES")) return 4;
    if (name.includes("COMMUNITY_TAKEOVERS")) return 5;
    if (name.includes("LATEST_BOOSTS")) return 6;
    return 6;
  };
  // Fresh feeds keep priority but rotate within their result sets. The manual
  // watchlist stays stable; broad feeds rotate to avoid repeatedly scanning
  // only the first rows of each provider response.
  const normalizedQueues = queues.map(queue => Array.isArray(queue) ? queue : [])
    .map((items, index) => {
      const source = queues[index]?.source || queues[index]?.diagnostic?.source;
      const priority = sourcePriority(source);
      const isManualWatchlist = String(source || "").toUpperCase().includes("MANUAL_WATCHLIST");
      // Advance by one slot per scan window so every provider row is
      // eventually visited, regardless of the queue length's factors.
      const rotationOffset = isManualWatchlist || items.length < 2
        ? 0 : (rotationWindow + index) % items.length;
      return { items, index, priority, rotationOffset, visited: 0 };
    })
    .sort((a, b) => a.priority - b.priority || a.index - b.index);
  const seen = new Set();
  const addresses = [];
  const selectedByQueue = normalizedQueues.map(() => 0);
  const cursors = normalizedQueues.map(entry => entry.rotationOffset);
  while (addresses.length < limit) {
    let addedThisRound = false;
    for (let feedIndex = 0; feedIndex < normalizedQueues.length; feedIndex++) {
      const entry = normalizedQueues[feedIndex];
      const queue = entry.items;
      while (entry.visited < queue.length) {
        const item = queue[cursors[feedIndex]];
        cursors[feedIndex] = (cursors[feedIndex] + 1) % queue.length;
        entry.visited++;
        const rawAddress = typeof item === "string" ? item : item?.address;
        const address = typeof rawAddress === "string" ? rawAddress.trim() : "";
        if (!address || seen.has(address)) continue;
        seen.add(address);
        addresses.push(address);
        selectedByQueue[feedIndex]++;
        addedThisRound = true;
        break;
      }
      if (addresses.length >= limit) break;
    }
    if (!addedThisRound) break;
  }
  const selectedCountsByOriginalQueue = new Array(queues.length).fill(0);
  normalizedQueues.forEach((entry, sortedIndex) => {
    selectedCountsByOriginalQueue[entry.index] = selectedByQueue[sortedIndex];
  });
  Object.defineProperty(addresses, "sourceCounts", {
    value: Object.freeze(queues.map((queue, index) => Object.freeze({
      source: queue?.source || queue?.diagnostic?.source || "DISCOVERY_QUEUE_" + (index + 1),
      selectedCount: selectedCountsByOriginalQueue[index]
    }))),
    enumerable: false
  });
  return addresses;
}

async function runDiscoveryTasks(tasks) {
  if (!Array.isArray(tasks)) throw new Error("DISCOVERY_TASK_LIST_INVALID");
  const settled = await Promise.allSettled(tasks.map(task =>
    Promise.resolve().then(() => task.run())
  ));
  return settled.map((result, index) => {
    if (result.status === "fulfilled" && Array.isArray(result.value)) return result.value;
    const source = tasks[index]?.source || "DISCOVERY_TASK_" + (index + 1);
    const error = result.status === "rejected"
      ? result.reason
      : new Error("DISCOVERY_TASK_RESPONSE_NOT_ARRAY");
    const message = getErrorMessage(error, "DISCOVERY_TASK_FAILED").slice(0, 180);
    console.error("Discovery task failed:", source, message);
    return tagDiscoveryFeed([], source, result.status === "rejected" ? "FAILED" : "INVALID_RESPONSE", message);
  });
}
async function runDiscoveryGroup(source, task) {
  try {
    const result = await task();
    if (!Array.isArray(result)) {
      return [tagDiscoveryFeed([], source, "INVALID_RESPONSE", "DISCOVERY_GROUP_RESPONSE_NOT_ARRAY")];
    }
    return result;
  } catch (error) {
    const message = getErrorMessage(error, "DISCOVERY_GROUP_FAILED").slice(0, 180);
    console.error("Discovery group failed:", source, message);
    return [tagDiscoveryFeed([], source, "FAILED", message)];
  }
}

function normalizeDiscoverySources(sources) {
  if (!Array.isArray(sources)) return [];
  return [...new Set(sources
    .filter(source => typeof source === "string")
    .map(source => source.trim())
    .filter(Boolean))];
}

function normalizeJupiterMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  return {
    organicScore: Number.isFinite(metadata.organicScore) && metadata.organicScore >= 0 && metadata.organicScore <= 100
      ? metadata.organicScore : null,
    isVerified: typeof metadata.isVerified === "boolean" ? metadata.isVerified : null,
    holderCount: Number.isSafeInteger(metadata.holderCount) && metadata.holderCount >= 0
      ? metadata.holderCount : null
  };
}

async function discoverTokens() {
  console.log("\nDISCOVERING SOLANA TOKENS...");

  // Isolate provider families so one unexpected rejection cannot discard
  // valid discovery results returned by the other providers.
  const [feeds, searchFeeds, jupiterFeeds, dexPaprikaFeeds, geckoTerminalFeeds] = await Promise.all([
    runDiscoveryTasks([
      { source: "LATEST_PROFILES", run: () => fetchDiscoveryFeed("LATEST_PROFILES", SETTINGS.useLatestProfiles, `${API_BASE}/token-profiles/latest/v1`) },
      { source: "LATEST_BOOSTS", run: () => fetchDiscoveryFeed("LATEST_BOOSTS", SETTINGS.useLatestBoosts, `${API_BASE}/token-boosts/latest/v1`) },
      { source: "TOP_BOOSTS", run: () => fetchDiscoveryFeed("TOP_BOOSTS", SETTINGS.useTopBoosts, `${API_BASE}/token-boosts/top/v1`) },
      { source: "COMMUNITY_TAKEOVERS", run: () => fetchDiscoveryFeed("COMMUNITY_TAKEOVERS", SETTINGS.useCommunityTakeovers, `${API_BASE}/community-takeovers/latest/v1`) },
      { source: "RECENT_PROFILE_UPDATES", run: () => fetchDiscoveryFeed("RECENT_PROFILE_UPDATES", SETTINGS.useRecentProfileUpdates, `${API_BASE}/token-profiles/recent-updates/v1`) },
      { source: "LATEST_ADS", run: () => fetchDiscoveryFeed("LATEST_ADS", SETTINGS.useLatestAds, `${API_BASE}/ads/latest/v1`) },
      { source: "TRENDING_META", run: fetchTrendingMetaFeed }
    ]),
    runDiscoveryGroup("DEXSCREENER_SEARCH", fetchSearchDiscoveryFeeds),
    runDiscoveryGroup("JUPITER_DISCOVERY", fetchJupiterDiscoveryFeeds),
    runDiscoveryGroup("DEXPAPRIKA_NEW_POOLS", async () => [await fetchDexPaprikaNewPoolFeed()]),
    runDiscoveryGroup("GECKOTERMINAL_NEW_POOLS", async () => [await fetchGeckoTerminalNewPoolFeed()])
  ]);

  console.log("Discovery feed coverage:", JSON.stringify({ feeds: feeds.map((feed, index) => ({ index, addresses: feed.length })), searchFeeds: searchFeeds.map((feed, index) => ({ query: SETTINGS.searchDiscoveryQueries[index], addresses: feed.length })), jupiterFeeds: jupiterFeeds.map((feed, index) => ({ source: JUPITER_DISCOVERY_ENDPOINTS[index]?.source, addresses: feed.length })), dexPaprikaFeeds: dexPaprikaFeeds.map(feed => ({ source: feed.source || feed.diagnostic?.source, addresses: feed.length })), geckoTerminalFeeds: geckoTerminalFeeds.map(feed => ({ source: feed.source || feed.diagnostic?.source, addresses: feed.length })) }));

  const watchlist = getManualWatchlist();
  const rawQueues = [...feeds, ...searchFeeds, ...jupiterFeeds, ...dexPaprikaFeeds, ...geckoTerminalFeeds, watchlist];
  // Reject malformed public keys before they consume discovery capacity or trigger market-data requests.
  const queues = rawQueues.map(filterValidDiscoveryQueue);
  const all = queues.flat();

  const sourceMap = new Map();
  for (const item of all) {
    const existing = sourceMap.get(item.address) || [];
    existing.push(item.source);
    sourceMap.set(item.address, unique(existing));
  }
  const jupiterMetadataMap = new Map();
  for (const item of jupiterFeeds.flat()) {
    if (!item?.address) continue;
    const existing = jupiterMetadataMap.get(item.address) || {
      organicScore: null, isVerified: null, holderCount: null
    };
    const incoming = normalizeJupiterMetadata(item);
    jupiterMetadataMap.set(item.address, {
      organicScore: incoming.organicScore ?? existing.organicScore,
      isVerified: incoming.isVerified ?? existing.isVerified,
      holderCount: incoming.holderCount ?? existing.holderCount
    });
  }

  const coverage = buildDiscoveryCoverage(queues, SETTINGS.maxTokensToCheck);
  console.log("DISCOVERY COVERAGE:", JSON.stringify(coverage));

  // DexScreener's search endpoint does not expose a page/cursor parameter.
  // Deeper coverage is therefore collected through additional targeted
  // search queries plus more individual trending-meta detail requests.
  // Round-robin prevents any one source from consuming the entire 2,000-token cap.
  const addresses = selectBalancedAddresses(
    queues,
    SETTINGS.maxTokensToCheck
  );
  const selectedBySource = addresses.sourceCounts || [];
  const discoveryDiagnostics = queues.map((queue, index) => ({
    ...queue.diagnostic,
    selectedCount: selectedBySource[index]?.selectedCount || 0
  }));

  console.log(
    `Discovered ${addresses.length} unique token addresses.`
  );

  const discovered = addresses.map(address => ({
    address,
    discoverySources: sourceMap.get(address) || [],
    jupiterMetadata: jupiterMetadataMap.get(address) || null
  }));
  Object.defineProperty(discovered, "discoveryCoverage", {
    value: coverage, enumerable: false
  });
  Object.defineProperty(discovered, "discoveryDiagnostics", {
    value: Object.freeze(discoveryDiagnostics), enumerable: false
  });
  return discovered;
}

// =======================================================
// 5. BATCH MARKET DATA
// =======================================================

async function fetchTokenBatch(addresses) {
  if (!addresses.length) return [];

  const url =
    `${API_BASE}/tokens/v1/solana/` +
    addresses.join(",");

  const data = await fetchJSON(url);
  if (!Array.isArray(data)) throw new Error("MARKET_DATA_RESPONSE_NOT_ARRAY");
  return data;
}

async function crossCheckJupiterPrices(candidates, {
  apiKey = process.env.JUPITER_API_KEY,
  fetcher = fetchJSON
} = {}) {
  if (!Array.isArray(candidates)) throw new Error("JUPITER_PRICE_CROSSCHECK_CANDIDATES_INVALID");
  const limit = Number.isSafeInteger(SETTINGS.jupiterPriceCrossCheckLimit)
    ? Math.max(0, Math.min(50, SETTINGS.jupiterPriceCrossCheckLimit)) : 0;
  const targets = candidates
    .filter(token => token && token.eligible === true && isValidSolanaAddress(token.address))
    .slice(0, limit);
  if (!targets.length) {
    return { status: "SKIPPED_NO_ELIGIBLE_CANDIDATES", provider: "JUPITER_PRICE_V3",
      requested: 0, matched: 0, divergent: 0, severeDivergence: 0, results: [] };
  }
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return { status: "SKIPPED_NO_API_KEY", provider: "JUPITER_PRICE_V3",
      requested: targets.length, matched: 0, divergent: 0, severeDivergence: 0, results: [] };
  }
  const url = "https://api.jup.ag/price/v3?ids=" +
    targets.map(token => token.address).join(",");
  let payload;
  try {
    payload = await fetcher(url, { "x-api-key": apiKey.trim() });
  } catch (error) {
    return { status: "FAILED", provider: "JUPITER_PRICE_V3",
      requested: targets.length, matched: 0, divergent: 0, severeDivergence: 0,
      error: getErrorMessage(error, "JUPITER_PRICE_CROSSCHECK_FAILED"), results: [] };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: "INVALID_RESPONSE", provider: "JUPITER_PRICE_V3",
      requested: targets.length, matched: 0, divergent: 0, severeDivergence: 0, results: [] };
  }
  const results = [];
  for (const token of targets) {
    const reference = payload[token.address];
    const localPrice = number(token.priceUsd ?? token.price, NaN);
    const referencePrice = number(reference?.usdPrice, NaN);
    if (!Number.isFinite(localPrice) || localPrice <= 0 ||
        !Number.isFinite(referencePrice) || referencePrice <= 0) {
      results.push({ address: token.address, status: "NO_REFERENCE_PRICE" });
      continue;
    }
    const divergencePercent = Number((Math.abs(localPrice - referencePrice) /
      referencePrice * 100).toFixed(3));
    const status = divergencePercent >= SETTINGS.jupiterPriceDivergenceSeverePercent
      ? "SEVERE_DIVERGENCE"
      : divergencePercent >= SETTINGS.jupiterPriceDivergenceWarningPercent
        ? "DIVERGENT" : "ALIGNED";
    results.push({
      address: token.address, status, localPriceUsd: localPrice,
      referencePriceUsd: referencePrice, divergencePercent,
      referenceBlockId: Number.isSafeInteger(reference.blockId) ? reference.blockId : null
    });
  }
  const matched = results.filter(item => item.status !== "NO_REFERENCE_PRICE").length;
  const divergent = results.filter(item =>
    item.status === "DIVERGENT" || item.status === "SEVERE_DIVERGENCE").length;
  const severeDivergence = results.filter(item => item.status === "SEVERE_DIVERGENCE").length;
  return {
    status: matched === targets.length ? "COMPLETE" : "PARTIAL",
    provider: "JUPITER_PRICE_V3", requested: targets.length,
    matched, missing: targets.length - matched, divergent, severeDivergence, results
  };
}

async function fetchAllMarketPairs(tokens, { selectFallbackTokens = null } = {}) {
  if (!Array.isArray(tokens)) throw new Error("MARKET_DATA_TOKEN_LIST_INVALID");
  if (tokens.some(token => !token || typeof token !== "object" || Array.isArray(token))) {
    throw new Error("MARKET_DATA_TOKEN_ENTRY_INVALID");
  }
  if (tokens.some(token => !isValidSolanaAddress(token.address))) {
    throw new Error("MARKET_DATA_TOKEN_ADDRESS_INVALID");
  }
  if (!Number.isInteger(SETTINGS.batchSize) || SETTINGS.batchSize < 1) {
    throw new Error("MARKET_DATA_BATCH_SIZE_INVALID");
  }
  const uniqueTokens = [...new Map(tokens.map(token => [token.address, token])).values()];
  const batches = [];
  for (let i = 0; i < uniqueTokens.length; i += SETTINGS.batchSize) {
    batches.push(uniqueTokens.slice(i, i + SETTINGS.batchSize));
  }

  const allPairs = [];
  const failedBatches = [];
  let completedBatches = 0;
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    console.log(`Fetching market batch ${i + 1}/${batches.length}...`);
    try {
      const pairs = await fetchTokenBatch(batch.map(token => token.address));
      if (!Array.isArray(pairs)) throw new Error("MARKET_DATA_RESPONSE_NOT_ARRAY");
      allPairs.push(...pairs);
      completedBatches++;
    } catch (error) {
      const message = getErrorMessage(error, "MARKET_DATA_BATCH_FAILED");
      console.error(`Batch ${i + 1} failed:`, message);
      failedBatches.push({
        batch: i + 1,
        requestedTokens: batch.length,
        reason: message
      });
    }
    if (i < batches.length - 1) await wait(300);
  }

  // A second bounded pass recovers transient batch-level outages without
  // multiplying requests for batches that already succeeded.
  const recoveryAttempts = Number.isSafeInteger(SETTINGS.batchRecoveryAttempts)
    ? Math.max(0, Math.min(2, SETTINGS.batchRecoveryAttempts)) : 0;
  const recoveryDelay = Number.isFinite(SETTINGS.batchRecoveryDelayMs)
    ? Math.max(0, Math.min(5_000, SETTINGS.batchRecoveryDelayMs)) : 500;
  const recoveredBatchNumbers = new Set();
  for (const failed of [...failedBatches]) {
    const batch = batches[failed.batch - 1];
    for (let attempt = 1; attempt <= recoveryAttempts; attempt++) {
      if (recoveryDelay > 0) await wait(recoveryDelay);
      try {
        const pairs = await fetchTokenBatch(batch.map(token => token.address));
        if (!Array.isArray(pairs)) throw new Error("MARKET_DATA_RESPONSE_NOT_ARRAY");
        allPairs.push(...pairs);
        completedBatches++;
        recoveredBatchNumbers.add(failed.batch);
        const index = failedBatches.indexOf(failed);
        if (index >= 0) failedBatches.splice(index, 1);
        break;
      } catch (error) {
        failed.reason = getErrorMessage(error, "MARKET_DATA_BATCH_RECOVERY_FAILED");
        failed.recoveryAttempts = attempt;
      }
    }
  }

  // The batch endpoint can omit pools for a mint even when the token has
  // indexed liquidity. Recover a bounded number through DexScreener's
  // documented per-token pools endpoint; never infer a pair or price.
  const matchedMints = new Set(allPairs
    .filter(pair => pair?.chainId === "solana" &&
      isValidSolanaAddress(pair?.baseToken?.address) &&
      isValidSolanaAddress(pair?.pairAddress) &&
      number(pair?.priceUsd) > 0)
    .map(pair => pair.baseToken.address));
  const unresolved = uniqueTokens.filter(token => !matchedMints.has(token.address));
  const fallbackLimit = Number.isSafeInteger(SETTINGS.maxFallbackTokenLookups) &&
    SETTINGS.maxFallbackTokenLookups > 0 ? SETTINGS.maxFallbackTokenLookups : 0;
  const fallbackTokens = typeof selectFallbackTokens === "function"
    ? await selectFallbackTokens(unresolved, fallbackLimit)
    : unresolved.slice(0, fallbackLimit);
  if (!Array.isArray(fallbackTokens) || fallbackTokens.length > fallbackLimit ||
      fallbackTokens.some(token => !unresolved.some(item => item.address === token?.address)) ||
      new Set(fallbackTokens.map(token => token.address)).size !== fallbackTokens.length) {
    throw new Error("MARKET_DATA_FALLBACK_SELECTION_INVALID");
  }
  const fallbackFailures = [];
  const fallbackNoPairAddresses = new Set();
  const fallbackResolvedAddresses = new Set();
  let fallbackResolvedTokens = 0;
  let fallbackCheckedTokens = 0;

  if (fallbackTokens.length) {
    console.log(`Running per-token market fallback for ${fallbackTokens.length} unresolved mints...`);
    const fallbackResults = await mapWithConcurrency(
      fallbackTokens,
      Math.max(1, Math.min(
        Number.isSafeInteger(SETTINGS.fallbackLookupConcurrency)
          ? SETTINGS.fallbackLookupConcurrency : 1,
        fallbackTokens.length
      )),
      async token => {
        try {
          const pairs = await fetchJSON(
            `${API_BASE}/token-pairs/v1/solana/${token.address}`
          );
          if (!Array.isArray(pairs)) {
            throw new Error("MARKET_DATA_FALLBACK_RESPONSE_NOT_ARRAY");
          }
          const validPairs = pairs.filter(pair =>
            pair?.chainId === "solana" &&
            pair?.baseToken?.address === token.address &&
            isValidSolanaAddress(pair?.pairAddress) &&
            number(pair?.priceUsd) > 0
          );
          return { token, pairs: validPairs, error: null };
        } catch (error) {
          return {
            token,
            pairs: [],
            error: getErrorMessage(error, "MARKET_DATA_FALLBACK_FAILED")
          };
        }
      }
    );

    for (const result of fallbackResults) {
      if (result.error) {
        fallbackFailures.push({
          address: result.token.address,
          reason: result.error
        });
      } else {
        fallbackCheckedTokens++;
        if (result.pairs.length) {
          allPairs.push(...result.pairs);
          fallbackResolvedTokens++;
          fallbackResolvedAddresses.add(result.token.address);
        } else {
          fallbackNoPairAddresses.add(result.token.address);
        }
      }
    }
  }

  const fallbackPendingCount = unresolved.length - fallbackTokens.length;
  const fallbackCoverageComplete =
    fallbackPendingCount === 0 && fallbackFailures.length === 0;

  const requestedMintSet = new Set(uniqueTokens.map(token => token.address));
  const finalMatchedMints = new Set(allPairs
    .filter(pair => pair?.chainId === "solana" &&
      isValidSolanaAddress(pair?.baseToken?.address) &&
      isValidSolanaAddress(pair?.pairAddress) &&
      number(pair?.priceUsd) > 0 &&
      requestedMintSet.has(pair.baseToken.address))
    .map(pair => pair.baseToken.address));
  const unresolvedAddresses = new Set([
    ...unresolved.filter(token => !fallbackTokens.some(fallback => fallback.address === token.address))
      .map(token => token.address),
    ...fallbackFailures.map(item => item.address)
  ]);
  const noPairAddresses = new Set(uniqueTokens
    .filter(token => !finalMatchedMints.has(token.address) && !unresolvedAddresses.has(token.address))
    .map(token => token.address));
  const fallbackAccountingConsistent =
    fallbackCheckedTokens === fallbackTokens.length &&
    fallbackNoPairAddresses.size === fallbackCheckedTokens - fallbackResolvedTokens &&
    [...fallbackNoPairAddresses].every(address => noPairAddresses.has(address)) &&
    [...fallbackResolvedAddresses].every(address => finalMatchedMints.has(address));
  const unresolvedCoverageCount = unresolvedAddresses.size;

  Object.defineProperty(allPairs, "marketDataCoverage", {
    value: Object.freeze({
      requestedTokens: uniqueTokens.length,
      matchedTokens: finalMatchedMints.size,
      noPairTokens: noPairAddresses.size,
      unresolvedTokens: unresolvedCoverageCount,
      batchSize: SETTINGS.batchSize,
      totalBatches: batches.length,
      completedBatches,
      failedBatchCount: failedBatches.length,
      failedBatches,
      recoveredBatchCount: recoveredBatchNumbers.size,
      fallbackRequested: fallbackTokens.length,
      fallbackCheckedTokens,
      fallbackResolvedTokens,
      fallbackNoPairTokens: fallbackNoPairAddresses.size,
      fallbackAccountingConsistent,
      fallbackFailedCount: fallbackFailures.length,
      fallbackFailures,
      fallbackPendingCount,
      receivedPairs: allPairs.length,
      complete: failedBatches.length === 0 && fallbackCoverageComplete &&
        fallbackAccountingConsistent &&
        finalMatchedMints.size + noPairAddresses.size + unresolvedCoverageCount === uniqueTokens.length
    }),
    enumerable: false
  });
  return allPairs;
}

// =======================================================
// 6. PAIR QUALITY
// =======================================================

function getPairQuality(pair) {
  return scorePairForSelection(pair, SETTINGS.preferredQuoteTokens);
}

function getRequiredMarketMetricCompleteness(pair) {
  const hasNonNegativeMetric = value =>
    value !== null && value !== undefined && value !== "" &&
    !hasInvalidProviderMetric(value);
  const periods = ["m5", "h1", "h6"];
  let completeness = 0;
  for (const period of periods) {
    if (hasNonNegativeMetric(pair?.volume?.[period])) completeness++;
    if (hasNonNegativeMetric(pair?.txns?.[period]?.buys)) completeness++;
    if (hasNonNegativeMetric(pair?.txns?.[period]?.sells)) completeness++;
    if (optionalNumber(pair?.priceChange?.[period]) !== null) completeness++;
  }
  return completeness;
}

function selectBestPair(pairs) {
  // Malformed provider collections and rows are not executable markets.
  // Ignore them safely so one bad row cannot abort the entire token scan.
  if (!Array.isArray(pairs)) return null;

  // First identify real, priceable Solana pairs without applying the liquidity
  // gate. Applying that gate here incorrectly labels low-liquidity markets as
  // "no pair", hiding the actual rejection reason from scanner diagnostics.
  const validPairs = pairs.filter(pair =>
    pair?.chainId === "solana" &&
    number(pair?.priceUsd) > 0 &&
    isValidSolanaAddress(pair?.baseToken?.address) &&
    isValidSolanaAddress(pair?.pairAddress)
  );

  if (!validPairs.length) return null;

  // Prefer pools that can actually enter the early-entry lane before
  // comparing mature pools. A token can have an old, deep pool and a separate
  // newly-created pool; choosing only by aggregate pair quality hides the
  // fresh market and makes the token appear older than its launch pool.
  const liquidPairs = validPairs.filter(
    pair => number(pair.liquidity?.usd) >= SETTINGS.minLiquidity
  );
  const pool = liquidPairs.length ? liquidPairs : validPairs;
  const freshExecutablePairs = pool.filter(pair => {
    const age = getTokenAgeDetails(pair.pairCreatedAt);
    return age.status === "NEW_LAUNCH" &&
      age.ageHours !== null && age.ageHours <= 24 &&
      number(pair.liquidity?.usd) >= SETTINGS.minQualifiedLiquidity;
  });
  const selectionPool = freshExecutablePairs.length ? freshExecutablePairs : pool;

  // Within the preferred pool, retain the existing quality/depth ranking.
  // This changes pair selection only: buildToken still independently checks
  // every required activity, momentum, liquidity and market-integrity gate.
  selectionPool.sort((a, b) =>
    getRequiredMarketMetricCompleteness(b) - getRequiredMarketMetricCompleteness(a) ||
    getPairQuality(b) - getPairQuality(a) ||
    number(b.liquidity?.usd) - number(a.liquidity?.usd) ||
    number(b.volume?.h24) - number(a.volume?.h24)
  );

  return selectionPool[0];
}

// =======================================================
// 6A. BOUNDED GECKOTERMINAL MARKET-METRIC FALLBACK
// =======================================================

const GECKOTERMINAL_API_BASE_URL = "https://api.geckoterminal.com/api/v2";

function isMissingMarketField(value) {
  return value === null || value === undefined || value === "";
}

function hasMissingShortWindowMetrics(pair) {
  const windows = ["m5", "h1", "h6", "h24"];
  return windows.some(window =>
    isMissingMarketField(pair.volume?.[window]) ||
    isMissingMarketField(pair.txns?.[window]?.buys) ||
    isMissingMarketField(pair.txns?.[window]?.sells) ||
    isMissingMarketField(pair.priceChange?.[window])
  ) || isMissingMarketField(pair.pairCreatedAt);
}

function assignMissingFinite(target, key, value, { allowNegative = false, integer = false } = {}) {
  if (!target || typeof target !== "object" || !isMissingMarketField(target[key])) return false;
  if (typeof value !== "number" && typeof value !== "string") return false;
  if (typeof value === "string" && !value.trim()) return false;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (!allowNegative && parsed < 0) ||
      (integer && !Number.isSafeInteger(parsed))) return false;
  target[key] = parsed;
  return true;
}

function mergeGeckoTerminalPoolMetrics(pair, resource) {
  const attributes = resource?.attributes;
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) return 0;
  const returnedAddress = typeof attributes.address === "string"
    ? attributes.address
    : typeof resource.id === "string" && resource.id.startsWith("solana_")
      ? resource.id.slice("solana_".length) : "";
  if (!isValidSolanaAddress(returnedAddress) || returnedAddress !== pair.pairAddress) return 0;

  let filled = 0;
  pair.volume = pair.volume && typeof pair.volume === "object" ? pair.volume : {};
  pair.txns = pair.txns && typeof pair.txns === "object" ? pair.txns : {};
  pair.priceChange = pair.priceChange && typeof pair.priceChange === "object" ? pair.priceChange : {};
  for (const window of ["m5", "h1", "h6", "h24"]) {
    filled += Number(assignMissingFinite(pair.volume, window, attributes.volume_usd?.[window]));
    const transactions = attributes.transactions?.[window];
    pair.txns[window] = pair.txns[window] && typeof pair.txns[window] === "object"
      ? pair.txns[window] : {};
    filled += Number(assignMissingFinite(pair.txns[window], "buys", transactions?.buys, { integer: true }));
    filled += Number(assignMissingFinite(pair.txns[window], "sells", transactions?.sells, { integer: true }));
    filled += Number(assignMissingFinite(pair.priceChange, window, attributes.price_change_percentage?.[window], { allowNegative: true }));
  }

  if (isMissingMarketField(pair.liquidity?.usd)) {
    const reserve = attributes.reserve_in_usd;
    if (Number.isFinite(Number(reserve)) && Number(reserve) >= 0) {
      pair.liquidity = pair.liquidity && typeof pair.liquidity === "object" ? pair.liquidity : {};
      pair.liquidity.usd = Number(reserve);
      filled++;
    }
  }
  if (isMissingMarketField(pair.pairCreatedAt) && typeof attributes.pool_created_at === "string") {
    const createdAt = Date.parse(attributes.pool_created_at);
    if (Number.isFinite(createdAt) && createdAt > 0) {
      pair.pairCreatedAt = createdAt;
      filled++;
    }
  }
  return filled;
}

async function fetchGeckoTerminalMarketMetrics(pairs) {
  const summary = {
    status: "SKIPPED_NO_CANDIDATES",
    requestedPools: 0,
    matchedPools: 0,
    fieldsFilled: 0,
    failed: false
  };
  if (!SETTINGS.useGeckoTerminalMarketMetrics) {
    summary.status = "DISABLED";
  } else if (!Array.isArray(pairs)) {
    summary.status = "INVALID_PAIR_COLLECTION";
    summary.failed = true;
  } else {
    const candidates = pairs.filter(pair => {
      if (!pair || typeof pair !== "object" || Array.isArray(pair) ||
          pair.chainId !== "solana" || !isValidSolanaAddress(pair.pairAddress) ||
          // Missing liquidity is precisely what this fallback can recover from
          // GeckoTerminal reserve data. Preserve explicit low/zero liquidity as
          // a hard exclusion; only unknown liquidity enters the enrichment lane.
          (!isMissingMarketField(pair.liquidity?.usd) &&
            number(pair.liquidity.usd) < SETTINGS.minQualifiedLiquidity) ||
          (!hasMissingShortWindowMetrics(pair) &&
            !isMissingMarketField(pair.liquidity?.usd))) return false;
      const age = getTokenAgeDetails(pair.pairCreatedAt);
      return (age.status === "NEW_LAUNCH" && age.ageHours <= EARLY_ENTRY_LIMITS.maxPairAgeHours) ||
        age.status === "UNKNOWN";
    }).sort((a, b) =>
      getPairQuality(b) - getPairQuality(a) ||
      number(b.liquidity?.usd) - number(a.liquidity?.usd) ||
      number(b.volume?.h24) - number(a.volume?.h24)
    );
    const maxPools = Number.isSafeInteger(SETTINGS.geckoTerminalMaxMetricPools)
      ? Math.max(0, Math.min(30, SETTINGS.geckoTerminalMaxMetricPools)) : 30;
    const selected = [];
    const seen = new Set();
    for (const pair of candidates) {
      if (maxPools === 0) break;
      if (seen.has(pair.pairAddress)) continue;
      seen.add(pair.pairAddress);
      selected.push(pair);
      if (selected.length >= maxPools) break;
    }
    summary.requestedPools = selected.length;
    if (!selected.length) {
      summary.status = "SKIPPED_NO_CANDIDATES";
    } else {
      try {
        const url = GECKOTERMINAL_API_BASE_URL +
          "/networks/solana/pools/multi/" + selected.map(pair => pair.pairAddress).join(",");
        const payload = await fetchJSON(url, {
          accept: "application/json;version=20230203"
        });
        if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
            !Array.isArray(payload.data)) {
          summary.status = "INVALID_RESPONSE";
          summary.failed = true;
        } else {
          const byAddress = new Map(selected.map(pair => [pair.pairAddress, pair]));
          for (const resource of payload.data) {
            const attrs = resource?.attributes;
            const address = typeof attrs?.address === "string"
              ? attrs.address
              : typeof resource?.id === "string" && resource.id.startsWith("solana_")
                ? resource.id.slice("solana_".length) : "";
            const pair = byAddress.get(address);
            if (!pair) continue;
            const filled = mergeGeckoTerminalPoolMetrics(pair, resource);
            if (filled > 0) {
              summary.matchedPools++;
              summary.fieldsFilled += filled;
            }
          }
          summary.status = summary.matchedPools === selected.length ? "COMPLETE" :
            summary.matchedPools > 0 ? "PARTIAL" : "NO_MATCHES";
        }
      } catch (error) {
        summary.status = "FAILED";
        summary.failed = true;
        summary.error = getErrorMessage(error);
        console.error("GeckoTerminal market-metric fallback failed:", summary.error);
      }
    }
  }
  if (Array.isArray(pairs)) {
    Object.defineProperty(pairs, "geckoTerminalMarketMetrics", {
      value: Object.freeze({ ...summary }),
      enumerable: false,
      configurable: true
    });
  }
  console.log("GECKOTERMINAL MARKET METRICS:", JSON.stringify(summary));
  return summary;
}


// =======================================================
// 7. MARKET METRICS
// =======================================================

function hasInvalidProviderMetric(value) {
  if (value === null || value === undefined || value === "") return false;
  if (typeof value !== "number" && typeof value !== "string") return true;
  if (typeof value === "string" && value.trim() === "") return false;
  const parsed = Number(value);
  return !Number.isFinite(parsed) || parsed < 0;
}

function getPeriodMetrics(pair, period) {
  const rawVolume = pair.volume?.[period];
  const rawBuys = pair.txns?.[period]?.buys;
  const rawSells = pair.txns?.[period]?.sells;
  const valid = ![
    rawVolume, rawBuys, rawSells
  ].some(hasInvalidProviderMetric);
  // Invalid provider values must not leak through JavaScript coercion
  // (for example, Number(true) === 1). Keep the metrics fail-closed.
  const volume = hasInvalidProviderMetric(rawVolume) ? 0 : number(rawVolume);
  const buys = hasInvalidProviderMetric(rawBuys) ? 0 : number(rawBuys);
  const sells = hasInvalidProviderMetric(rawSells) ? 0 : number(rawSells);
  const transactions = buys + sells;
  const totalsValid = Number.isSafeInteger(transactions) && transactions >= 0;

  return {
    volume,
    buys,
    sells,
    transactions,
    valid: valid && totalsValid,
    buyRatio: transactions > 0 && totalsValid ? buys / transactions : 0
  };
}

function getPriceChanges(pair) {
  const changes = pair?.priceChange || {};

  // Missing market windows are unknown, not a neutral zero-movement signal.
  return {
    fiveMinutes: optionalNumber(changes.m5),
    oneHour: optionalNumber(changes.h1),
    sixHours: optionalNumber(changes.h6),
    twelveHours: optionalNumber(changes.h12),
    twentyFourHours: optionalNumber(changes.h24)
  };
}

function getLiquidityMetrics(pair) {
  const rawLiquidity = pair?.liquidity?.usd;
  const rawVolume24h = pair?.volume?.h24;
  const valid = rawLiquidity !== null && rawLiquidity !== undefined && rawLiquidity !== "" &&
    rawVolume24h !== null && rawVolume24h !== undefined && rawVolume24h !== "" &&
    !hasInvalidProviderMetric(rawLiquidity) && !hasInvalidProviderMetric(rawVolume24h);
  const liquidity = valid ? number(rawLiquidity) : 0;
  const volume24h = valid ? number(rawVolume24h) : 0;

  const metrics = {
    usd: liquidity,
    volumeLiquidityRatio: liquidity > 0 ? volume24h / liquidity : 0
  };
  Object.defineProperty(metrics, "valid", { value: valid, enumerable: false });
  return metrics;
}

// =======================================================
// 8. OPPORTUNITY SCORING
// =======================================================

function getSelectionBreakdown(token) {
  const breakdown = scoreCandidate(token);
  const elitePenalty = Number.isFinite(token?.eliteIntelligencePenalty)
    ? Math.max(0, Math.min(12, token.eliteIntelligencePenalty))
    : 0;
  return {
    ...breakdown,
    eliteIntelligencePenalty: elitePenalty,
    total: breakdown.total - elitePenalty
  };
}

function calculateScore(token) {
  return getSelectionBreakdown(token).total;
}

function rankEligibleCandidates(candidates, limit = SETTINGS.maxCandidatesToReturn) {
  return rankCandidates(candidates, limit);
}

// =======================================================
// 9. CANDIDATE VALIDATION
// =======================================================

function getVolumeTier(volume24h) {
  const volume = number(volume24h);
  if (volume >= SETTINGS.minVolume24h) return "PREMIUM";
  if (volume >= SETTINGS.minQualifiedVolume24h) return "QUALIFIED";
  if (volume >= SETTINGS.minExploratoryVolume24h) return "EXPLORATORY";
  if (volume >= SETTINGS.minActiveVolume24h) return "ACTIVE";
  return "REJECTED";
}

function getRejectionReasons(token) {
  const reasons = [];
  const volumeTier = getVolumeTier(token.volume24h);
  const oneHour = token.activity?.oneHour || {};
  const sixHours = token.activity?.sixHours || {};
  const changes = token.priceChanges || {};
  const earlyEntry = evaluateEarlyEntry(token);
  const dipRunner = token.dipRunnerIntelligence || evaluateDipRunnerIntelligence(token);
  const alternateEntryQualified = earlyEntry.eligible || dipRunner.buyPermission === true;
  for (const [field, label] of [
    ["fiveMinutes", "5M"], ["oneHour", "1H"], ["sixHours", "6H"], ["twentyFourHours", "24H"]
  ]) {
    // A genuinely new pair may not have a meaningful 24h price-change window.
    // The early lane requires 5m/1h momentum. Six-hour momentum cannot exist
    // until a pair is six hours old; 24h history may also be unavailable.
    const ageHours = optionalNumber(token.ageHours);
    const missingSixHourForFreshPair = field === "sixHours" && alternateEntryQualified &&
      ageHours !== null && ageHours < 6;
    if (optionalNumber(changes[field]) === null &&
        !(field === "twentyFourHours" && alternateEntryQualified) &&
        !missingSixHourForFreshPair) {
      reasons.push("MISSING_PRICE_CHANGE_DATA_" + label);
    }
  }

  if (token.marketMetricsValid === false && !dipRunner.buyPermission) reasons.push("INVALID_MARKET_ACTIVITY_DATA");
  if (token.liquidityMetricsValid === false) reasons.push("INVALID_LIQUIDITY_DATA");
  if (!token.address) reasons.push("MISSING_TOKEN_ADDRESS");
  if (!token.pairAddress) reasons.push("MISSING_PAIR_ADDRESS");
  if (token.pairAgeStatus === "FUTURE") reasons.push("FUTURE_PAIR_CREATED_AT");
  else if (token.pairAgeStatus === "INVALID") reasons.push("INVALID_PAIR_CREATED_AT");
  else if (!["NEW_LAUNCH", "ESTABLISHED"].includes(token.pairAgeStatus)) {
    // Missing or unrecognized age state must never bypass the freshness gate.
    reasons.push("UNKNOWN_PAIR_AGE");
  }
  if (number(token.price) <= 0) reasons.push("INVALID_PRICE");
  if (number(token.liquidity) < SETTINGS.minLiquidity) reasons.push("LOW_LIQUIDITY");
  // Only the REJECTED volume tier needs the separate early-launch exception.
  // ACTIVE markets qualify through their own established-market activity gates;
  // do not force them through the new-pair early-entry checklist.
  if (volumeTier === "REJECTED" && !alternateEntryQualified) {
    reasons.push("LOW_24H_VOLUME", ...earlyEntry.reasons);
  }
  // Early launches use their own strict 5m/1h activity and buy-pressure checks.
  // Do not make them wait for arbitrary accumulated 24h transaction totals.
  if (number(token.transactions24h) < SETTINGS.minTransactions24h && !alternateEntryQualified) {
    reasons.push("LOW_TRANSACTION_ACTIVITY");
  }

  // Early/dip entries accept a wider but still buyer-positive range. Standard
  // market tiers retain the stricter 60% floor. Missing metrics still fail closed.
  const minimumBuyPressure = alternateEntryQualified ? 0.52 : 0.60;
  const hasValid24hActivity = token.activity?.twentyFourHours?.valid !== false &&
    optionalNumber(token.buyRatio24h) !== null;
  const hasValidSixHourActivity = sixHours.valid !== false &&
    optionalNumber(sixHours.buyRatio) !== null;
  // The early lane must not reject a fresh pair because its 24h/6h counters
  // have not populated. If those windows are present, their pressure is still
  // checked; 1h buyer pressure remains mandatory for every early entry.
  if ((!alternateEntryQualified || hasValid24hActivity) &&
      number(token.buyRatio24h) < minimumBuyPressure) {
    reasons.push("MINIMUM_24H_BUY_PRESSURE_NOT_MET");
  }
  if (number(oneHour.buyRatio) < minimumBuyPressure) reasons.push("MINIMUM_1H_BUY_PRESSURE_NOT_MET");
  if ((!alternateEntryQualified || hasValidSixHourActivity) &&
      number(sixHours.buyRatio) < minimumBuyPressure) {
    reasons.push("MINIMUM_6H_BUY_PRESSURE_NOT_MET");
  }
  if (hasValid24hActivity && number(token.buyRatio24h) < 0.30) reasons.push("HEAVY_SELL_PRESSURE");
  if (number(oneHour.transactions) >= 30 && number(oneHour.buyRatio) < 0.40) {
    reasons.push("CONFIRMED_1H_SELL_PRESSURE");
  }
  if (hasValidSixHourActivity && number(sixHours.transactions) >= 100 && number(sixHours.buyRatio) < 0.43) {
    reasons.push("CONFIRMED_6H_SELL_PRESSURE");
  }
  if (hasValid24hActivity &&
      number(token.buyRatio24h) > (alternateEntryQualified ? 0.95 : 0.90)) {
    reasons.push("EXTREME_BUY_IMBALANCE");
  }
  if (number(token.priceChanges?.fiveMinutes) < -15) reasons.push("SEVERE_SHORT_TERM_PRICE_DROP");
  if (number(token.liquidity) <= 0) reasons.push("NO_REPORTED_LIQUIDITY");

  // The $2M-$10M tier must compensate for lower turnover with deeper,
  // more active markets and sustained buying pressure across multiple windows.
  if (volumeTier === "QUALIFIED" && !alternateEntryQualified) {
    if (number(token.liquidity) < SETTINGS.minQualifiedLiquidity) {
      reasons.push("QUALIFIED_TIER_LIQUIDITY_BELOW_50000");
    }
    if (number(token.transactions24h) < SETTINGS.minQualifiedTransactions24h) {
      reasons.push("QUALIFIED_TIER_TRANSACTIONS_BELOW_250");
    }
    if (number(token.buyRatio24h) < SETTINGS.minQualifiedBuyRatio24h) {
      reasons.push("QUALIFIED_TIER_WEAK_24H_BUY_PRESSURE");
    }
    if (number(oneHour.transactions) < SETTINGS.minQualifiedOneHourTransactions) {
      reasons.push("QUALIFIED_TIER_LOW_1H_ACTIVITY");
    }
    if (number(oneHour.buyRatio) < SETTINGS.minQualifiedOneHourBuyRatio) {
      reasons.push("QUALIFIED_TIER_WEAK_1H_BUY_PRESSURE");
    }
    if (number(sixHours.transactions) < SETTINGS.minQualifiedSixHourTransactions) {
      reasons.push("QUALIFIED_TIER_LOW_6H_ACTIVITY");
    }
    if (number(sixHours.buyRatio) < SETTINGS.minQualifiedSixHourBuyRatio) {
      reasons.push("QUALIFIED_TIER_WEAK_6H_BUY_PRESSURE");
    }
  }

  // Active tier ($150K-$1M): admit established, liquid markets with current
  // hourly turnover and sustained activity. Quote, mint, LP, rug, timing and
  // portfolio-risk checks remain mandatory downstream.
  if (volumeTier === "ACTIVE" && !alternateEntryQualified) {
    if (number(token.liquidity) < SETTINGS.minActiveLiquidity) {
      reasons.push("ACTIVE_TIER_LIQUIDITY_BELOW_75000");
    }
    if (number(token.transactions24h) < SETTINGS.minActiveTransactions24h) {
      reasons.push("ACTIVE_TIER_TRANSACTIONS_BELOW_100");
    }
    if (number(token.buyRatio24h) < SETTINGS.minActiveBuyRatio24h) {
      reasons.push("ACTIVE_TIER_WEAK_24H_BUY_PRESSURE");
    }
    if (number(oneHour.volume) < SETTINGS.minActiveOneHourVolume) {
      reasons.push("ACTIVE_TIER_LOW_1H_VOLUME");
    }
    if (number(oneHour.transactions) < SETTINGS.minActiveOneHourTransactions) {
      reasons.push("ACTIVE_TIER_LOW_1H_ACTIVITY");
    }
    if (number(oneHour.buyRatio) < SETTINGS.minActiveOneHourBuyRatio) {
      reasons.push("ACTIVE_TIER_WEAK_1H_BUY_PRESSURE");
    }
    if (number(sixHours.transactions) < SETTINGS.minActiveSixHourTransactions) {
      reasons.push("ACTIVE_TIER_LOW_6H_ACTIVITY");
    }
    if (number(sixHours.buyRatio) < SETTINGS.minActiveSixHourBuyRatio) {
      reasons.push("ACTIVE_TIER_WEAK_6H_BUY_PRESSURE");
    }
  }

  // Exploratory $1M-$2M tier: deeper liquidity and sustained buy activity.
  // Retain the existing six-hour confirmation checks used by QUALIFIED.
  if (volumeTier === "EXPLORATORY" && !alternateEntryQualified) {
    if (number(token.liquidity) < SETTINGS.minExploratoryLiquidity) {
      reasons.push("EXPLORATORY_TIER_LIQUIDITY_BELOW_75000");
    }
    if (number(token.transactions24h) < SETTINGS.minExploratoryTransactions24h) {
      reasons.push("EXPLORATORY_TIER_TRANSACTIONS_BELOW_200");
    }
    if (number(token.buyRatio24h) < SETTINGS.minExploratoryBuyRatio24h) {
      reasons.push("EXPLORATORY_TIER_WEAK_24H_BUY_PRESSURE");
    }
    if (number(oneHour.transactions) < SETTINGS.minExploratoryOneHourTransactions) {
      reasons.push("EXPLORATORY_TIER_LOW_1H_ACTIVITY");
    }
    if (number(oneHour.buyRatio) < SETTINGS.minExploratoryOneHourBuyRatio) {
      reasons.push("EXPLORATORY_TIER_WEAK_1H_BUY_PRESSURE");
    }
    if (number(sixHours.transactions) < SETTINGS.minQualifiedSixHourTransactions) {
      reasons.push("EXPLORATORY_TIER_LOW_6H_ACTIVITY");
    }
    if (number(sixHours.buyRatio) < SETTINGS.minQualifiedSixHourBuyRatio) {
      reasons.push("EXPLORATORY_TIER_WEAK_6H_BUY_PRESSURE");
    }
  }

  return reasons;
}

// =======================================================
// 10. BUILD TOKEN OBJECT
// =======================================================

function buildToken(pair, discoverySources, jupiterMetadata = null) {
  const activity = {
    fiveMinutes: getPeriodMetrics(pair, "m5"),
    oneHour: getPeriodMetrics(pair, "h1"),
    sixHours: getPeriodMetrics(pair, "h6"),
    twentyFourHours: getPeriodMetrics(pair, "h24")
  };

  const liquidityData = getLiquidityMetrics(pair);
  const pairAge = getTokenAgeDetails(pair.pairCreatedAt);
  const ageHours = pairAge.ageHours;

  const token = {
    name: pair.baseToken?.name || "Unknown",
    symbol: pair.baseToken?.symbol || "UNKNOWN",

    address: pair.baseToken?.address || "",
    pairAddress: pair.pairAddress || null,

    dexId: pair.dexId || "unknown",

    quoteToken: {
      address: pair.quoteToken?.address || null,
      symbol: pair.quoteToken?.symbol || null
    },

    price: number(pair.priceUsd),

    liquidity: liquidityData.usd,

    volume24h: activity.twentyFourHours.volume,

    volumeTier: getVolumeTier(activity.twentyFourHours.volume),

    transactions24h:
      activity.twentyFourHours.transactions,

    buys: activity.twentyFourHours.buys,

    sells: activity.twentyFourHours.sells,

    buyRatio:
      activity.twentyFourHours.buyRatio,

    buyRatio24h:
      activity.twentyFourHours.buyRatio,

    volumeLiquidityRatio:
      liquidityData.volumeLiquidityRatio,

    activity,
    liquidityMetricsValid: liquidityData.valid,
    marketMetricsValid: Object.values(activity).every(metrics => metrics.valid === true) &&
      liquidityData.valid,

    priceChanges: getPriceChanges(pair),

    // Compatibility with earlier bot.js.
    priceChange24h:
      number(pair.priceChange?.h24),

    pairCreatedAt:
      pair.pairCreatedAt || null,

    ageHours,
    pairAgeStatus: pairAge.status,

    category: classifyToken(ageHours),

    fdv: number(pair.fdv),

    marketCap: number(pair.marketCap) > 0 ? number(pair.marketCap) : number(pair.fdv),

    pairQuality: getPairQuality(pair),

    discoverySources: normalizeDiscoverySources(discoverySources),
    jupiterOrganicScore: Number.isFinite(jupiterMetadata?.organicScore) &&
      jupiterMetadata.organicScore >= 0 && jupiterMetadata.organicScore <= 100
      ? jupiterMetadata.organicScore : null,
    jupiterVerified: typeof jupiterMetadata?.isVerified === "boolean"
      ? jupiterMetadata.isVerified : null,
    jupiterHolderCount: Number.isSafeInteger(jupiterMetadata?.holderCount) && jupiterMetadata.holderCount >= 0
      ? jupiterMetadata.holderCount : null,

    url: pair.url || null,

    scannerVersion: "PREDATOR_X_3.0"
  };

  token.activityQuality = evaluateActivityQuality(token);
  token.fakeVolumeIntelligence = evaluateFakeVolume(token);
  token.microstructureIntelligence = evaluateMicrostructure(token);
  token.momentumExhaustion = evaluateMomentumExhaustion(token);
  token.earlyEntry = evaluateEarlyEntry(token);
  token.dipRunnerIntelligence = evaluateDipRunnerIntelligence(token);
  token.dipRunnerIntelligence.buyPermission = token.dipRunnerIntelligence.buyPermission === true;
  // Advisory penalties affect ranking only; they do not relax existing eligibility gates.
  token.eliteIntelligencePenalty = Math.min(12,
    token.fakeVolumeIntelligence.penalty + token.momentumExhaustion.penalty);

  token.selectionBreakdown = getSelectionBreakdown(token);
  token.score = token.selectionBreakdown.total;

  token.rejectionReasons =
    getRejectionReasons(token);

  token.eligible =
    token.rejectionReasons.length === 0 &&
    token.score >= SETTINGS.minimumScore;

  return token;
}

// =======================================================
// 11. MAIN SCANNER
// =======================================================

function getWatchlistTier(token) {
  if (!token || !token.address || !token.pairAddress || number(token.price) <= 0) return null;
  const reasons = Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [];
  const hardBlockers = [
    "INVALID_MARKET_ACTIVITY_DATA", "INVALID_LIQUIDITY_DATA", "MISSING_TOKEN_ADDRESS",
    "MISSING_PAIR_ADDRESS", "FUTURE_PAIR_CREATED_AT", "INVALID_PAIR_CREATED_AT",
    "UNKNOWN_PAIR_AGE", "INVALID_PRICE", "LOW_LIQUIDITY", "NO_REPORTED_LIQUIDITY",
    "HEAVY_SELL_PRESSURE", "CONFIRMED_1H_SELL_PRESSURE", "CONFIRMED_6H_SELL_PRESSURE",
    "EXTREME_BUY_IMBALANCE", "SEVERE_SHORT_TERM_PRICE_DROP"
  ];
  if (reasons.some(reason => hardBlockers.includes(reason) ||
      String(reason).startsWith("MISSING_PRICE_CHANGE_DATA_"))) return null;

  const volume = number(token.volume24h);
  const liquidity = number(token.liquidity);
  const transactions = number(token.transactions24h);
  const buyRatio = number(token.buyRatio24h);
  if (volume >= SETTINGS.minExploratoryVolume24h * 0.75 &&
      liquidity >= SETTINGS.minExploratoryLiquidity * 0.75 &&
      transactions >= SETTINGS.minExploratoryTransactions24h * 0.75 &&
      buyRatio >= 0.45) return "WATCH_A";
  if (volume >= 500_000 && liquidity >= SETTINGS.minLiquidity * 2 &&
      transactions >= 25 && buyRatio >= 0.40) return "WATCH_B";
  return null;
}

function buildNearMissReport(candidates, limit = 20) {
  if (!Array.isArray(candidates) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("NEAR_MISS_CANDIDATES_OR_LIMIT_INVALID");
  }

  return candidates
    .filter(token => token && token.eligible !== true &&
      token.address && token.pairAddress && number(token.price) > 0)
    .map(token => ({
      symbol: token.symbol || "UNKNOWN",
      address: token.address,
      volumeTier: token.volumeTier || getVolumeTier(token.volume24h),
      watchlistTier: getWatchlistTier(token),
      executionEligible: false,
      watchlistOnly: getWatchlistTier(token) !== null,
      liquidityUsd: number(token.liquidity),
      volume24hUsd: number(token.volume24h),
      transactions24h: number(token.transactions24h),
      buyRatio24h: number(token.buyRatio24h),
      fiveMinuteChangePercent: number(token.priceChanges?.fiveMinutes),
      score: number(token.score),
      rejectionCount: Array.isArray(token.rejectionReasons) ? token.rejectionReasons.length : 0,
      rejectionReasons: Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [],
      volumeVsMinimum: Number((number(token.volume24h) / SETTINGS.minVolume24h).toFixed(4)),
      liquidityVsMinimum: Number((number(token.liquidity) / SETTINGS.minLiquidity).toFixed(4)),
      transactionsVsMinimum: Number((number(token.transactions24h) / SETTINGS.minTransactions24h).toFixed(4))
    }))
    .sort((a, b) =>
      (b.watchlistTier ? 1 : 0) - (a.watchlistTier ? 1 : 0) ||
      a.rejectionCount - b.rejectionCount ||
      b.score - a.score ||
      b.volume24hUsd - a.volume24hUsd
    )
    .slice(0, limit);
}

function emptyScanResult(discoveryCoverage = null, discoveryDiagnostics = []) {
  const empty = [];
  Object.defineProperty(empty, "discoveryCoverage", {
    value: discoveryCoverage,
    enumerable: false
  });
  Object.defineProperty(empty, "nearMisses", { value: [], enumerable: false });
  Object.defineProperty(empty, "earlyEntryDiagnostics", { value: [], enumerable: false });
  Object.defineProperty(empty, "discoveryDiagnostics", { value: Array.isArray(discoveryDiagnostics) ? discoveryDiagnostics : [], enumerable: false });
  Object.defineProperty(empty, "marketDataCoverage", {
    value: { requestedTokens: 0, batchSize: SETTINGS.batchSize, totalBatches: 0,
      completedBatches: 0, failedBatchCount: 0, failedBatches: [], receivedPairs: 0, complete: true },
    enumerable: false
  });
  return empty;
}

async function scanTokens({ discover = discoverTokens, fetchMarketPairs = fetchAllMarketPairs, enrichMarketPairs = fetchGeckoTerminalMarketMetrics, marketMemory = new MarketMemory() } = {}) {
  const scanStartedAt = Date.now();
  console.log("\n========================================");
  console.log("          PREDATOR X 10.0");
  console.log("       SOLANA MARKET SCANNER");
  console.log("========================================");

  const discoveryStartedAt = Date.now();
  const rawDiscovered = await discover();
  const discoveryDurationMs = Math.max(0, Date.now() - discoveryStartedAt);
  if (!Array.isArray(rawDiscovered)) {
    throw new Error("DISCOVERY_TOKEN_COLLECTION_INVALID");
  }
  const discovered = [];
  const discoveredByAddress = new Map();
  for (const item of rawDiscovered) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !isValidSolanaAddress(item.address)) {
      throw new Error("DISCOVERY_TOKEN_ENTRY_INVALID");
    }
    const sources = normalizeDiscoverySources(item.discoverySources);
    const metadata = normalizeJupiterMetadata(item.jupiterMetadata);
    const existing = discoveredByAddress.get(item.address);
    if (!existing) {
      const normalized = {
        ...item,
        discoverySources: [...new Set(sources)],
        ...(metadata ? { jupiterMetadata: { ...metadata } } : {})
      };
      discoveredByAddress.set(item.address, normalized);
      discovered.push(normalized);
      continue;
    }
    existing.discoverySources = normalizeDiscoverySources([...existing.discoverySources, ...sources]);
    if (metadata) {
      const normalizedPrior = normalizeJupiterMetadata(existing.jupiterMetadata) || {
        organicScore: null,
        isVerified: null,
        holderCount: null
      };
      existing.jupiterMetadata = {
        organicScore: normalizedPrior.organicScore ?? metadata.organicScore,
        isVerified: normalizedPrior.isVerified ?? metadata.isVerified,
        holderCount: normalizedPrior.holderCount ?? metadata.holderCount
      };
    }
  }

  Object.defineProperties(discovered, {
    discoveryCoverage: { value: rawDiscovered.discoveryCoverage || null, enumerable: false },
    discoveryDiagnostics: {
      value: Array.isArray(rawDiscovered.discoveryDiagnostics) ? rawDiscovered.discoveryDiagnostics : [],
      enumerable: false
    }
  });

  if (!discovered.length) {
    console.log("No tokens discovered.");
    return emptyScanResult(
      discovered.discoveryCoverage || null,
      discovered.discoveryDiagnostics || []
    );
  }

  const sourceLookup = new Map(
    discovered.map(token => [token.address, token.discoverySources])
  );

  const marketFetchStartedAt = Date.now();
  const pairs = await fetchMarketPairs(discovered, {
    selectFallbackTokens: (unresolved, limit) =>
      typeof marketMemory.selectFallbackTokens === "function"
        ? marketMemory.selectFallbackTokens(unresolved, limit)
        : unresolved.slice(0, limit)
  });
  const marketFetchDurationMs = Math.max(0, Date.now() - marketFetchStartedAt);

  // Validate the collection before reading length or attached coverage metadata.
  // A malformed provider adapter response must fail with a stable, actionable
  // error rather than an incidental TypeError.
  if (!Array.isArray(pairs)) {
    throw new Error("MARKET_DATA_PAIR_COLLECTION_INVALID");
  }
  console.log(`Received ${pairs.length} market pairs.`);
  console.log("MARKET DATA COVERAGE:", JSON.stringify(pairs.marketDataCoverage));

  const geckoTerminalMarketMetrics = typeof enrichMarketPairs === "function"
    ? await enrichMarketPairs(pairs)
    : { status: "SKIPPED_NO_ENRICHER", requestedPools: 0, matchedPools: 0, fieldsFilled: 0 };

  // Validate provider rows before dereferencing them. A malformed row makes
  // market coverage incomplete even when the HTTP request itself succeeded;
  // the bot must not open new positions from a potentially truncated shortlist.
  const malformedMarketPairCount = pairs.reduce((count, pair) => {
    if (!pair || typeof pair !== "object" || Array.isArray(pair) ||
        typeof pair.chainId !== "string") return count + 1;
    if (pair.chainId !== "solana") return count;
    const address = pair.baseToken?.address;
    const validSolanaPair = isValidSolanaAddress(address) &&
      isValidSolanaAddress(pair.pairAddress) && number(pair.priceUsd) > 0;
    return count + (validSolanaPair ? 0 : 1);
  }, 0);

  // Group only structurally valid Solana rows by token address.
  const pairsByToken = new Map();
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object" || Array.isArray(pair) ||
        pair.chainId !== "solana") continue;
    const address = pair.baseToken?.address;
    if (!isValidSolanaAddress(address) ||
        !isValidSolanaAddress(pair.pairAddress) ||
        number(pair.priceUsd) <= 0) continue;
    const existing = pairsByToken.get(address) || [];
    existing.push(pair);
    pairsByToken.set(address, existing);
  }

  const candidates = [];

  for (const item of discovered) {
    const tokenPairs =
      pairsByToken.get(item.address) || [];

    const bestPair = selectBestPair(tokenPairs);

    if (!bestPair) {
      candidates.push({
        address: item.address,
        symbol: "UNKNOWN",
        eligible: false,
        score: 0,
        rejectionReasons: ["NO_VALID_SOLANA_PAIR"],
        discoverySources: item.discoverySources
      });

      continue;
    }

    const token = buildToken(
      bestPair,
      sourceLookup.get(item.address) || [],
      item.jupiterMetadata || null
    );

    candidates.push(token);
  }

  // Persist bounded cross-scan observations. This adds acceleration context
  // without skipping live market-data refreshes or changing eligibility gates.
  if (!marketMemory || typeof marketMemory.observe !== "function") {
    throw new Error("MARKET_MEMORY_STORE_REQUIRED");
  }
  const memoryStartedAt = Date.now();
  const memoryDiagnostics = await marketMemory.observe(candidates);
  const memoryDurationMs = Math.max(0, Date.now() - memoryStartedAt);
  for (const token of candidates) {
    const acceleration = token.marketAcceleration || {};
    token.liquidityDurability = evaluateLiquidityDurability({
      liquidity: token.liquidity,
      growthPercent: acceleration.liquidityGrowthPercent,
      sampleAgeSeconds: acceleration.sampleAgeSeconds,
      minimumLiquidity: SETTINGS.minLiquidity
    });
    token.liquidityTrap = evaluateLiquidityTrap({
      liquidity: token.liquidity,
      growthPercent: acceleration.liquidityGrowthPercent,
      sampleAgeSeconds: acceleration.sampleAgeSeconds,
      volumeLiquidityRatio: token.volumeLiquidityRatio
    });
    if (token.liquidityDurability.reject || token.liquidityTrap.reject) {
      token.rejectionReasons = [...new Set([
        ...(Array.isArray(token.rejectionReasons) ? token.rejectionReasons : []),
        "RAPID_LIQUIDITY_WITHDRAWAL"
      ])];
      token.eligible = false;
    }
  }

  // Cross-check the top executable shortlist against Jupiter Price V3 when
  // explicitly enabled. This is corroboration only: it never fabricates
  // liquidity, volume, transactions, or a DEX pair.
  let providerCrossCheck = {
    status: "DISABLED",
    provider: "JUPITER_PRICE_V3",
    requested: 0,
    matched: 0,
    divergent: 0,
    severeDivergence: 0
  };
  if (process.env.PREDATOR_X_JUPITER_PRICE_CROSSCHECK_ENABLED === "true") {
    providerCrossCheck = await crossCheckJupiterPrices(
      rankEligibleCandidates(candidates, SETTINGS.jupiterPriceCrossCheckLimit)
    );
    const byAddress = new Map((providerCrossCheck.results || []).map(item => [item.address, item]));
    for (const token of candidates) {
      const check = byAddress.get(token.address);
      if (!check) continue;
      token.providerPriceCrossCheck = check;
      if (check.status === "DIVERGENT" || check.status === "SEVERE_DIVERGENCE") {
        const penalty = check.status === "SEVERE_DIVERGENCE" ? 10 : 5;
        token.score = Math.max(0, number(token.score) - penalty);
        token.providerPriceRankingPenalty = penalty;
      }
      if (check.status === "SEVERE_DIVERGENCE") {
        token.eligible = false;
        token.rejectionReasons = [...new Set([
          ...(Array.isArray(token.rejectionReasons) ? token.rejectionReasons : []),
          "SEVERE_PROVIDER_PRICE_DIVERGENCE"
        ])];
      }
    }
  }

  // Advance the strongest risk-adjusted candidates, not simply the largest
  // raw-volume pairs. Eligibility gates remain unchanged.
  const rankedEligible = rankEligibleCandidates(
    candidates,
    SETTINGS.maxCandidatesToReturn
  );

  const selectedAddresses = new Set(
    rankedEligible.map(token => token.address)
  );

  for (const token of candidates) {
    if (token.eligible && !selectedAddresses.has(token.address)) {
      token.eligible = false;
      token.rejectionReasons = [
        ...(token.rejectionReasons || []),
        "VOLUME_RANK_LIMIT"
      ];
    }
  }

  candidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    return number(b.score) - number(a.score) || number(b.volume24h) - number(a.volume24h);
  });

  const eligible = candidates.filter(token => token.eligible);
  const nearMisses = buildNearMissReport(candidates, 20);
  Object.defineProperty(candidates, "nearMisses", {
    value: nearMisses,
    enumerable: false
  });
  const earlyEntryDiagnostics = candidates
    .filter(token => token && token.address && token.earlyEntry && typeof token.earlyEntry === "object")
    .map(token => ({
      symbol: token.symbol || "UNKNOWN",
      address: token.address,
      pairAddress: token.pairAddress || null,
      pairAgeStatus: token.pairAgeStatus || "UNKNOWN",
      ageHours: Number.isFinite(token.earlyEntry.ageHours) ? token.earlyEntry.ageHours : null,
      marketCapJourney: token.marketCapJourney ? {
        currentMarketCapUsd: token.marketCapJourney.currentMarketCapUsd ?? null,
        observedLowUsd: token.marketCapJourney.observedLowUsd ?? null,
        observedLowAt: token.marketCapJourney.observedLowAt ?? null,
        observedHighUsd: token.marketCapJourney.observedHighUsd ?? null,
        observedHighAt: token.marketCapJourney.observedHighAt ?? null,
        gainFromObservedLowPercent: token.marketCapJourney.gainFromObservedLowPercent ?? null,
        drawdownFromObservedHighPercent: token.marketCapJourney.drawdownFromObservedHighPercent ?? null,
        potentialRolloverObserved: token.marketCapJourney.potentialRolloverObserved === true,
        firstRolloverAt: token.marketCapJourney.firstRolloverAt ?? null,
        firstRolloverMarketCapUsd: token.marketCapJourney.firstRolloverMarketCapUsd ?? null,
        firstRolloverPeakAt: token.marketCapJourney.firstRolloverPeakAt ?? null,
        firstRolloverPeakMarketCapUsd: token.marketCapJourney.firstRolloverPeakMarketCapUsd ?? null,
        signalLagFromObservedHighSeconds: token.marketCapJourney.signalLagFromObservedHighSeconds ?? null,
        peakToFirstSignalDropPercent: token.marketCapJourney.peakToFirstSignalDropPercent ?? null,
        policy: token.marketCapJourney.policy || "OBSERVATIONAL_ONLY_NOT_A_BUY_OR_SELL_TRIGGER"
      } : null,
      liquidityUsd: Number.isFinite(token.liquidity) ? token.liquidity : null,
      volume24hUsd: Number.isFinite(token.volume24h) ? token.volume24h : null,
      volume5mUsd: Number.isFinite(token.earlyEntry.evidence?.volume5mUsd) ? token.earlyEntry.evidence.volume5mUsd : null,
      accelerationRatio: Number.isFinite(token.earlyEntry.evidence?.accelerationRatio) ? token.earlyEntry.evidence.accelerationRatio : null,
      transactions5m: Number.isFinite(token.earlyEntry.evidence?.transactions5m) ? token.earlyEntry.evidence.transactions5m : null,
      buyRatio5m: Number.isFinite(token.earlyEntry.evidence?.buyRatio5m) ? token.earlyEntry.evidence.buyRatio5m : null,
      volume1hUsd: Number.isFinite(token.earlyEntry.evidence?.volume1hUsd) ? token.earlyEntry.evidence.volume1hUsd : null,
      transactions1h: Number.isFinite(token.earlyEntry.evidence?.transactions1h) ? token.earlyEntry.evidence.transactions1h : null,
      buyRatio1h: Number.isFinite(token.earlyEntry.evidence?.buyRatio1h) ? token.earlyEntry.evidence.buyRatio1h : null,
      buyRatio24h: Number.isFinite(token.earlyEntry.evidence?.buyRatio24h) ? token.earlyEntry.evidence.buyRatio24h : null,
      fiveMinuteChangePercent: Number.isFinite(token.earlyEntry.evidence?.fiveMinuteChangePercent) ? token.earlyEntry.evidence.fiveMinuteChangePercent : null,
      oneHourChangePercent: Number.isFinite(token.earlyEntry.evidence?.oneHourChangePercent) ? token.earlyEntry.evidence.oneHourChangePercent : null,
      sixHourChangePercent: Number.isFinite(token.earlyEntry.evidence?.sixHourChangePercent) ? token.earlyEntry.evidence.sixHourChangePercent : null,
      twelveHourChangePercent: Number.isFinite(token.priceChanges?.twelveHours) ? token.priceChanges.twelveHours : null,
      twentyFourHourChangePercent: Number.isFinite(token.priceChanges?.twentyFourHours) ? token.priceChanges.twentyFourHours : null,
      earlyEntryEligible: token.earlyEntry.eligible === true,
      earlyEntryScore: Number.isFinite(token.earlyEntry.score) ? token.earlyEntry.score : 0,
      momentumDataStatus: token.earlyEntry.dataQuality?.status || "UNKNOWN",
      unknownMomentumWindows: Array.isArray(token.earlyEntry.dataQuality?.unknownWindows)
        ? token.earlyEntry.dataQuality.unknownWindows : [],
      scannerScore: Number.isFinite(token.score) ? token.score : 0,
      eligible: token.eligible === true,
      rejectionReasons: Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [],
      earlyEntryRejectionReasons: Array.isArray(token.earlyEntry.reasons) ? token.earlyEntry.reasons : []
    }))
    .sort((a, b) =>
      Number(b.earlyEntryEligible) - Number(a.earlyEntryEligible) ||
      Number(b.pairAgeStatus === "NEW_LAUNCH") - Number(a.pairAgeStatus === "NEW_LAUNCH") ||
      (a.ageHours ?? Number.POSITIVE_INFINITY) - (b.ageHours ?? Number.POSITIVE_INFINITY) ||
      (b.accelerationRatio ?? -1) - (a.accelerationRatio ?? -1) ||
      (b.volume5mUsd ?? -1) - (a.volume5mUsd ?? -1) ||
      (b.transactions5m ?? -1) - (a.transactions5m ?? -1) ||
      b.earlyEntryScore - a.earlyEntryScore || b.scannerScore - a.scannerScore)
    .slice(0, 250);
  Object.defineProperty(candidates, "earlyEntryDiagnostics", {
    value: earlyEntryDiagnostics,
    enumerable: false
  });

  console.log("\nTOP MARKET CANDIDATES:");

  for (const token of candidates.slice(0, 15)) {
    console.log(
      `${token.symbol} | ` +
      `${token.category || "UNKNOWN"} | ` +
      `Score: ${token.score}/100 | ` +
      `Liquidity: $${Math.round(token.liquidity || 0)} | ` +
      `24h volume: $${Math.round(token.volume24h || 0)} | ` +
      `5m change: ${token.priceChanges?.fiveMinutes ?? "N/A"}% | ` +
      `1h buy ratio: ${
        token.activity
          ? (token.activity.oneHour.buyRatio * 100).toFixed(1) + "%"
          : "N/A"
      } | ` +
      `Eligible: ${token.eligible}`
    );

    if (!token.eligible) {
      console.log(
        "  Rejected:",
        (token.rejectionReasons || []).join(", ")
      );
    }
  }

  console.log("\n========================================");
  console.log("DISCOVERED:", discovered.length);
  console.log("PAIRS RECEIVED:", pairs.length);
  console.log("CANDIDATES:", candidates.length);
  console.log("ELIGIBLE:", eligible.length);
  console.log("REJECTED:", candidates.length - eligible.length);
  console.log("WATCHLIST:", nearMisses.filter(token => token.watchlistOnly).length);
  console.log("WATCHLIST A:", nearMisses.filter(token => token.watchlistTier === "WATCH_A").length);
  console.log("WATCHLIST B:", nearMisses.filter(token => token.watchlistTier === "WATCH_B").length);
  console.log("========================================\n");

  // Return all candidates, including rejected ones,
  // so the intelligence engine can study both groups. Preserve discovery
  // diagnostics so the persisted run report shows where coverage came from.
  Object.defineProperty(candidates, "discoveryCoverage", {
    value: discovered.discoveryCoverage || null, enumerable: false
  });
  Object.defineProperty(candidates, "discoveryDiagnostics", {
    value: discovered.discoveryDiagnostics || [], enumerable: false
  });
  Object.defineProperty(candidates, "memoryDiagnostics", {
    value: memoryDiagnostics, enumerable: false
  });
  const feedDiagnostics = Array.isArray(discovered.discoveryDiagnostics) ? discovered.discoveryDiagnostics : [];
  const scannerHealth = Object.freeze({
    durationMs: Math.max(0, Date.now() - scanStartedAt), discoveryDurationMs,
    marketFetchDurationMs, memoryDurationMs, discoveredTokens: discovered.length,
    receivedPairs: pairs.length, malformedPairs: malformedMarketPairCount,
    failedMarketBatches: Number.isSafeInteger(pairs.marketDataCoverage?.failedBatchCount) ? pairs.marketDataCoverage.failedBatchCount : 0,
    fallbackPending: Number.isSafeInteger(pairs.marketDataCoverage?.fallbackPendingCount) ? pairs.marketDataCoverage.fallbackPendingCount : 0,
    fallbackFailures: Number.isSafeInteger(pairs.marketDataCoverage?.fallbackFailedCount) ? pairs.marketDataCoverage.fallbackFailedCount : 0,
    discoveryFeedCount: feedDiagnostics.length,
    discoveryFeedFailures: feedDiagnostics.filter(item => item?.ok === false || item?.success === false ||
      item?.status === "FAILED" || typeof item?.error === "string").length,
    eligibleCandidates: eligible.length, rejectedCandidates: candidates.length-eligible.length,
    watchlistCandidates: nearMisses.filter(token => token.watchlistOnly).length,
    watchlistTierA: nearMisses.filter(token => token.watchlistTier === "WATCH_A").length,
    watchlistTierB: nearMisses.filter(token => token.watchlistTier === "WATCH_B").length,
    malformedPairCount: malformedMarketPairCount,
    providerCrossCheckStatus: providerCrossCheck.status,
    providerCrossCheckRequested: providerCrossCheck.requested || 0,
    providerCrossCheckDivergent: providerCrossCheck.divergent || 0,
    marketDataComplete: pairs.marketDataCoverage?.complete === true
  });
  Object.defineProperty(candidates, "scannerHealth", { value: scannerHealth, enumerable: false });
  const marketDataCoverage = pairs.marketDataCoverage
    ? {
        ...pairs.marketDataCoverage,
        malformedPairCount: malformedMarketPairCount,
        providerCrossCheck
      }
    : null;
  if (marketDataCoverage && geckoTerminalMarketMetrics) {
    marketDataCoverage.geckoTerminalMarketMetrics = geckoTerminalMarketMetrics;
  }
  Object.defineProperty(candidates, "marketDataCoverage", {
    value: marketDataCoverage,
    enumerable: false
  });
  return candidates;
}

// =======================================================
// 12. EXPORTS
// =======================================================

module.exports = {
  scanTokens,
  emptyScanResult,
  discoverTokens,
  runDiscoveryGroup,
  runDiscoveryTasks,
  fetchJSON,
  getErrorMessage,
  tagDiscoveryFeed,
  fetchJupiterDiscoveryFeeds,
  extractJupiterDiscoveryTokens,
  fetchDexPaprikaNewPoolFeed,
  extractDexPaprikaNewPoolTokens,
  fetchGeckoTerminalNewPoolFeed,
  extractGeckoTerminalNewPoolTokens,
  fetchDiscoveryFeed,
  fetchSearchDiscoveryFeeds,
  fetchTrendingMetaFeed,
  mapWithConcurrency,
  JUPITER_DISCOVERY_ENDPOINTS,
  DEXPAPRIKA_API_BASE_URL,
  GECKOTERMINAL_API_BASE_URL,
  selectBalancedAddresses,
  isValidSolanaAddress,
  filterValidDiscoveryQueue,
  buildDiscoveryCoverage,
  extractSolanaMetaTokens,
  extractSolanaSearchTokens,
  fetchAllMarketPairs,
  fetchGeckoTerminalMarketMetrics,
  mergeGeckoTerminalPoolMetrics,
  crossCheckJupiterPrices,
  calculateScore,
  getSelectionBreakdown,
  rankEligibleCandidates,
  getRejectionReasons,
  getVolumeTier,
  getPriceChanges,
  getPeriodMetrics,
  getLiquidityMetrics,
  buildToken,
  getTokenAgeHours,
  getTokenAgeDetails,
  classifyToken,
  buildNearMissReport,
  getWatchlistTier,
  selectBestPair,
  SETTINGS,
  MarketMemory,
  evaluateActivityQuality,
  evaluateLiquidityDurability,
  evaluateEarlyEntry
};
