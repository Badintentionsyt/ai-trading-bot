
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
  // Premium tier retains the original $10M volume requirement.
  minVolume24h: 10_000_000,
  // Qualified tier admits $2M-$10M volume only with materially stronger depth/activity.
  minQualifiedVolume24h: 2_000_000,
  // Exploratory tier expands coverage down to $1M with strict depth and activity requirements.
  minExploratoryVolume24h: 1_000_000,
  minExploratoryLiquidity: 75_000,
  minExploratoryTransactions24h: 200,
  minExploratoryBuyRatio24h: 0.52,
  minExploratoryOneHourTransactions: 25,
  minExploratoryOneHourBuyRatio: 0.52,
  minQualifiedLiquidity: 50_000,
  minQualifiedTransactions24h: 250,
  minQualifiedBuyRatio24h: 0.55,
  minQualifiedOneHourTransactions: 30,
  minQualifiedOneHourBuyRatio: 0.55,
  minQualifiedSixHourTransactions: 100,
  minQualifiedSixHourBuyRatio: 0.50,
  minTransactions24h: 50,

  // Broad discovery pool; only the highest-volume qualified candidates advance.
  maxTokensToCheck: 1_000,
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

function getSelectionBreakdown(token) {
  const liquidity = number(token.liquidity);
  const volume = number(token.volume24h);
  const transactions = number(token.transactions24h);
  const buyRatio = number(token.buyRatio24h);
  const m5 = number(token.priceChanges?.fiveMinutes);
  const h1 = number(token.priceChanges?.oneHour);
  const oneHour = token.activity?.oneHour || {};
  const sixHours = token.activity?.sixHours || {};
  const volumeLiquidityRatio = number(token.volumeLiquidityRatio);

  const liquidityScore = liquidity >= 100_000 ? 15 : liquidity >= 50_000 ? 12 :
    liquidity >= 25_000 ? 8 : liquidity >= SETTINGS.minLiquidity ? 5 : 0;
  const volumeScore = volume >= 100_000_000 ? 10 : volume >= 50_000_000 ? 9 :
    volume >= 20_000_000 ? 7 : volume >= SETTINGS.minVolume24h ? 5 : 0;
  const activityScore = transactions >= 5_000 ? 10 : transactions >= 1_000 ? 8 :
    transactions >= 250 ? 5 : transactions >= SETTINGS.minTransactions24h ? 2 : 0;

  const buyPressureScore = buyRatio >= 0.55 && buyRatio <= 0.68 ? 15 :
    buyRatio >= 0.50 && buyRatio <= 0.75 ? 12 :
    buyRatio >= 0.42 && buyRatio <= 0.82 ? 8 :
    buyRatio >= 0.35 && buyRatio <= 0.88 ? 4 : 0;

  const fiveMinuteMomentumScore = m5 > 0 && m5 <= 3 ? 10 :
    m5 > 3 && m5 <= 6 ? 7 : m5 >= -3 && m5 <= 0 ? 3 : 0;
  const oneHourMomentumScore = h1 > 0 && h1 <= 12 ? 10 :
    h1 > 12 && h1 <= 25 ? 7 : h1 >= -5 && h1 <= 0 ? 2 : 0;

  const oneHourBuyPressureScore = number(oneHour.buyRatio) > 0.58 && number(oneHour.transactions) >= 10 ? 10 :
    number(oneHour.buyRatio) > 0.54 && number(oneHour.transactions) >= 5 ? 7 :
    number(oneHour.buyRatio) > 0.50 && number(oneHour.transactions) >= 5 ? 4 : 0;
  const sixHourConfirmationScore = number(sixHours.buyRatio) > 0.52 && number(sixHours.transactions) >= 20 ? 5 :
    number(sixHours.buyRatio) > 0.50 && number(sixHours.transactions) >= 10 ? 3 : 0;
  const volumeLiquidityScore = volumeLiquidityRatio >= 0.5 && volumeLiquidityRatio <= 5 ? 5 :
    volumeLiquidityRatio >= 0.25 && volumeLiquidityRatio <= 10 ? 3 : 0;
  const pairQualityScore = Math.round(clamp(number(token.pairQuality) / 10, 0, 10));

  // Penalize sharp dumps and near-vertical pumps; both can produce poor entries.
  const downsidePenalty = (m5 < -5 ? 6 : 0) + (h1 < -10 ? 6 : 0);
  const chasePenalty = (m5 > 12 ? 5 : 0) + (h1 > 40 ? 5 : 0);
  const volumeQualityPenalty = volumeLiquidityRatio > 20 ? 8 :
    volumeLiquidityRatio > 10 ? 5 : 0;
  const intradaySellPressurePenalty =
    (number(oneHour.transactions) >= 20 && number(oneHour.buyRatio) < 0.45 ? 6 : 0) +
    (number(sixHours.transactions) >= 50 && number(sixHours.buyRatio) < 0.45 ? 5 : 0);
  const trendConflictPenalty = m5 > 5 && h1 < -5 ? 6 :
    m5 < -3 && h1 > 10 ? 3 : 0;
  const trendAlignmentBonus = m5 > 0 && h1 > 0 ? 5 :
    m5 >= 0 && h1 > 0 ? 3 : 0;

  const raw = liquidityScore + volumeScore + activityScore + buyPressureScore +
    fiveMinuteMomentumScore + oneHourMomentumScore + oneHourBuyPressureScore +
    sixHourConfirmationScore + volumeLiquidityScore + pairQualityScore +
    trendAlignmentBonus - downsidePenalty - chasePenalty - volumeQualityPenalty -
    intradaySellPressurePenalty - trendConflictPenalty;

  return {
    liquidity: liquidityScore,
    volume: volumeScore,
    activity: activityScore,
    buyPressure: buyPressureScore,
    fiveMinuteMomentum: fiveMinuteMomentumScore,
    oneHourMomentum: oneHourMomentumScore,
    oneHourBuyPressure: oneHourBuyPressureScore,
    sixHourConfirmation: sixHourConfirmationScore,
    volumeLiquidity: volumeLiquidityScore,
    pairQuality: pairQualityScore,
    trendAlignmentBonus,
    downsidePenalty,
    chasePenalty,
    volumeQualityPenalty,
    intradaySellPressurePenalty,
    trendConflictPenalty,
    total: clamp(Math.round(raw), 0, 100)
  };
}

function calculateScore(token) {
  return getSelectionBreakdown(token).total;
}

function rankEligibleCandidates(candidates, limit = SETTINGS.maxCandidatesToReturn) {
  if (!Array.isArray(candidates) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("CANDIDATE_RANKING_INPUT_INVALID");
  }
  return candidates
    .filter(token => token && token.eligible === true && token.address)
    .slice()
    .sort((a, b) =>
      number(b.score) - number(a.score) ||
      number(b.pairQuality) - number(a.pairQuality) ||
      number(b.liquidity) - number(a.liquidity) ||
      number(b.volume24h) - number(a.volume24h)
    )
    .slice(0, limit);
}

// =======================================================
// 9. CANDIDATE VALIDATION
// =======================================================

function getVolumeTier(volume24h) {
  const volume = number(volume24h);
  if (volume >= SETTINGS.minVolume24h) return "PREMIUM";
  if (volume >= SETTINGS.minQualifiedVolume24h) return "QUALIFIED";
  if (volume >= SETTINGS.minExploratoryVolume24h) return "EXPLORATORY";
  return "REJECTED";
}

function getRejectionReasons(token) {
  const reasons = [];
  const volumeTier = getVolumeTier(token.volume24h);
  const oneHour = token.activity?.oneHour || {};
  const sixHours = token.activity?.sixHours || {};

  if (!token.address) reasons.push("MISSING_TOKEN_ADDRESS");
  if (!token.pairAddress) reasons.push("MISSING_PAIR_ADDRESS");
  if (number(token.price) <= 0) reasons.push("INVALID_PRICE");
  if (number(token.liquidity) < SETTINGS.minLiquidity) reasons.push("LOW_LIQUIDITY");
  if (number(token.volume24h) < SETTINGS.minExploratoryVolume24h) reasons.push("LOW_24H_VOLUME");
  if (number(token.transactions24h) < SETTINGS.minTransactions24h) reasons.push("LOW_TRANSACTION_ACTIVITY");

  if (number(token.buyRatio24h) < 0.30) reasons.push("HEAVY_SELL_PRESSURE");
  if (number(token.buyRatio24h) > 0.90) reasons.push("EXTREME_BUY_IMBALANCE");
  if (number(token.priceChanges?.fiveMinutes) < -15) reasons.push("SEVERE_SHORT_TERM_PRICE_DROP");
  if (number(token.liquidity) <= 0) reasons.push("NO_REPORTED_LIQUIDITY");

  // The $2M-$10M tier must compensate for lower turnover with deeper,
  // more active markets and sustained buying pressure across multiple windows.
  if (volumeTier === "QUALIFIED") {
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

  // Exploratory $1M-$2M tier: deeper liquidity and sustained buy activity.
  // Retain the existing six-hour confirmation checks used by QUALIFIED.
  if (volumeTier === "EXPLORATORY") {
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
  getSelectionBreakdown,
  rankEligibleCandidates,
  getRejectionReasons,
  getVolumeTier,
  buildNearMissReport,
  selectBestPair,
  SETTINGS
};
