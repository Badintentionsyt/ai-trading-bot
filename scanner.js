
"use strict";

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

// =======================================================
// 1. SETTINGS
// =======================================================

const SETTINGS = {
  network: "solana",

  minLiquidity: 10_000,
  // Require meaningful pair-level turnover; volume is not a substitute for liquidity.
  minVolume24h: 10_000_000,
  minTransactions24h: 50,

  // Broad discovery pool; only the highest-volume qualified candidates advance.
  maxTokensToCheck: 500,
  maxCandidatesToReturn: 50,
  batchSize: 30,
  maxTrendingMetasToFetch: 30,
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
    "solana agent", "agent token", "meme coin", "memecoin", "solana dex"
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
  useLatestAds: true
};

// =======================================================
// 2. HELPERS
// =======================================================

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function number(value, fallback = 0) {
  const parsed = Number(value);

  return Number.isFinite(parsed)
    ? parsed
    : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function getTokenAgeHours(createdAt) {
  if (!createdAt) return null;

  const timestamp = Number(createdAt);

  if (!Number.isFinite(timestamp)) return null;

  return Math.max(
    0,
    (Date.now() - timestamp) / 3_600_000
  );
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

async function fetchJSON(url) {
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
        headers: {
          accept: "application/json",
          "user-agent": "PredatorX/1.0"
        }
      });

      if (response.status === 429) {
        throw new Error("Rate limited by API (429)");
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return await response.json();

    } catch (error) {
      lastError = error;

      console.error(
        `API request attempt ${attempt}/${SETTINGS.retryAttempts}:`,
        error.message
      );

      if (attempt < SETTINGS.retryAttempts) {
        await wait(
          SETTINGS.retryDelayMs * attempt
        );
      }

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
  if (!enabled) return [];

  try {
    const result = await fetchJSON(url);

    if (!Array.isArray(result)) {
      return [];
    }

    return result
      .filter(item =>
        item.chainId === "solana" &&
        typeof item.tokenAddress === "string"
      )
      .map(item => ({
        address: item.tokenAddress,
        source: name
      }));

  } catch (error) {
    console.error(
      `Discovery feed ${name} failed:`,
      error.message
    );

    return [];
  }
}

function extractSolanaMetaTokens(metaResponse, slug) {
  if (!metaResponse || !Array.isArray(metaResponse.pairs)) return [];
  const source = "TRENDING_META:" + String(slug || "UNKNOWN").slice(0, 80);
  const seen = new Set();
  const tokens = [];
  for (const pair of metaResponse.pairs) {
    const address = pair?.baseToken?.address;
    if (pair?.chainId !== "solana" || typeof address !== "string" || !address || seen.has(address)) continue;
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
    const address = pair?.baseToken?.address;
    if (pair?.chainId !== "solana" || typeof address !== "string" || !address || seen.has(address)) continue;
    seen.add(address);
    tokens.push({ address, source });
  }
  return tokens;
}

async function mapWithConcurrency(items, limit, mapper) {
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

async function fetchSearchDiscoveryFeeds() {
  const results = await mapWithConcurrency(SETTINGS.searchDiscoveryQueries, 3, async query => {
    try {
      const payload = await fetchJSON(
        `${API_BASE}/latest/dex/search?q=${encodeURIComponent(query)}`
      );
      return extractSolanaSearchTokens(payload, query);
    } catch (error) {
      console.error("Pair search discovery failed:", query, error.message);
      return [];
    }
  });
  return results;
}

async function fetchTrendingMetaFeed() {
  try {
    const metas = await fetchJSON(`${API_BASE}/metas/trending/v1`);
    if (!Array.isArray(metas)) return [];
    const selected = metas
      .filter(meta => meta && typeof meta.slug === "string" && meta.slug)
      .slice(0, SETTINGS.maxTrendingMetasToFetch);
    const results = await mapWithConcurrency(selected, 3, async meta => {
      try {
        const detail = await fetchJSON(
          `${API_BASE}/metas/meta/v1/${encodeURIComponent(meta.slug)}`
        );
        return extractSolanaMetaTokens(detail, meta.slug);
      } catch (error) {
        console.error("Trending meta feed failed:", String(meta.slug).slice(0, 80), error.message);
        return [];
      }
    });
    return results.flat();
  } catch (error) {
    console.error("Trending meta discovery failed:", error.message);
    return [];
  }
}

function getManualWatchlist() {
  const raw = process.env.WATCHLIST_TOKENS || "";

  return raw
    .split(",")
    .map(address => address.trim())
    .filter(Boolean)
    .map(address => ({
      address,
      source: "MANUAL_WATCHLIST"
    }));
}

function buildDiscoveryCoverage(queues, limit = SETTINGS.maxTokensToCheck) {
  if (!Array.isArray(queues) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("DISCOVERY_QUEUE_OR_LIMIT_INVALID");
  }

  const seen = new Set();
  let rawEntries = 0;
  const sources = queues.map((queue, index) => {
    const items = Array.isArray(queue) ? queue : [];
    rawEntries += items.length;
    const source = items.find(item => item && typeof item === "object" && item.source)?.source
      || "DISCOVERY_QUEUE_" + (index + 1);
    const local = new Set();
    for (const item of items) {
      const address = typeof item === "string" ? item : item?.address;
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
      rawEntries: items.length,
      uniqueWithinSource: local.size,
      newUniqueAddresses,
      overlapsWithEarlierSources: local.size - newUniqueAddresses
    };
  });

  const uniqueBeforeCap = seen.size;
  const selectedUnique = Math.min(uniqueBeforeCap, limit);
  return {
    target: limit,
    rawEntries,
    uniqueBeforeCap,
    selectedUnique,
    shortfall: Math.max(0, limit - selectedUnique),
    capReached: uniqueBeforeCap >= limit,
    sources
  };
}

function selectBalancedAddresses(queues, limit = SETTINGS.maxTokensToCheck) {
  if (!Array.isArray(queues) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("DISCOVERY_QUEUE_OR_LIMIT_INVALID");
  }
  const cursors = queues.map(() => 0);
  const seen = new Set();
  const addresses = [];
  while (addresses.length < limit) {
    let addedThisRound = false;
    for (let feedIndex = 0; feedIndex < queues.length; feedIndex++) {
      const queue = queues[feedIndex];
      while (cursors[feedIndex] < queue.length) {
        const item = queue[cursors[feedIndex]++];
        const address = typeof item === "string" ? item : item?.address;
        if (!address || seen.has(address)) continue;
        seen.add(address);
        addresses.push(address);
        addedThisRound = true;
        break;
      }
      if (addresses.length >= limit) break;
    }
    if (!addedThisRound) break;
  }
  return addresses;
}

async function discoverTokens() {
  console.log("\nDISCOVERING SOLANA TOKENS...");

  const [feeds, searchFeeds] = await Promise.all([
    Promise.all([
      fetchDiscoveryFeed(
        "LATEST_PROFILES",
        SETTINGS.useLatestProfiles,
        `${API_BASE}/token-profiles/latest/v1`
      ),
      fetchDiscoveryFeed(
        "LATEST_BOOSTS",
        SETTINGS.useLatestBoosts,
        `${API_BASE}/token-boosts/latest/v1`
      ),
      fetchDiscoveryFeed(
        "TOP_BOOSTS",
        SETTINGS.useTopBoosts,
        `${API_BASE}/token-boosts/top/v1`
      ),
      fetchDiscoveryFeed(
        "COMMUNITY_TAKEOVERS",
        SETTINGS.useCommunityTakeovers,
        `${API_BASE}/community-takeovers/latest/v1`
      ),
      fetchDiscoveryFeed(
        "RECENT_PROFILE_UPDATES",
        SETTINGS.useRecentProfileUpdates,
        `${API_BASE}/token-profiles/recent-updates/v1`
      ),
      fetchDiscoveryFeed(
        "LATEST_ADS",
        SETTINGS.useLatestAds,
        `${API_BASE}/ads/latest/v1`
      ),
      fetchTrendingMetaFeed()
    ]),
    fetchSearchDiscoveryFeeds()
  ]);

  console.log("Discovery feed coverage:", JSON.stringify({ feeds: feeds.map((feed, index) => ({ index, addresses: feed.length })), searchFeeds: searchFeeds.map((feed, index) => ({ query: SETTINGS.searchDiscoveryQueries[index], addresses: feed.length })) }));

  const watchlist = getManualWatchlist();
  const queues = [...feeds, ...searchFeeds, watchlist];
  const all = queues.flat();

  const sourceMap = new Map();
  for (const item of all) {
    const existing = sourceMap.get(item.address) || [];
    existing.push(item.source);
    sourceMap.set(item.address, unique(existing));
  }

  const coverage = buildDiscoveryCoverage(queues, SETTINGS.maxTokensToCheck);
  console.log("DISCOVERY COVERAGE:", JSON.stringify(coverage));

  // DexScreener's search endpoint does not expose a page/cursor parameter.
  // Deeper coverage is therefore collected through additional targeted
  // search queries plus more individual trending-meta detail requests.
  // Round-robin prevents any one source from consuming the entire 500-token cap.
  const addresses = selectBalancedAddresses(
    queues,
    SETTINGS.maxTokensToCheck
  );

  console.log(
    `Discovered ${addresses.length} unique token addresses.`
  );

  const discovered = addresses.map(address => ({
    address,
    discoverySources: sourceMap.get(address) || []
  }));
  Object.defineProperty(discovered, "discoveryCoverage", {
    value: coverage,
    enumerable: false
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

  return Array.isArray(data) ? data : [];
}

async function fetchAllMarketPairs(tokens) {
  const batches = [];

  for (
    let i = 0;
    i < tokens.length;
    i += SETTINGS.batchSize
  ) {
    batches.push(
      tokens.slice(i, i + SETTINGS.batchSize)
    );
  }

  const allPairs = [];

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];

    console.log(
      `Fetching market batch ${i + 1}/${batches.length}...`
    );

    try {
      const pairs = await fetchTokenBatch(
        batch.map(token => token.address)
      );

      allPairs.push(...pairs);

    } catch (error) {
      console.error(
        `Batch ${i + 1} failed:`,
        error.message
      );
    }

    // Small delay between batches.
    if (i < batches.length - 1) {
      await wait(300);
    }
  }

  return allPairs;
}

// =======================================================
// 6. PAIR QUALITY
// =======================================================

function getQuotePreference(pair) {
  const quoteAddress = pair.quoteToken?.address || "";

  const index = SETTINGS.preferredQuoteTokens.indexOf(
    quoteAddress
  );

  return index === -1 ? 0 : 1;
}

function getPairQuality(pair) {
  const liquidity = number(pair.liquidity?.usd);
  const volume24h = number(pair.volume?.h24);

  const txns = pair.txns?.h24 || {};

  const buys = number(txns.buys);
  const sells = number(txns.sells);

  const transactions = buys + sells;

  const quoteBonus = getQuotePreference(pair) * 5;

  const liquidityScore = Math.min(
    40,
    Math.log10(Math.max(1, liquidity)) * 8
  );

  const volumeScore = Math.min(
    30,
    Math.log10(Math.max(1, volume24h)) * 6
  );

  const activityScore = Math.min(
    20,
    Math.log10(Math.max(1, transactions)) * 5
  );

  return (
    liquidityScore +
    volumeScore +
    activityScore +
    quoteBonus
  );
}

function selectBestPair(pairs) {
  // First identify real, priceable Solana pairs without applying the liquidity
  // gate. Applying that gate here incorrectly labels low-liquidity markets as
  // "no pair", hiding the actual rejection reason from scanner diagnostics.
  const validPairs = pairs.filter(pair =>
    pair.chainId === "solana" &&
    number(pair.priceUsd) > 0 &&
    typeof pair.baseToken?.address === "string" &&
    pair.baseToken.address.length > 0 &&
    typeof pair.pairAddress === "string" &&
    pair.pairAddress.length > 0
  );

  if (!validPairs.length) return null;

  // Prefer pairs that satisfy the existing liquidity floor. Only fall back
  // to a lower-liquidity pair when none qualify, so it can be rejected with
  // LOW_LIQUIDITY rather than being misreported as a missing pair.
  const liquidPairs = validPairs.filter(
    pair => number(pair.liquidity?.usd) >= SETTINGS.minLiquidity
  );
  const pool = liquidPairs.length ? liquidPairs : validPairs;

  pool.sort((a, b) => {
    const volumeDifference = number(b.volume?.h24) - number(a.volume?.h24);
    return volumeDifference || getPairQuality(b) - getPairQuality(a);
  });

  return pool[0];
}

// =======================================================
// 7. MARKET METRICS
// =======================================================

function getPeriodMetrics(pair, period) {
  const volume = number(
    pair.volume?.[period]
  );

  const buys = number(
    pair.txns?.[period]?.buys
  );

  const sells = number(
    pair.txns?.[period]?.sells
  );

  const transactions = buys + sells;

  return {
    volume,
    buys,
    sells,
    transactions,

    buyRatio: transactions > 0
      ? buys / transactions
      : 0
  };
}

function getPriceChanges(pair) {
  const changes = pair.priceChange || {};

  return {
    fiveMinutes: number(changes.m5),
    oneHour: number(changes.h1),
    sixHours: number(changes.h6),
    twentyFourHours: number(changes.h24)
  };
}

function getLiquidityMetrics(pair) {
  const liquidity = number(pair.liquidity?.usd);

  const volume24h = number(pair.volume?.h24);

  return {
    usd: liquidity,

    volumeLiquidityRatio: liquidity > 0
      ? volume24h / liquidity
      : 0
  };
}

// =======================================================
// 8. OPPORTUNITY SCORING
// =======================================================

function calculateScore(token) {
  let score = 0;

  // Liquidity: 20 points.
  if (token.liquidity >= 100_000) score += 20;
  else if (token.liquidity >= 50_000) score += 18;
  else if (token.liquidity >= 25_000) score += 15;
  else if (token.liquidity >= 15_000) score += 12;
  else if (token.liquidity >= 8_000) score += 8;

  // Volume: 15 points.
  if (token.volume24h >= 500_000) score += 15;
  else if (token.volume24h >= 250_000) score += 13;
  else if (token.volume24h >= 100_000) score += 11;
  else if (token.volume24h >= 50_000) score += 9;
  else if (token.volume24h >= 15_000) score += 6;

  // Transaction activity: 15 points.
  if (token.transactions24h >= 5_000) score += 15;
  else if (token.transactions24h >= 2_000) score += 13;
  else if (token.transactions24h >= 1_000) score += 11;
  else if (token.transactions24h >= 300) score += 9;
  else if (token.transactions24h >= 30) score += 6;

  // Buy pressure: 15 points.
  if (
    token.buyRatio24h >= 0.55 &&
    token.buyRatio24h <= 0.75
  ) {
    score += 15;
  } else if (
    token.buyRatio24h >= 0.45 &&
    token.buyRatio24h <= 0.85
  ) {
    score += 10;
  } else if (token.buyRatio24h >= 0.35) {
    score += 5;
  }

  // Volume/liquidity relationship: 10 points.
  if (
    token.volumeLiquidityRatio >= 0.5 &&
    token.volumeLiquidityRatio <= 5
  ) {
    score += 10;
  } else if (token.volumeLiquidityRatio > 0) {
    score += 5;
  }

  // Short-term momentum: 15 points.
  if (
    token.priceChanges.fiveMinutes > 0 &&
    token.priceChanges.fiveMinutes < 8
  ) {
    score += 5;
  }

  if (
    token.priceChanges.oneHour > 0 &&
    token.priceChanges.oneHour < 20
  ) {
    score += 5;
  }

  if (
    token.activity.oneHour.buyRatio > 0.55 &&
    token.activity.oneHour.transactions >= 5
  ) {
    score += 5;
  }

  // Pair quality: 10 points.
  score += Math.round(
    clamp(token.pairQuality / 10, 0, 10)
  );

  return clamp(Math.round(score), 0, 100);
}

// =======================================================
// 9. CANDIDATE VALIDATION
// =======================================================

function getRejectionReasons(token) {
  const reasons = [];

  if (!token.address) {
    reasons.push("MISSING_TOKEN_ADDRESS");
  }

  if (!token.pairAddress) {
    reasons.push("MISSING_PAIR_ADDRESS");
  }

  if (token.price <= 0) {
    reasons.push("INVALID_PRICE");
  }

  if (token.liquidity < SETTINGS.minLiquidity) {
    reasons.push("LOW_LIQUIDITY");
  }

  if (token.volume24h < SETTINGS.minVolume24h) {
    reasons.push("LOW_24H_VOLUME");
  }

  if (
    token.transactions24h <
    SETTINGS.minTransactions24h
  ) {
    reasons.push("LOW_TRANSACTION_ACTIVITY");
  }

  if (token.buyRatio24h < 0.30) {
    reasons.push("HEAVY_SELL_PRESSURE");
  }

  if (token.buyRatio24h > 0.90) {
    reasons.push("EXTREME_BUY_IMBALANCE");
  }

  if (token.priceChanges.fiveMinutes < -15) {
    reasons.push("SEVERE_SHORT_TERM_PRICE_DROP");
  }

  if (token.liquidity <= 0) {
    reasons.push("NO_REPORTED_LIQUIDITY");
  }

  return reasons;
}

// =======================================================
// 10. BUILD TOKEN OBJECT
// =======================================================

function buildToken(pair, discoverySources) {
  const activity = {
    fiveMinutes: getPeriodMetrics(pair, "m5"),
    oneHour: getPeriodMetrics(pair, "h1"),
    sixHours: getPeriodMetrics(pair, "h6"),
    twentyFourHours: getPeriodMetrics(pair, "h24")
  };

  const liquidityData = getLiquidityMetrics(pair);

  const ageHours = getTokenAgeHours(
    pair.pairCreatedAt
  );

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

    priceChanges: getPriceChanges(pair),

    // Compatibility with earlier bot.js.
    priceChange24h:
      number(pair.priceChange?.h24),

    pairCreatedAt:
      pair.pairCreatedAt || null,

    ageHours,

    category: classifyToken(ageHours),

    fdv: number(pair.fdv),

    marketCap: number(pair.marketCap),

    pairQuality: getPairQuality(pair),

    discoverySources,

    url: pair.url || null,

    scannerVersion: "PREDATOR_X_2.0"
  };

  token.score = calculateScore(token);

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
      a.rejectionCount - b.rejectionCount ||
      b.score - a.score ||
      b.volume24hUsd - a.volume24hUsd
    )
    .slice(0, limit);
}

async function scanTokens() {
  console.log("\n========================================");
  console.log("          PREDATOR X 2.0");
  console.log("       SOLANA MARKET SCANNER");
  console.log("========================================");

  const discovered = await discoverTokens();

  if (!discovered.length) {
    console.log("No tokens discovered.");
    return [];
  }

  const sourceLookup = new Map(
    discovered.map(token => [
      token.address,
      token.discoverySources
    ])
  );

  const pairs = await fetchAllMarketPairs(discovered);

  console.log(`Received ${pairs.length} market pairs.`);

  // Group all returned pairs by token address.
  const pairsByToken = new Map();

  for (const pair of pairs) {
    if (pair.chainId !== "solana") continue;

    const address = pair.baseToken?.address;

    if (!address) continue;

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
      sourceLookup.get(item.address) || []
    );

    candidates.push(token);
  }

  // Advance only the top-volume candidates that clear every quality gate.
  // Discovery coverage is not an instruction to trade every discovered asset.
  const volumeRankedEligible = candidates
    .filter(token => token.eligible)
    .sort((a, b) => b.volume24h - a.volume24h);

  const selectedAddresses = new Set(
    volumeRankedEligible
      .slice(0, SETTINGS.maxCandidatesToReturn)
      .map(token => token.address)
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
    return b.volume24h - a.volume24h || b.score - a.score;
  });

  const eligible = candidates.filter(token => token.eligible);
  const nearMisses = buildNearMissReport(candidates, 20);
  Object.defineProperty(candidates, "nearMisses", {
    value: nearMisses,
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
  console.log("========================================\n");

  // Return all candidates, including rejected ones,
  // so the intelligence engine can study both groups. Preserve discovery
  // diagnostics so the persisted run report shows where coverage came from.
  Object.defineProperty(candidates, "discoveryCoverage", {
    value: discovered.discoveryCoverage || null,
    enumerable: false
  });
  return candidates;
}

// =======================================================
// 12. EXPORTS
// =======================================================

module.exports = {
  scanTokens,
  discoverTokens,
  selectBalancedAddresses,
  buildDiscoveryCoverage,
  extractSolanaMetaTokens,
  extractSolanaSearchTokens,
  fetchAllMarketPairs,
  calculateScore,
  getRejectionReasons,
  buildNearMissReport,
  selectBestPair,
  SETTINGS
};
