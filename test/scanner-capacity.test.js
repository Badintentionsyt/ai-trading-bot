"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SETTINGS } = require("../scanner");

test("scanner uses a broad discovery pool but advances only volume-qualified leaders", () => {
  assert.equal(SETTINGS.maxTokensToCheck, 1_000);
  assert.equal(SETTINGS.minVolume24h, 10_000_000);
  assert.equal(SETTINGS.maxCandidatesToReturn, 50);
  assert.equal(SETTINGS.batchSize, 30);
  assert.equal(SETTINGS.maxTrendingMetasToFetch, 30);
  assert.ok(SETTINGS.searchDiscoveryQueries.length >= 60);
  assert.equal(SETTINGS.useRecentProfileUpdates, true);
  assert.equal(SETTINGS.useLatestAds, true);
  assert.ok(Math.ceil(SETTINGS.maxTokensToCheck / SETTINGS.batchSize) >= 34);
});


test("distributes discovery slots across feeds and deduplicates token addresses", () => {
  const { selectBalancedAddresses } = require("../scanner");
  const selected = selectBalancedAddresses([
    ["profile-1", "profile-2", "profile-3", "shared"],
    ["boost-1", "boost-2", "shared"],
    ["top-boost-1"],
    ["takeover-1"],
    ["watchlist-1"]
  ], 7);

  assert.deepEqual(selected, [
    "profile-1",
    "boost-1",
    "top-boost-1",
    "takeover-1",
    "watchlist-1",
    "profile-2",
    "boost-2"
  ]);
  assert.equal(new Set(selected).size, selected.length);
  assert.deepEqual(selected.sourceCounts.map(item => item.selectedCount), [2, 2, 1, 1, 1]);
  assert.deepEqual(selected.sourceCounts.map(item => item.source), [
    "DISCOVERY_QUEUE_1", "DISCOVERY_QUEUE_2", "DISCOVERY_QUEUE_3",
    "DISCOVERY_QUEUE_4", "DISCOVERY_QUEUE_5"
  ]);
});

test("balanced discovery stops at the requested cap", () => {
  const { selectBalancedAddresses } = require("../scanner");
  const selected = selectBalancedAddresses([
    Array.from({ length: 800 }, (_, i) => "a-" + i),
    Array.from({ length: 400 }, (_, i) => "b-" + i)
  ], 1_000);
  assert.equal(selected.length, 1_000);
});


test("trending meta discovery keeps only unique Solana base-token addresses", () => {
  const { extractSolanaMetaTokens } = require("../scanner");
  const tokens = extractSolanaMetaTokens({
    pairs: [
      { chainId: "solana", baseToken: { address: "sol-1" } },
      { chainId: "ethereum", baseToken: { address: "eth-1" } },
      { chainId: "solana", baseToken: { address: "sol-1" } },
      { chainId: "solana", baseToken: { address: "sol-2" } },
      { chainId: "solana", quoteToken: { address: "quote-only" } }
    ]
  }, "ai-agents");

  assert.deepEqual(tokens.map(token => token.address), ["sol-1", "sol-2"]);
  assert.ok(tokens.every(token => token.source === "TRENDING_META:ai-agents"));
});


test("pair-search discovery keeps only unique Solana base tokens", () => {
  const { extractSolanaSearchTokens } = require("../scanner");
  const tokens = extractSolanaSearchTokens({
    pairs: [
      { chainId: "solana", baseToken: { address: "mint-a" } },
      { chainId: "ethereum", baseToken: { address: "mint-eth" } },
      { chainId: "solana", baseToken: { address: "mint-a" } },
      { chainId: "solana", baseToken: { address: "mint-b" } }
    ]
  }, "pump");

  assert.deepEqual(tokens.map(token => token.address), ["mint-a", "mint-b"]);
  assert.ok(tokens.every(token => token.source === "PAIR_SEARCH:pump"));
});


test("scanner search discovery is expanded without changing strict eligibility thresholds", () => {
  assert.ok(SETTINGS.searchDiscoveryQueries.includes("solana meme"));
  assert.ok(SETTINGS.searchDiscoveryQueries.includes("pump.fun"));
  assert.equal(SETTINGS.minVolume24h, 10_000_000);
  assert.equal(SETTINGS.minLiquidity, 10_000);
});


test("pair selection reports low-liquidity markets instead of mislabeling them as missing pairs", () => {
  const { selectBestPair, SETTINGS } = require("../scanner");
  const lowLiquidityPair = {
    chainId: "solana",
    pairAddress: "pair-low",
    baseToken: { address: "mint-low" },
    priceUsd: "0.001",
    liquidity: { usd: SETTINGS.minLiquidity - 1 },
    volume: { h24: 20_000_000 },
    txns: { h24: { buys: 1000, sells: 500 } }
  };

  assert.equal(selectBestPair([lowLiquidityPair]), lowLiquidityPair);
  const { getRejectionReasons } = require("../scanner");
  const rejected = getRejectionReasons({
    address: "mint-low", pairAddress: "pair-low", price: 0.001,
    liquidity: SETTINGS.minLiquidity - 1, volume24h: 20_000_000,
    transactions24h: 150, buyRatio24h: 0.66,
    priceChanges: { fiveMinutes: 0, oneHour: 0, sixHours: 0, twentyFourHours: 0 }
  });
  assert.ok(rejected.includes("LOW_LIQUIDITY"));
  assert.ok(!rejected.includes("MISSING_PAIR_ADDRESS"));
  assert.equal(selectBestPair([]), null);
});

test("pair selection still prefers a pair that meets the liquidity floor", () => {
  const { selectBestPair, SETTINGS } = require("../scanner");
  const lowLiquidityHighVolume = {
    chainId: "solana",
    pairAddress: "pair-low",
    baseToken: { address: "mint-a" },
    priceUsd: "0.001",
    liquidity: { usd: SETTINGS.minLiquidity - 1 },
    volume: { h24: 50_000_000 },
    txns: { h24: { buys: 1000, sells: 500 } }
  };
  const qualifyingPair = {
    chainId: "solana",
    pairAddress: "pair-qualified",
    baseToken: { address: "mint-a" },
    priceUsd: "0.001",
    liquidity: { usd: SETTINGS.minLiquidity },
    volume: { h24: 12_000_000 },
    txns: { h24: { buys: 500, sells: 300 } }
  };

  assert.equal(
    selectBestPair([lowLiquidityHighVolume, qualifyingPair]),
    qualifyingPair
  );
});

test("pair selection rejects non-Solana, unpriced, or incomplete pair records", () => {
  const { selectBestPair } = require("../scanner");
  assert.equal(selectBestPair([
    { chainId: "ethereum", pairAddress: "eth", baseToken: { address: "mint" }, priceUsd: "1" },
    { chainId: "solana", pairAddress: "unpriced", baseToken: { address: "mint" }, priceUsd: "0" },
    { chainId: "solana", baseToken: { address: "mint" }, priceUsd: "1" }
  ]), null);
});


test("discovery coverage reports per-source contribution, overlap, and distance from the requested cap", () => {
  const { buildDiscoveryCoverage } = require("../scanner");
  const coverage = buildDiscoveryCoverage([
    [
      { address: "shared-a", source: "LATEST_PROFILES" },
      { address: "profile-b", source: "LATEST_PROFILES" }
    ],
    [
      { address: "shared-a", source: "PAIR_SEARCH:pump" },
      { address: "search-b", source: "PAIR_SEARCH:pump" },
      { address: "search-c", source: "PAIR_SEARCH:pump" }
    ],
    [
      { address: "meta-a", source: "TRENDING_META:solana" }
    ]
  ], 1_000);

  assert.equal(coverage.target, 1_000);
  assert.equal(coverage.rawEntries, 6);
  assert.equal(coverage.uniqueBeforeCap, 5);
  assert.equal(coverage.selectedUnique, 5);
  assert.equal(coverage.shortfall, 995);
  assert.equal(coverage.capReached, false);
  assert.equal(coverage.sources[0].newUniqueAddresses, 2);
  assert.equal(coverage.sources[1].newUniqueAddresses, 2);
  assert.equal(coverage.sources[1].overlapsWithEarlierSources, 1);
  assert.equal(coverage.sources[2].newUniqueAddresses, 1);
});

test("discovery source metrics deduplicate repeated addresses within one source", () => {
  const { buildDiscoveryCoverage } = require("../scanner");
  const coverage = buildDiscoveryCoverage([[
    { address: "same", source: "LATEST_PROFILES" },
    { address: "same", source: "LATEST_PROFILES" },
    { address: "other", source: "LATEST_PROFILES" }
  ]], 1_000);
  assert.equal(coverage.rawEntries, 3);
  assert.equal(coverage.uniqueBeforeCap, 2);
  assert.equal(coverage.sources[0].uniqueWithinSource, 2);
});


test("near-miss report lists the closest rejected pair-backed tokens with gate progress", () => {
  const { buildNearMissReport, SETTINGS } = require("../scanner");
  const report = buildNearMissReport([
    {
      symbol: "FAR", address: "far", pairAddress: "pair-far", price: 1,
      eligible: false, score: 20, liquidity: 1000, volume24h: 10000,
      transactions24h: 2, buyRatio24h: 0.2,
      priceChanges: { fiveMinutes: -20 },
      rejectionReasons: ["LOW_LIQUIDITY", "LOW_24H_VOLUME", "LOW_TRANSACTION_ACTIVITY", "HEAVY_SELL_PRESSURE", "SEVERE_SHORT_TERM_PRICE_DROP"]
    },
    {
      symbol: "CLOSE", address: "close", pairAddress: "pair-close", price: 1,
      eligible: false, score: 75, liquidity: SETTINGS.minLiquidity * 0.9,
      volume24h: SETTINGS.minVolume24h * 0.8, transactions24h: 100,
      buyRatio24h: 0.6, priceChanges: { fiveMinutes: 1, oneHour: 0, sixHours: 0, twentyFourHours: 0 },
      rejectionReasons: ["LOW_LIQUIDITY", "LOW_24H_VOLUME"]
    },
    {
      symbol: "NO_PAIR", address: "no-pair", price: 1, eligible: false,
      rejectionReasons: ["NO_VALID_SOLANA_PAIR"]
    },
    {
      symbol: "APPROVED", address: "approved", pairAddress: "pair-approved",
      price: 1, eligible: true, rejectionReasons: []
    }
  ], 20);

  assert.equal(report.length, 2);
  assert.equal(report[0].symbol, "CLOSE");
  assert.equal(report[0].rejectionCount, 2);
  assert.equal(report[0].volumeVsMinimum, 0.8);
  assert.equal(report[0].liquidityVsMinimum, 0.9);
  assert.deepEqual(report[0].rejectionReasons, ["LOW_LIQUIDITY", "LOW_24H_VOLUME"]);
});


test("classifies $1M-$2M volume as exploratory while preserving higher tiers", () => {
  const { getVolumeTier } = require("../scanner");
  assert.equal(getVolumeTier(999_999), "REJECTED");
  assert.equal(getVolumeTier(1_000_000), "EXPLORATORY");
  assert.equal(getVolumeTier(1_999_999), "EXPLORATORY");
  assert.equal(getVolumeTier(2_000_000), "QUALIFIED");
  assert.equal(getVolumeTier(10_000_000), "PREMIUM");
});

test("exploratory tier enforces requested depth, activity, buy pressure and six-hour confirmation", () => {
  const { getRejectionReasons, SETTINGS } = require("../scanner");
  const token = {
    address: "exploratory-mint", pairAddress: "exploratory-pair",
    pairAgeStatus: "ESTABLISHED",
    price: 0.01, volume24h: 1_500_000, liquidity: 75_000,
    transactions24h: 200, buyRatio24h: 0.52,
    activity: {
      oneHour: { transactions: 25, buyRatio: 0.52 },
      sixHours: { transactions: SETTINGS.minQualifiedSixHourTransactions, buyRatio: SETTINGS.minQualifiedSixHourBuyRatio }
    },
    priceChanges: { fiveMinutes: 0, oneHour: 0, sixHours: 0, twentyFourHours: 0 }
  };
  assert.deepEqual(getRejectionReasons(token), []);
  assert.ok(getRejectionReasons({ ...token, liquidity: 74_999 }).includes("EXPLORATORY_TIER_LIQUIDITY_BELOW_75000"));
  assert.ok(getRejectionReasons({ ...token, transactions24h: 199 }).includes("EXPLORATORY_TIER_TRANSACTIONS_BELOW_200"));
  assert.ok(getRejectionReasons({ ...token, buyRatio24h: 0.51 }).includes("EXPLORATORY_TIER_WEAK_24H_BUY_PRESSURE"));
  assert.ok(getRejectionReasons({ ...token, activity: { ...token.activity, oneHour: { transactions: 24, buyRatio: 0.6 } } }).includes("EXPLORATORY_TIER_LOW_1H_ACTIVITY"));
  assert.ok(getRejectionReasons({ ...token, activity: { ...token.activity, oneHour: { transactions: 25, buyRatio: 0.51 } } }).includes("EXPLORATORY_TIER_WEAK_1H_BUY_PRESSURE"));
  assert.ok(getRejectionReasons({ ...token, activity: { ...token.activity, sixHours: { transactions: 99, buyRatio: 0.6 } } }).includes("EXPLORATORY_TIER_LOW_6H_ACTIVITY"));
  assert.ok(getRejectionReasons({ ...token, activity: { ...token.activity, sixHours: { transactions: 100, buyRatio: 0.49 } } }).includes("EXPLORATORY_TIER_WEAK_6H_BUY_PRESSURE"));
});


test("missing or malformed price-change windows are unknown and block scanner eligibility", () => {
  const { getPriceChanges, getRejectionReasons } = require("../scanner");
  const missing = getPriceChanges({ priceChange: { m5: 1, h1: 2, h6: 3 } });
  assert.deepEqual(missing, {
    fiveMinutes: 1, oneHour: 2, sixHours: 3, twentyFourHours: null
  });
  const candidate = {
    address: "mint-complete", pairAddress: "pair-complete", pairAgeStatus: "ESTABLISHED", price: 1,
    liquidity: 100000, volume24h: 12000000, transactions24h: 500,
    buyRatio24h: 0.6,
    activity: {
      oneHour: { transactions: 50, buyRatio: 0.6 },
      sixHours: { transactions: 150, buyRatio: 0.6 }
    },
    priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 3, twentyFourHours: 4 }
  };
  assert.deepEqual(getRejectionReasons(candidate), []);
  const incomplete = getRejectionReasons({
    ...candidate,
    priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: null, twentyFourHours: 4 }
  });
  assert.deepEqual(incomplete, ["MISSING_PRICE_CHANGE_DATA_6H"]);
  const malformed = getRejectionReasons({
    ...candidate,
    priceChanges: { ...candidate.priceChanges, oneHour: "not-a-number" }
  });
  assert.ok(malformed.includes("MISSING_PRICE_CHANGE_DATA_1H"));
});


test("discovery retries transient server errors but does not retry permanent client errors", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const originalFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  try {
    SETTINGS.retryAttempts = 3;
    SETTINGS.retryDelayMs = 0;
    let clientCalls = 0;
    global.fetch = async () => {
      clientCalls++;
      return { ok: false, status: 400, headers: { get: () => null } };
    };
    await assert.rejects(fetchJSON("https://example.invalid/client-error"), /HTTP 400/);
    assert.equal(clientCalls, 1);

    let serverCalls = 0;
    global.fetch = async () => {
      serverCalls++;
      if (serverCalls < 3) {
        return { ok: false, status: 503, headers: { get: () => null } };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/transient"), { ok: true });
    assert.equal(serverCalls, 3);
  } finally {
    global.fetch = originalFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});

test("discovery honors a bounded Retry-After delay on rate limits", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const originalFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  const originalSetTimeout = global.setTimeout;
  const waits = [];
  try {
    SETTINGS.retryAttempts = 2;
    SETTINGS.retryDelayMs = 0;
    global.setTimeout = (callback, ms) => {
      waits.push(ms);
      return originalSetTimeout(callback, 0);
    };
    let calls = 0;
    global.fetch = async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 429, headers: { get: name => name === "retry-after" ? "45" : null } };
      }
      return { ok: true, status: 200, json: async () => ["ok"] };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/rate-limit"), ["ok"]);
    assert.equal(calls, 2);
    assert.ok(waits.includes(30_000));
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});


test("empty scanner runs retain discovery coverage and empty near-miss diagnostics", () => {
  const { emptyScanResult } = require("../scanner");
  const coverage = {
    target: 1000, rawEntries: 0, uniqueBeforeCap: 0,
    selectedUnique: 0, shortfall: 1000, capReached: false, sources: []
  };
  const diagnostics = [{ source: "JUPITER_TOP", status: "FAILED", count: 0, error: "HTTP 503" }];
  const empty = emptyScanResult(coverage, diagnostics);
  assert.deepEqual(empty, []);
  assert.equal(empty.discoveryCoverage, coverage);
  assert.deepEqual(empty.discoveryDiagnostics, diagnostics);
  assert.deepEqual(empty.nearMisses, []);
  assert.equal(empty.marketDataCoverage.requestedTokens, 0);
});


test("discovery normalizes whitespace and rejects blank token addresses across sources", () => {
  const { extractSolanaMetaTokens, extractSolanaSearchTokens, selectBalancedAddresses } = require("../scanner");
  const meta = extractSolanaMetaTokens({
    pairs: [
      { chainId: "solana", baseToken: { address: "  mint-a  " } },
      { chainId: "solana", baseToken: { address: "   " } },
      { chainId: "solana", baseToken: { address: "mint-a" } }
    ]
  }, "whitespace");
  const search = extractSolanaSearchTokens({
    pairs: [
      { chainId: "solana", baseToken: { address: "  mint-b " } },
      { chainId: "solana", baseToken: { address: "" } }
    ]
  }, "whitespace");
  assert.deepEqual(meta.map(item => item.address), ["mint-a"]);
  assert.deepEqual(search.map(item => item.address), ["mint-b"]);
  assert.deepEqual(selectBalancedAddresses([[" mint-c ", "  "]], 10), ["mint-c"]);
});


test("Jupiter Token API contributes recent, traded, trending and organic discovery feeds at free-tier pace", async () => {
  const {
    fetchJupiterDiscoveryFeeds,
    extractJupiterDiscoveryTokens,
    JUPITER_DISCOVERY_ENDPOINTS,
    SETTINGS
  } = require("../scanner");
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  const originalKey = process.env.JUPITER_API_KEY;
  const originalAttempts = SETTINGS.retryAttempts;
  const waits = [];
  const calls = [];
  let active = 0;
  let maxActive = 0;
  try {
    process.env.JUPITER_API_KEY = "unit-test-jupiter-key";
    SETTINGS.retryAttempts = 1;
    global.setTimeout = (callback, ms) => {
      waits.push(ms);
      return originalSetTimeout(callback, 0);
    };
    global.fetch = async (url, options) => {
      active++;
      maxActive = Math.max(maxActive, active);
      calls.push({ url, options });
      await Promise.resolve();
      active--;
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: "  mint-jupiter-a  " },
          { id: "mint-jupiter-a" },
          { id: "mint-jupiter-b" },
          { symbol: "NO_MINT" }
        ]
      };
    };
    const feeds = await fetchJupiterDiscoveryFeeds();
    assert.equal(JUPITER_DISCOVERY_ENDPOINTS.length, 13);
    assert.equal(calls.length, 13);
    assert.equal(feeds.length, 13);
    assert.equal(maxActive, 1);
    assert.ok(waits.filter(ms => ms === 1000).length >= 12);
    assert.ok(calls.every(call => call.options.headers["x-api-key"] === "unit-test-jupiter-key"));
    assert.deepEqual(feeds[0].map(item => item.address), ["mint-jupiter-a", "mint-jupiter-b"]);
    assert.ok(JUPITER_DISCOVERY_ENDPOINTS.some(item => item.path === "/toptraded/1h?limit=100"));
    assert.ok(JUPITER_DISCOVERY_ENDPOINTS.some(item => item.path === "/toptrending/5m?limit=100"));
    assert.ok(JUPITER_DISCOVERY_ENDPOINTS.some(item => item.path === "/toporganicscore/24h?limit=100"));
    assert.deepEqual(
      extractJupiterDiscoveryTokens([{ id: " mint-x " }, { id: "mint-x" }], "TEST").map(item => item.address),
      ["mint-x"]
    );
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    SETTINGS.retryAttempts = originalAttempts;
    if (originalKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = originalKey;
  }
});


test("market-data batch failures remain visible in coverage diagnostics", async () => {
  const { fetchAllMarketPairs } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldBatchSize = SETTINGS.batchSize;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.batchSize = 1;
    SETTINGS.retryAttempts = 1;
    global.setTimeout = (callback, ms) => oldSetTimeout(callback, 0);
    global.fetch = async url => {
      if (url.endsWith("/bad-mint")) {
        return { ok: false, status: 503, headers: { get: () => null } };
      }
      return {
        ok: true,
        json: async () => [{
          chainId: "solana", pairAddress: "pair-good",
          baseToken: { address: "good-mint" }
        }]
      };
    };
    const pairs = await fetchAllMarketPairs([
      { address: "bad-mint" }, { address: "good-mint" }
    ]);
    assert.equal(pairs.length, 1);
    assert.equal(pairs.marketDataCoverage.requestedTokens, 2);
    assert.equal(pairs.marketDataCoverage.totalBatches, 2);
    assert.equal(pairs.marketDataCoverage.completedBatches, 1);
    assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
    assert.equal(pairs.marketDataCoverage.failedBatches[0].batch, 1);
    assert.equal(pairs.marketDataCoverage.complete, false);
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    SETTINGS.batchSize = oldBatchSize;
    SETTINGS.retryAttempts = oldAttempts;
  }
});


test("discovery coverage names feeds even when a provider returns no tokens", () => {
  const { buildDiscoveryCoverage } = require("../scanner");
  const emptyJupiterFeed = [];
  Object.defineProperty(emptyJupiterFeed, "source", { value: "JUPITER_TOPTRADED_1H" });
  const coverage = buildDiscoveryCoverage([emptyJupiterFeed], 100);
  assert.equal(coverage.sources[0].source, "JUPITER_TOPTRADED_1H");
  assert.equal(coverage.sources[0].rawEntries, 0);
});


test("missing Jupiter API key is reported as skipped feeds without making network calls", async () => {
  const { fetchJupiterDiscoveryFeeds, JUPITER_DISCOVERY_ENDPOINTS } = require("../scanner");
  const originalKey = process.env.JUPITER_API_KEY;
  const originalFetch = global.fetch;
  let calls = 0;
  try {
    delete process.env.JUPITER_API_KEY;
    global.fetch = async () => { calls++; throw new Error("Must not fetch without an API key"); };
    const feeds = await fetchJupiterDiscoveryFeeds();
    assert.equal(feeds.length, JUPITER_DISCOVERY_ENDPOINTS.length);
    assert.equal(calls, 0);
    assert.ok(feeds.every(feed => feed.length === 0 && typeof feed.source === "string"));
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = originalKey;
  }
});


test("Jupiter discovery requests forward the configured API key header", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let receivedHeaders;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async (url, options) => {
      receivedHeaders = options.headers;
      return { ok: true, json: async () => ({ authenticated: true }) };
    };
    const result = await fetchJSON("https://example.invalid/jupiter", {
      "x-api-key": "test-key"
    });
    assert.deepEqual(result, { authenticated: true });
    assert.equal(receivedHeaders["x-api-key"], "test-key");
    assert.equal(receivedHeaders.accept, "application/json");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("discovery feed diagnostics distinguish healthy, failed and skipped sources", () => {
  const { tagDiscoveryFeed } = require("../scanner");
  const healthy = tagDiscoveryFeed([{ address: "mint-a" }], "DEX_SEARCH", "OK");
  const failed = tagDiscoveryFeed([], "JUPITER_TOP", "FAILED", "HTTP 503");
  const skipped = tagDiscoveryFeed([], "JUPITER_RECENT", "SKIPPED_NO_API_KEY");
  assert.deepEqual(healthy.diagnostic, {
    source: "DEX_SEARCH", status: "OK", count: 1, error: null
  });
  assert.equal(failed.diagnostic.status, "FAILED");
  assert.equal(failed.diagnostic.error, "HTTP 503");
  assert.equal(skipped.diagnostic.status, "SKIPPED_NO_API_KEY");
});


test("full scanner integrates discovery, market data, pair selection, eligibility and coverage", async () => {
  const { scanTokens } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldEnv = process.env.WATCHLIST_TOKENS;
  const saved = {
    useLatestProfiles: SETTINGS.useLatestProfiles,
    useLatestBoosts: SETTINGS.useLatestBoosts,
    useTopBoosts: SETTINGS.useTopBoosts,
    useCommunityTakeovers: SETTINGS.useCommunityTakeovers,
    useRecentProfileUpdates: SETTINGS.useRecentProfileUpdates,
    useLatestAds: SETTINGS.useLatestAds,
    useJupiterTokenDiscovery: SETTINGS.useJupiterTokenDiscovery,
    searchDiscoveryQueries: SETTINGS.searchDiscoveryQueries,
    maxTrendingMetasToFetch: SETTINGS.maxTrendingMetasToFetch,
    retryAttempts: SETTINGS.retryAttempts
  };
  const mint = "So11111111111111111111111111111111111111112";
  const pair = {
    chainId: "solana",
    pairAddress: "pair-full-scan",
    dexId: "raydium",
    baseToken: { address: mint, name: "Test Token", symbol: "TEST" },
    quoteToken: { address: SETTINGS.preferredQuoteTokens[0], symbol: "SOL" },
    priceUsd: "0.01",
    liquidity: { usd: 150000 },
    volume: { h24: 12000000, h1: 600000, h6: 3000000, m5: 50000 },
    txns: {
      h24: { buys: 400, sells: 100 },
      h1: { buys: 40, sells: 10 },
      h6: { buys: 200, sells: 50 },
      m5: { buys: 10, sells: 2 }
    },
    priceChange: { m5: 1, h1: 5, h6: 10, h24: 20 },
    pairCreatedAt: Date.now() - 60 * 60 * 1000,
    fdv: 1000000,
    marketCap: 900000,
    url: "https://example.invalid/pair"
  };
  try {
    SETTINGS.useLatestProfiles = true;
    SETTINGS.useLatestBoosts = false;
    SETTINGS.useTopBoosts = false;
    SETTINGS.useCommunityTakeovers = false;
    SETTINGS.useRecentProfileUpdates = false;
    SETTINGS.useLatestAds = false;
    SETTINGS.useJupiterTokenDiscovery = false;
    SETTINGS.searchDiscoveryQueries = ["test-token"];
    SETTINGS.maxTrendingMetasToFetch = 1;
    SETTINGS.retryAttempts = 1;
    delete process.env.WATCHLIST_TOKENS;
    global.setTimeout = (callback, ms) => oldSetTimeout(callback, 0);
    global.fetch = async url => {
      let payload = [];
      if (url.includes("/token-profiles/latest/v1")) {
        payload = [{ chainId: "solana", tokenAddress: mint }];
      } else if (url.includes("/latest/dex/search")) {
        payload = { pairs: [pair] };
      } else if (url.includes("/metas/trending/v1")) {
        payload = [];
      } else if (url.includes("/tokens/v1/solana/")) {
        payload = [pair];
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => payload };
    };
    const result = await scanTokens();
    assert.equal(result.length, 1);
    assert.equal(result[0].address, mint);
    assert.equal(result[0].eligible, true);
    assert.equal(result[0].volumeTier, "PREMIUM");
    assert.ok(result[0].score >= 0 && result[0].score <= 100);
    assert.ok(result.discoveryCoverage.uniqueBeforeCap >= 1);
    assert.ok(result.discoveryDiagnostics.some(item => item.source === "LATEST_PROFILES" && item.status === "OK"));
    assert.equal(result.marketDataCoverage.complete, true);
    assert.deepEqual(result.nearMisses, []);

    global.fetch = async url => {
      let payload = [];
      if (url.includes("/token-profiles/latest/v1")) {
        payload = [{ chainId: "solana", tokenAddress: mint }];
      } else if (url.includes("/latest/dex/search")) {
        payload = { pairs: [] };
      } else if (url.includes("/metas/trending/v1")) {
        payload = [];
      } else if (url.includes("/tokens/v1/solana/")) {
        payload = [];
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => payload };
    };
    const missingPair = await scanTokens();
    assert.equal(missingPair.length, 1);
    assert.equal(missingPair[0].eligible, false);
    assert.deepEqual(missingPair[0].rejectionReasons, ["NO_VALID_SOLANA_PAIR"]);
    assert.equal(missingPair.marketDataCoverage.complete, true);
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    if (oldEnv === undefined) delete process.env.WATCHLIST_TOKENS;
    else process.env.WATCHLIST_TOKENS = oldEnv;
    Object.assign(SETTINGS, saved);
  }
});


test("full scanner returns a diagnostic empty result when every discovery source is empty", async () => {
  const { scanTokens, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldWatchlist = process.env.WATCHLIST_TOKENS;
  const previous = {
    latestProfiles: SETTINGS.useLatestProfiles,
    latestBoosts: SETTINGS.useLatestBoosts,
    topBoosts: SETTINGS.useTopBoosts,
    takeovers: SETTINGS.useCommunityTakeovers,
    profileUpdates: SETTINGS.useRecentProfileUpdates,
    ads: SETTINGS.useLatestAds,
    jupiter: SETTINGS.useJupiterTokenDiscovery,
    queries: SETTINGS.searchDiscoveryQueries
  };
  try {
    SETTINGS.useLatestProfiles = false;
    SETTINGS.useLatestBoosts = false;
    SETTINGS.useTopBoosts = false;
    SETTINGS.useCommunityTakeovers = false;
    SETTINGS.useRecentProfileUpdates = false;
    SETTINGS.useLatestAds = false;
    SETTINGS.useJupiterTokenDiscovery = false;
    SETTINGS.searchDiscoveryQueries = [];
    delete process.env.WATCHLIST_TOKENS;
    global.fetch = async () => ({
      ok: true,
      json: async () => []
    });
    const result = await scanTokens();
    assert.deepEqual(result, []);
    assert.ok(Array.isArray(result.discoveryDiagnostics));
    assert.equal(result.discoveryDiagnostics.length, 21);
    assert.ok(result.discoveryDiagnostics.every(item =>
      item.status === "DISABLED" || item.status === "OK"
    ));
    assert.equal(result.marketDataCoverage.complete, true);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.useLatestProfiles = previous.latestProfiles;
    SETTINGS.useLatestBoosts = previous.latestBoosts;
    SETTINGS.useTopBoosts = previous.topBoosts;
    SETTINGS.useCommunityTakeovers = previous.takeovers;
    SETTINGS.useRecentProfileUpdates = previous.profileUpdates;
    SETTINGS.useLatestAds = previous.ads;
    SETTINGS.useJupiterTokenDiscovery = previous.jupiter;
    SETTINGS.searchDiscoveryQueries = previous.queries;
    if (oldWatchlist === undefined) delete process.env.WATCHLIST_TOKENS;
    else process.env.WATCHLIST_TOKENS = oldWatchlist;
  }
});


function makePremiumPair(index, overrides = {}) {
  const address = "scanner-mint-" + index;
  return {
    chainId: "solana",
    pairAddress: "scanner-pair-" + index,
    dexId: "raydium",
    baseToken: { address, name: "Scanner Test Token", symbol: "ST" + index },
    quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" },
    priceUsd: "1",
    liquidity: { usd: 150000 },
    volume: { h24: 12000000, h6: 3000000, h1: 500000, m5: 50000 },
    txns: {
      h24: { buys: 300, sells: 200 },
      h6: { buys: 120, sells: 80 },
      h1: { buys: 40, sells: 10 },
      m5: { buys: 8, sells: 3 }
    },
    priceChange: { m5: 2, h1: 3, h6: 5, h24: 10 },
    pairCreatedAt: Date.now() - 24 * 60 * 60 * 1000,
    ...overrides
  };
}

test("scanner pipeline builds eligible tokens and preserves discovery and market-data diagnostics", async () => {
  const { scanTokens } = require("../scanner");
  const discovered = [{ address: "scanner-mint-1", discoverySources: ["JUPITER_TOPTRADED_1H"] }];
  const discoveryCoverage = { target: 1000, rawEntries: 1, selectedUnique: 1, shortfall: 999 };
  const discoveryDiagnostics = [{ source: "JUPITER_TOPTRADED_1H", status: "OK", count: 1, error: null }];
  Object.defineProperties(discovered, {
    discoveryCoverage: { value: discoveryCoverage },
    discoveryDiagnostics: { value: discoveryDiagnostics }
  });
  const pairs = [makePremiumPair(1)];
  const marketDataCoverage = {
    requestedTokens: 1, batchSize: 30, totalBatches: 1,
    completedBatches: 1, failedBatchCount: 0, failedBatches: [],
    receivedPairs: 1, complete: true
  };
  Object.defineProperty(pairs, "marketDataCoverage", { value: marketDataCoverage });
  const result = await scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => pairs
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].eligible, true);
  assert.equal(result[0].volumeTier, "PREMIUM");
  assert.deepEqual(result.discoveryCoverage, discoveryCoverage);
  assert.deepEqual(result.discoveryDiagnostics, discoveryDiagnostics);
  assert.deepEqual(result.marketDataCoverage, marketDataCoverage);
  assert.ok(Array.isArray(result.nearMisses));
});

test("scanner retains missing-pair rejection rather than dropping discovered tokens", async () => {
  const { scanTokens } = require("../scanner");
  const discovered = [{ address: "scanner-no-pair", discoverySources: ["JUPITER_RECENT"] }];
  const pairs = [];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, totalBatches: 1, completedBatches: 1, failedBatchCount: 0, receivedPairs: 0, complete: true }
  });
  const result = await scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => pairs
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].eligible, false);
  assert.deepEqual(result[0].rejectionReasons, ["NO_VALID_SOLANA_PAIR"]);
});

test("scanner applies the top-candidate cap after eligibility without changing the eligibility rules", async () => {
  const { scanTokens, SETTINGS } = require("../scanner");
  const count = SETTINGS.maxCandidatesToReturn + 1;
  const discovered = Array.from({ length: count }, (_, index) => ({
    address: "scanner-cap-mint-" + index,
    discoverySources: ["TEST_FEED"]
  }));
  const pairs = Array.from({ length: count }, (_, index) => makePremiumPair(index, {
    baseToken: {
      address: "scanner-cap-mint-" + index,
      name: "Cap Test Token",
      symbol: "CAP" + index
    },
    pairAddress: "scanner-cap-pair-" + index,
    volume: { h24: 12000000 + index, h6: 3000000, h1: 500000, m5: 50000 }
  }));
  const result = await scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => pairs
  });
  assert.equal(result.filter(token => token.eligible).length, SETTINGS.maxCandidatesToReturn);
  const capped = result.filter(token => token.rejectionReasons?.includes("VOLUME_RANK_LIMIT"));
  assert.equal(capped.length, 1);
  assert.equal(capped[0].eligible, false);
});


test("market-data batching reports malformed responses as incomplete instead of empty success", async () => {
  const { fetchAllMarketPairs, SETTINGS } = require("../scanner");
  const originalFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const tokens = Array.from({ length: SETTINGS.batchSize + 1 }, (_, index) => ({
    address: "market-batch-mint-" + index
  }));
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        json: async () => calls === 1 ? [{ pairAddress: "first-batch-pair" }] : { unexpected: true }
      };
    };
    const pairs = await fetchAllMarketPairs(tokens);
    assert.equal(calls, 2);
    assert.equal(pairs.length, 1);
    assert.equal(pairs.marketDataCoverage.requestedTokens, tokens.length);
    assert.equal(pairs.marketDataCoverage.totalBatches, 2);
    assert.equal(pairs.marketDataCoverage.completedBatches, 1);
    assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
    assert.equal(pairs.marketDataCoverage.complete, false);
    assert.match(pairs.marketDataCoverage.failedBatches[0].reason, /MARKET_DATA_RESPONSE_NOT_ARRAY/);
  } finally {
    global.fetch = originalFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("empty market-data input returns complete zero-batch coverage without network calls", async () => {
  const { fetchAllMarketPairs } = require("../scanner");
  const originalFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async () => { calls++; throw new Error("No request expected"); };
    const pairs = await fetchAllMarketPairs([]);
    assert.equal(pairs.length, 0);
    assert.equal(calls, 0);
    assert.deepEqual(pairs.marketDataCoverage, {
      requestedTokens: 0,
      batchSize: require("../scanner").SETTINGS.batchSize,
      totalBatches: 0,
      completedBatches: 0,
      failedBatchCount: 0,
      failedBatches: [],
      receivedPairs: 0,
      complete: true
    });
  } finally {
    global.fetch = originalFetch;
  }
});


test("full scanner builds and ranks a fully qualified Solana market pair", async () => {
  const { scanTokens, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldWatchlist = process.env.WATCHLIST_TOKENS;
  const oldJupiterKey = process.env.JUPITER_API_KEY;
  const previous = {
    flags: [
      SETTINGS.useLatestProfiles, SETTINGS.useLatestBoosts, SETTINGS.useTopBoosts,
      SETTINGS.useCommunityTakeovers, SETTINGS.useRecentProfileUpdates,
      SETTINGS.useLatestAds, SETTINGS.useJupiterTokenDiscovery
    ],
    queries: SETTINGS.searchDiscoveryQueries
  };
  const mint = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const pair = {
    chainId: "solana",
    dexId: "raydium",
    pairAddress: "qualified-pair-address",
    baseToken: { address: mint, name: "Qualified Token", symbol: "QUAL" },
    quoteToken: { address: SETTINGS.preferredQuoteTokens[0], symbol: "SOL" },
    priceUsd: "0.01",
    liquidity: { usd: 250000 },
    volume: { m5: 10000, h1: 100000, h6: 1000000, h24: 12000000 },
    txns: {
      m5: { buys: 20, sells: 10 },
      h1: { buys: 60, sells: 40 },
      h6: { buys: 200, sells: 100 },
      h24: { buys: 1000, sells: 500 }
    },
    priceChange: { m5: 2, h1: 5, h6: 8, h24: 12 },
    pairCreatedAt: Date.now() - 24 * 60 * 60 * 1000,
    fdv: 50000000,
    marketCap: 30000000
  };
  try {
    SETTINGS.useLatestProfiles = false;
    SETTINGS.useLatestBoosts = false;
    SETTINGS.useTopBoosts = false;
    SETTINGS.useCommunityTakeovers = false;
    SETTINGS.useRecentProfileUpdates = false;
    SETTINGS.useLatestAds = false;
    SETTINGS.useJupiterTokenDiscovery = true;
    SETTINGS.searchDiscoveryQueries = [];
    process.env.WATCHLIST_TOKENS = "";
    process.env.JUPITER_API_KEY = "test-jupiter-key";
    global.setTimeout = (callback, ms, ...args) =>
      oldSetTimeout(callback, ms === 1000 ? 0 : ms, ...args);
    global.fetch = async url => ({
      ok: true,
      json: async () => url.includes("/tokens/v1/solana/")
        ? [pair]
        : url.startsWith("https://api.jup.ag/tokens/v2/")
          ? [{ id: mint, organicScore: 91, isVerified: true, holderCount: 1500 }]
          : []
    });
    const result = await scanTokens();
    assert.equal(result.length, 1);
    assert.equal(result[0].address, mint);
    assert.equal(result[0].eligible, true);
    assert.equal(result[0].volumeTier, "PREMIUM");
    assert.equal(result[0].jupiterOrganicScore, 91);
    assert.equal(result[0].jupiterVerified, true);
    assert.equal(result[0].jupiterHolderCount, 1500);
    assert.ok(Number.isFinite(result[0].score));
    assert.ok(result[0].score >= 0 && result[0].score <= 100);
    assert.equal(result.marketDataCoverage.complete, true);
    assert.equal(result.discoveryDiagnostics.length, 21);
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    if (oldJupiterKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = oldJupiterKey;
    [
      SETTINGS.useLatestProfiles, SETTINGS.useLatestBoosts, SETTINGS.useTopBoosts,
      SETTINGS.useCommunityTakeovers, SETTINGS.useRecentProfileUpdates,
      SETTINGS.useLatestAds, SETTINGS.useJupiterTokenDiscovery
    ] = previous.flags;
    SETTINGS.searchDiscoveryQueries = previous.queries;
    if (oldWatchlist === undefined) delete process.env.WATCHLIST_TOKENS;
    else process.env.WATCHLIST_TOKENS = oldWatchlist;
  }
});

test("full scanner rejects a high-volume pair when any required price window is missing", async () => {
  const { scanTokens, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldWatchlist = process.env.WATCHLIST_TOKENS;
  const previous = {
    flags: [
      SETTINGS.useLatestProfiles, SETTINGS.useLatestBoosts, SETTINGS.useTopBoosts,
      SETTINGS.useCommunityTakeovers, SETTINGS.useRecentProfileUpdates,
      SETTINGS.useLatestAds, SETTINGS.useJupiterTokenDiscovery
    ],
    queries: SETTINGS.searchDiscoveryQueries
  };
  const mint = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const pair = {
    chainId: "solana", pairAddress: "missing-window-pair",
    baseToken: { address: mint, symbol: "MISS" },
    quoteToken: { address: SETTINGS.preferredQuoteTokens[0], symbol: "SOL" },
    priceUsd: "0.01", liquidity: { usd: 250000 },
    volume: { h24: 12000000 },
    txns: { h24: { buys: 1000, sells: 500 }, h1: { buys: 60, sells: 40 }, h6: { buys: 200, sells: 100 } },
    priceChange: { m5: 2, h1: 5, h24: 12 }
  };
  try {
    SETTINGS.useLatestProfiles = true;
    SETTINGS.useLatestBoosts = false;
    SETTINGS.useTopBoosts = false;
    SETTINGS.useCommunityTakeovers = false;
    SETTINGS.useRecentProfileUpdates = false;
    SETTINGS.useLatestAds = false;
    SETTINGS.useJupiterTokenDiscovery = false;
    SETTINGS.searchDiscoveryQueries = [];
    process.env.WATCHLIST_TOKENS = "";
    global.fetch = async url => ({
      ok: true,
      json: async () => url.includes("/token-profiles/latest/v1")
        ? [{ chainId: "solana", tokenAddress: mint }]
        : url.includes("/tokens/v1/solana/")
          ? [pair]
          : []
    });
    const result = await scanTokens();
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, false);
    assert.ok(result[0].rejectionReasons.includes("MISSING_PRICE_CHANGE_DATA_6H"));
  } finally {
    global.fetch = oldFetch;
    [
      SETTINGS.useLatestProfiles, SETTINGS.useLatestBoosts, SETTINGS.useTopBoosts,
      SETTINGS.useCommunityTakeovers, SETTINGS.useRecentProfileUpdates,
      SETTINGS.useLatestAds, SETTINGS.useJupiterTokenDiscovery
    ] = previous.flags;
    SETTINGS.searchDiscoveryQueries = previous.queries;
    if (oldWatchlist === undefined) delete process.env.WATCHLIST_TOKENS;
    else process.env.WATCHLIST_TOKENS = oldWatchlist;
  }
});


test("Jupiter discovery retains bounded organic score, verification and holder metadata", () => {
  const { extractJupiterDiscoveryTokens } = require("../scanner");
  const tokens = extractJupiterDiscoveryTokens([
    { id: "mint-organic", organicScore: 87.5, isVerified: true, holderCount: 1200 },
    { id: "mint-bad-score", organicScore: 101, isVerified: false, holderCount: -1 },
    { id: "", organicScore: 99 }
  ], "JUPITER_TOP");
  assert.equal(tokens.length, 2);
  assert.deepEqual(tokens[0], {
    address: "mint-organic", source: "JUPITER_TOP",
    organicScore: 87.5, isVerified: true, holderCount: 1200
  });
  assert.deepEqual(tokens[1], {
    address: "mint-bad-score", source: "JUPITER_TOP",
    organicScore: null, isVerified: false, holderCount: null
  });
});


test("Solana discovery address validation accepts 32-byte base58 keys and rejects malformed addresses", () => {
  const { isValidSolanaAddress } = require("../scanner");
  assert.equal(isValidSolanaAddress("11111111111111111111111111111111"), true);
  assert.equal(isValidSolanaAddress("So11111111111111111111111111111111111111112"), true);
  assert.equal(isValidSolanaAddress("not-a-solana-address"), false);
  assert.equal(isValidSolanaAddress("1111111111111111111111111111111"), false);
  assert.equal(isValidSolanaAddress("111111111111111111111111111111111"), false);
  assert.equal(isValidSolanaAddress(""), false);
  assert.equal(isValidSolanaAddress(null), false);
});


test("discovery feed diagnostics count malformed addresses without losing source health", () => {
  const { filterValidDiscoveryQueue, tagDiscoveryFeed } = require("../scanner");
  const feed = tagDiscoveryFeed([
    { address: "So11111111111111111111111111111111111111112", source: "TEST" },
    { address: "bad-mint", source: "TEST" },
    { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", source: "TEST" }
  ], "TEST_FEED", "OK");
  const filtered = filterValidDiscoveryQueue(feed);
  assert.equal(filtered.length, 2);
  assert.equal(filtered.diagnostic.source, "TEST_FEED");
  assert.equal(filtered.diagnostic.status, "OK");
  assert.equal(filtered.diagnostic.rawCount, 3);
  assert.equal(filtered.diagnostic.count, 2);
  assert.equal(filtered.diagnostic.invalidAddressCount, 1);
});


test("pair-age validation distinguishes unknown, invalid, future, fresh and established timestamps", () => {
  const { getTokenAgeDetails } = require("../scanner");
  const now = 1_800_000_000_000;

  assert.deepEqual(getTokenAgeDetails(null, now), {
    status: "UNKNOWN", ageHours: null, timestamp: null
  });
  assert.equal(getTokenAgeDetails("not-a-date", now).status, "INVALID");
  assert.equal(getTokenAgeDetails(0, now).status, "INVALID");

  const seconds = Math.floor((now - 2 * 60 * 60 * 1000) / 1000);
  const fromSeconds = getTokenAgeDetails(seconds, now);
  assert.equal(fromSeconds.status, "NEW_LAUNCH");
  assert.ok(Math.abs(fromSeconds.ageHours - 2) < 0.001);

  assert.equal(getTokenAgeDetails(now + 5 * 60 * 1000, now).status, "FUTURE");
  assert.equal(getTokenAgeDetails(now + 30_000, now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(now - 72 * 60 * 60 * 1000, now).status, "ESTABLISHED");
});

test("scanner rejects invalid and materially future-dated pair creation timestamps", () => {
  const { buildToken, SETTINGS } = require("../scanner");
  const now = Date.now();
  const base = makePremiumPair(9001, {
    pairCreatedAt: now + 5 * 60 * 1000
  });
  const future = buildToken(base, ["TEST_FEED"]);
  assert.equal(future.pairAgeStatus, "FUTURE");
  assert.equal(future.eligible, false);
  assert.ok(future.rejectionReasons.includes("FUTURE_PAIR_CREATED_AT"));

  const invalid = buildToken({ ...base, pairCreatedAt: "invalid-date" }, ["TEST_FEED"]);
  assert.equal(invalid.pairAgeStatus, "INVALID");
  assert.equal(invalid.eligible, false);
  assert.ok(invalid.rejectionReasons.includes("INVALID_PAIR_CREATED_AT"));

  const unknown = buildToken({ ...base, pairCreatedAt: null }, ["TEST_FEED"]);
  assert.equal(unknown.pairAgeStatus, "UNKNOWN");
  assert.equal(unknown.eligible, false);
  assert.ok(unknown.rejectionReasons.includes("UNKNOWN_PAIR_AGE"));
  assert.ok(!unknown.rejectionReasons.includes("INVALID_PAIR_CREATED_AT"));
  assert.ok(!unknown.rejectionReasons.includes("FUTURE_PAIR_CREATED_AT"));
  assert.ok(Number.isFinite(SETTINGS.newTokenHours));
});

test("discovery provider groups isolate unexpected failures and preserve healthy feeds", async () => {
  const { runDiscoveryGroup, tagDiscoveryFeed } = require("../scanner");
  const healthy = tagDiscoveryFeed([{ address: "healthy-mint" }], "HEALTHY", "OK");
  const failed = await runDiscoveryGroup("BROKEN_PROVIDER", async () => {
    throw new Error("simulated provider outage");
  });
  const preserved = await runDiscoveryGroup("HEALTHY_PROVIDER", async () => [healthy]);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].diagnostic.status, "FAILED");
  assert.match(failed[0].diagnostic.error, /simulated provider outage/);
  assert.equal(preserved[0].length, 1);
  assert.equal(preserved[0].diagnostic.status, "OK");
});

test("discovery provider groups classify malformed group results", async () => {
  const { runDiscoveryGroup } = require("../scanner");
  const result = await runDiscoveryGroup("MALFORMED_PROVIDER", async () => null);
  assert.equal(result.length, 1);
  assert.equal(result[0].diagnostic.status, "INVALID_RESPONSE");
  assert.equal(result[0].diagnostic.error, "DISCOVERY_GROUP_RESPONSE_NOT_ARRAY");
});

test("HTTP discovery retries transient rate limits and honors Retry-After", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldAttempts = SETTINGS.retryAttempts;
  const delays = [];
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    global.setTimeout = (callback, ms, ...args) => {
      delays.push(ms);
      return oldSetTimeout(callback, 0, ...args);
    };
    global.fetch = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: { get: name => name === "retry-after" ? "2" : null } };
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    };
    const result = await fetchJSON("https://example.invalid/discovery-test");
    assert.deepEqual(result, { recovered: true });
    assert.equal(calls, 2);
    assert.ok(delays.includes(2_000), "429 Retry-After delay should be honored");
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    SETTINGS.retryAttempts = oldAttempts;
  }
});
test("individual discovery tasks retain healthy feeds when a sibling feed throws", async () => {
  const { runDiscoveryTasks, tagDiscoveryFeed } = require("../scanner");
  const results = await runDiscoveryTasks([
    { source: "HEALTHY_FEED", run: async () => tagDiscoveryFeed([{ address: "mint-ok" }], "HEALTHY_FEED", "OK") },
    { source: "OUTAGE_FEED", run: async () => { throw new Error("feed unavailable"); } },
    { source: "EMPTY_FEED", run: async () => tagDiscoveryFeed([], "EMPTY_FEED", "OK") }
  ]);
  assert.equal(results.length, 3);
  assert.equal(results[0].length, 1);
  assert.equal(results[0].diagnostic.status, "OK");
  assert.equal(results[1].diagnostic.status, "FAILED");
  assert.match(results[1].diagnostic.error, /feed unavailable/);
  assert.equal(results[2].diagnostic.status, "OK");
});
test("pair-age freshness handles exact launch boundary, seconds, milliseconds and ISO timestamps", () => {
  const { getTokenAgeDetails, SETTINGS } = require("../scanner");
  const now = 1_800_000_000_000;
  const boundary = now - SETTINGS.newTokenHours * 60 * 60 * 1000;
  assert.equal(getTokenAgeDetails(boundary, now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(boundary - 1, now).status, "ESTABLISHED");
  assert.equal(getTokenAgeDetails(String(Math.floor((now - 90_000) / 1000)), now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(new Date(now - 90_000).toISOString(), now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(String(now - 90_000), now).status, "NEW_LAUNCH");
});

test("pair-age freshness rejects timestamps beyond clock-skew tolerance and malformed types", () => {
  const { getTokenAgeDetails } = require("../scanner");
  const now = 1_800_000_000_000;
  assert.equal(getTokenAgeDetails(now + 60_001, now).status, "FUTURE");
  assert.equal(getTokenAgeDetails(true, now).status, "INVALID");
  assert.equal(getTokenAgeDetails({}, now).status, "INVALID");
  assert.equal(getTokenAgeDetails("   ", now).status, "INVALID");
  assert.equal(getTokenAgeDetails(now - 30 * 24 * 60 * 60 * 1000, now).status, "ESTABLISHED");
});

test("HTTP discovery recovers from a transient server error without returning stale failure data", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    global.setTimeout = (callback, ms, ...args) => oldSetTimeout(callback, 0, ...args);
    global.fetch = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503, headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => ({ source: "fresh-response" }) };
    };
    const result = await fetchJSON("https://example.invalid/recovery-test");
    assert.deepEqual(result, { source: "fresh-response" });
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("scanner fails closed when pair-age freshness state is missing or unrecognized", () => {
  const { buildToken, getRejectionReasons } = require("../scanner");
  const valid = buildToken(makePremiumPair(9901), ["TEST_FEED"]);
  for (const status of [undefined, null, "STALE", "UNKNOWN"]) {
    const candidate = { ...valid, pairAgeStatus: status };
    assert.ok(getRejectionReasons(candidate).includes("UNKNOWN_PAIR_AGE"), String(status));
  }
  assert.ok(!getRejectionReasons(valid).includes("UNKNOWN_PAIR_AGE"));
});

test("HTTP discovery aborts timed-out requests and reports the timeout", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldTimeout = SETTINGS.requestTimeoutMs;
  let observedSignal;
  try {
    SETTINGS.retryAttempts = 1;
    SETTINGS.requestTimeoutMs = 5;
    global.fetch = (_url, options) => new Promise((_resolve, reject) => {
      observedSignal = options.signal;
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    await assert.rejects(fetchJSON("https://example.invalid/timeout-test"), /aborted/);
    assert.equal(observedSignal.aborted, true);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.requestTimeoutMs = oldTimeout;
  }
});

test("HTTP discovery retries malformed JSON and returns only a valid parsed response", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    global.setTimeout = (callback, ms, ...args) => oldSetTimeout(callback, 0, ...args);
    global.fetch = async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, json: async () => { throw new SyntaxError("invalid JSON"); } };
      return { ok: true, status: 200, json: async () => ({ valid: true }) };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/json-retry-test"), { valid: true });
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("HTTP discovery does not retry permanent client errors", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 3;
    global.fetch = async () => {
      calls++;
      return { ok: false, status: 400, headers: { get: () => null } };
    };
    await assert.rejects(fetchJSON("https://example.invalid/permanent-error"), /HTTP 400/);
    assert.equal(calls, 1);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("HTTP discovery explicitly bypasses browser and intermediary caches", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let requestOptions;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async (_url, options) => {
      requestOptions = options;
      return { ok: true, status: 200, json: async () => ({ fresh: true }) };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/cache-bypass-test"), { fresh: true });
    assert.equal(requestOptions.cache, "no-store");
    assert.equal(requestOptions.headers["cache-control"], "no-cache");
    assert.equal(requestOptions.headers.pragma, "no-cache");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("HTTP discovery keeps cache bypass enabled after a transient provider failure", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  const requests = [];
  try {
    SETTINGS.retryAttempts = 2;
    SETTINGS.retryDelayMs = 0;
    global.fetch = async (_url, options) => {
      requests.push(options);
      if (requests.length === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: () => null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    };

    assert.deepEqual(
      await fetchJSON("https://example.invalid/retry-cache-bypass-test"),
      { recovered: true }
    );
    assert.equal(requests.length, 2);
    for (const options of requests) {
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers["cache-control"], "no-cache");
      assert.equal(options.headers.pragma, "no-cache");
    }
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});

test("HTTP discovery parses HTTP-date Retry-After values and ignores expired dates", async () => {
  const { fetchJSON, SETTINGS } = require("../scanner");
  const oldFetch = global.fetch;
  const oldSetTimeout = global.setTimeout;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  const delays = [];
  const retryDates = [
    new Date(Date.now() + 5_000).toUTCString(),
    new Date(Date.now() - 5_000).toUTCString()
  ];
  let calls = 0;

  try {
    SETTINGS.retryAttempts = 3;
    SETTINGS.retryDelayMs = 0;
    global.setTimeout = (callback, delay, ...args) => {
      delays.push(delay);
      return oldSetTimeout(callback, delay === SETTINGS.requestTimeoutMs ? delay : 0, ...args);
    };
    global.fetch = async () => {
      calls++;
      if (calls <= 2) {
        const retryAfter = retryDates[calls - 1];
        return {
          ok: false,
          status: 503,
          headers: { get: name => name === "retry-after" ? retryAfter : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    };

    assert.deepEqual(
      await fetchJSON("https://example.invalid/http-date-retry-after"),
      { recovered: true }
    );
    assert.equal(calls, 3);
    assert.ok(delays.some(delay => delay > 0 && delay <= 30_000));
    assert.ok(delays.includes(0));
  } finally {
    global.fetch = oldFetch;
    global.setTimeout = oldSetTimeout;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});

test("discovery extractors fail closed on malformed payloads and skip malformed pair entries", () => {
  const { extractSolanaMetaTokens, extractSolanaSearchTokens, extractJupiterDiscoveryTokens } = require("../scanner");

  assert.deepEqual(extractSolanaMetaTokens(null, "bad"), []);
  assert.deepEqual(extractSolanaMetaTokens({ pairs: "not-an-array" }, "bad"), []);
  assert.deepEqual(extractSolanaSearchTokens(undefined, "bad"), []);
  assert.deepEqual(extractSolanaSearchTokens({ pairs: null }, "bad"), []);

  const meta = extractSolanaMetaTokens({
    pairs: [
      null,
      {},
      { chainId: "solana", baseToken: { address: "   " } },
      { chainId: "solana", baseToken: { address: "  mint-meta  " } },
      { chainId: "solana", baseToken: { address: "mint-meta" } }
    ]
  }, "");
  assert.deepEqual(meta.map(token => token.address), ["mint-meta"]);
  assert.equal(meta[0].source, "TRENDING_META:UNKNOWN");

  const search = extractSolanaSearchTokens({
    pairs: [
      null,
      { chainId: "solana", baseToken: { address: 123 } },
      { chainId: "solana", baseToken: { address: " mint-search " } }
    ]
  }, "");
  assert.deepEqual(search.map(token => token.address), ["mint-search"]);
  assert.equal(search[0].source, "PAIR_SEARCH:UNKNOWN");

  assert.deepEqual(extractJupiterDiscoveryTokens(null, "JUPITER"), []);
  const jupiter = extractJupiterDiscoveryTokens([
    null,
    {},
    { id: "  " },
    { id: " mint-jup ", organicScore: -1, isVerified: "yes", holderCount: -1 },
    { id: "mint-jup", organicScore: 101, isVerified: true, holderCount: 10 }
  ], "JUPITER");
  assert.equal(jupiter.length, 1);
  assert.equal(jupiter[0].address, "mint-jup");
  assert.equal(jupiter[0].organicScore, null);
  assert.equal(jupiter[0].isVerified, null);
  assert.equal(jupiter[0].holderCount, null);
});

test("bounded discovery mapper handles empty input, preserves order and propagates mapper failures", async () => {
  const { mapWithConcurrency } = require("../scanner");
  assert.deepEqual(await mapWithConcurrency([], 3, async value => value), []);

  const result = await mapWithConcurrency([3, 1, 2], 2, async value => value * 10);
  assert.deepEqual(result, [30, 10, 20]);

  await assert.rejects(
    mapWithConcurrency([1, 2], 1, async value => {
      if (value === 2) throw new Error("mapper failed");
      return value;
    }),
    /mapper failed/
  );
});
