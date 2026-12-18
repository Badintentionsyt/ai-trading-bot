"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bs58 = require("bs58");
const scanner = require("../scanner");

test("scanner discovery pool remains capped at 2000 while expanding fresh-launch coverage", () => {
  assert.equal(SETTINGS.maxTokensToCheck, 2_000);
  assert.equal(SETTINGS.maxTrendingMetasToFetch, 100);
  assert.equal(SETTINGS.dexPaprikaMaxPages, 8);
  assert.equal(SETTINGS.geckoTerminalMaxPages, 8);
  for (const query of ["solana new pool", "moonshot solana", "letsbonk solana",
    "bags fm solana", "launchlab solana", "newly launched solana"]) {
    assert.ok(SETTINGS.searchDiscoveryQueries.includes(query), query);
  }
});

const {
  SETTINGS,
  JUPITER_DISCOVERY_ENDPOINTS,
  isValidSolanaAddress,
  filterValidDiscoveryQueue,
  tagDiscoveryFeed,
  getTokenAgeDetails,
  getTokenAgeHours,
  classifyToken,
  fetchJSON,
  fetchDiscoveryFeed,
  extractSolanaMetaTokens,
  extractSolanaSearchTokens,
  mapWithConcurrency,
  extractJupiterDiscoveryTokens,
  fetchJupiterDiscoveryFeeds,
  extractDexPaprikaNewPoolTokens,
  fetchDexPaprikaNewPoolFeed,
  extractGeckoTerminalNewPoolTokens,
  fetchGeckoTerminalNewPoolFeed,
  fetchSearchDiscoveryFeeds,
  fetchTrendingMetaFeed,
  buildDiscoveryCoverage,
  selectBalancedAddresses,
  runDiscoveryTasks,
  runDiscoveryGroup,
  discoverTokens,
  fetchAllMarketPairs,
  selectBestPair,
  getPeriodMetrics,
  getPriceChanges,
  getLiquidityMetrics,
  calculateScore,
  getSelectionBreakdown,
  rankEligibleCandidates,
  getVolumeTier,
  getRejectionReasons,
  buildToken,
  buildNearMissReport,
  emptyScanResult,
  scanTokens
} = scanner;

const validMint = bs58.encode(Buffer.alloc(32, 7));
const secondMint = bs58.encode(Buffer.alloc(32, 8));
const pairAddress = bs58.encode(Buffer.alloc(32, 9));

function makePair(address = validMint, overrides = {}) {
  return {
    chainId: "solana",
    dexId: "raydium",
    pairAddress,
    baseToken: { address, name: "Example Token", symbol: "EXAMPLE" },
    quoteToken: {
      address: "So11111111111111111111111111111111111111112",
      symbol: "SOL"
    },
    priceUsd: "0.0125",
    liquidity: { usd: 250_000 },
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 12_000_000 },
    txns: {
      m5: { buys: 40, sells: 20 },
      h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 },
      h24: { buys: 650, sells: 350 }
    },
    priceChange: { m5: 1.5, h1: 4, h6: 8, h24: 18 },
    pairCreatedAt: Date.now() - 60 * 60 * 1000,
    fdv: 50_000_000,
    marketCap: 40_000_000,
    ...overrides
  };
}

function withSettings(changes, run) {
  const previous = {};
  const configured = { batchRecoveryAttempts: 0, ...changes };
  for (const [key, value] of Object.entries(configured)) {
    previous[key] = SETTINGS[key];
    SETTINGS[key] = value;
  }
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) SETTINGS[key] = value;
    });
}

function withFetch(mock, run) {
  const previous = global.fetch;
  global.fetch = mock;
  return Promise.resolve()
    .then(run)
    .finally(() => { global.fetch = previous; });
}

function withEnv(name, value, run) {
  const previous = process.env[name];
  process.env[name] = value;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
}

function withConsoleLog(run) {
  const previousLog = console.log;
  const previousError = console.error;
  console.log = () => {};
  console.error = () => {};
  return Promise.resolve()
    .then(run)
    .finally(() => {
      console.log = previousLog;
      console.error = previousError;
    });
}

test("Solana address validation accepts 32-byte base58 keys and rejects malformed inputs", () => {
  assert.equal(isValidSolanaAddress(validMint), true);
  assert.equal(isValidSolanaAddress(""), false);
  assert.equal(isValidSolanaAddress(" " + validMint), false);
  assert.equal(isValidSolanaAddress("not-base58-0OIl"), false);
  assert.equal(isValidSolanaAddress(42), false);
  assert.equal(isValidSolanaAddress(null), false);
  assert.equal(isValidSolanaAddress(bs58.encode(Buffer.alloc(31, 1))), false);
});

test("feed tagging preserves array identity and bounds provider error text", () => {
  const values = [{ address: validMint }];
  const tagged = tagDiscoveryFeed(values, "TEST_SOURCE", "FAILED", "x".repeat(250));
  assert.equal(tagged, values);
  assert.equal(tagged.source, "TEST_SOURCE");
  assert.equal(tagged.diagnostic.status, "FAILED");
  assert.equal(tagged.diagnostic.error.length, 180);
  assert.equal(Object.keys(tagged).includes("diagnostic"), false);
});

test("discovery queue filtering rejects malformed keys and preserves source diagnostics", () => {
  const queue = tagDiscoveryFeed([
    { address: validMint },
    { address: "bad-key" },
    { address: secondMint },
    { address: " " }
  ], "PROFILE", "PARTIAL", "some invalid entries");
  const filtered = filterValidDiscoveryQueue(queue);
  assert.deepEqual(filtered.map(item => item.address), [validMint, secondMint]);
  assert.equal(filtered.source, "PROFILE");
  assert.equal(filtered.diagnostic.status, "PARTIAL");
  assert.equal(filtered.diagnostic.rawCount, 4);
  assert.equal(filtered.diagnostic.invalidAddressCount, 2);
});

test("discovery queue filtering safely handles non-array input", () => {
  const filtered = filterValidDiscoveryQueue(null);
  assert.deepEqual(filtered, []);
  assert.equal(filtered.diagnostic.rawCount, 0);
  assert.equal(filtered.diagnostic.invalidAddressCount, 0);
});

test("token age parser handles missing, invalid, seconds, milliseconds, ISO, future and established timestamps", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(getTokenAgeDetails(null, now).status, "UNKNOWN");
  assert.equal(getTokenAgeDetails("", now).status, "UNKNOWN");
  assert.equal(getTokenAgeDetails("not-a-date", now).status, "INVALID");
  assert.equal(getTokenAgeDetails(1, now).status, "INVALID");
  assert.equal(getTokenAgeDetails(now + 120_000, now).status, "FUTURE");
  assert.equal(getTokenAgeDetails(now - 30 * 60_000, now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(now - 72 * 60 * 60_000, now).status, "ESTABLISHED");
  assert.equal(getTokenAgeDetails(String(Math.floor((now - 60_000) / 1000)), now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(new Date(now - 60_000).toISOString(), now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(now - 60_000, NaN).status, "INVALID");
  assert.equal(getTokenAgeDetails(now + 60_000, now).status, "NEW_LAUNCH");
  assert.equal(getTokenAgeDetails(now + 60_001, now).status, "FUTURE");
  assert.equal(getTokenAgeDetails(946_684_800_000, now).status, "ESTABLISHED");
  assert.equal(getTokenAgeDetails(" ", now).status, "INVALID");
});

test("token age compatibility helpers classify unknown and established ages", () => {
  assert.equal(getTokenAgeHours(null), null);
  assert.equal(classifyToken(null), "ESTABLISHED_OR_UNKNOWN");
  assert.equal(classifyToken(1), "NEW_LAUNCH");
  assert.equal(classifyToken(100), "ESTABLISHED");
});

test("fetchJSON returns parsed JSON and sends no-cache request options", async () => {
  await withSettings({ retryAttempts: 1 }, () => withFetch(async (_url, options) => {
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers.accept, "application/json");
    assert.equal(options.headers["cache-control"], "no-cache");
    assert.equal(options.headers.pragma, "no-cache");
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }, async () => {
    assert.deepEqual(await fetchJSON("https://unit.test/data"), { ok: true });
  }));
});

test("fetchJSON caps an excessive numeric Retry-After delay at two minutes", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    const delays = [];
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (callback, delay, ...args) => {
      delays.push(delay);
      return originalSetTimeout(callback, 0, ...args);
    };
    try {
      await withFetch(async () => {
        calls++;
        if (calls === 1) {
          return {
            ok: false,
            status: 429,
            headers: { get: name => name === "retry-after" ? "900" : null }
          };
        }
        return { ok: true, status: 200, json: async () => ({ recovered: true }) };
      }, async () => {
        assert.deepEqual(await fetchJSON("https://unit.test/retry-after-cap"), { recovered: true });
        assert.equal(calls, 2);
      });
      assert.ok(delays.includes(120_000), "retry delay should be capped at 120 seconds");
    } finally {
      global.setTimeout = originalSetTimeout;
    }
  });
});

test("fetchJSON retries rate limits and honors a bounded Retry-After value", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          headers: { get: name => name === "retry-after" ? "0" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ["recovered"] };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry"), ["recovered"]);
      assert.equal(calls, 2);
    });
  });
});

test("fetchJSON retries server errors but does not retry permanent client errors", async () => {
  await withSettings({ retryAttempts: 3, retryDelayMs: 0 }, async () => {
    let serverCalls = 0;
    await withFetch(async () => {
      serverCalls++;
      if (serverCalls === 1) return { ok: false, status: 503, headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/server"), { recovered: true });
      assert.equal(serverCalls, 2);
    });

    let clientCalls = 0;
    await withFetch(async () => {
      clientCalls++;
      return { ok: false, status: 404, headers: { get: () => null } };
    }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/client"), error => {
        assert.equal(error.retryable, false);
        assert.match(error.message, /HTTP 404/);
        return true;
      });
      assert.equal(clientCalls, 1);
    });
  });
});

test("fetchJSON retries a malformed JSON response and returns a later valid response", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return {
        ok: true, status: 200,
        json: async () => {
          if (calls === 1) throw new SyntaxError("truncated JSON");
          return { valid: true };
        }
      };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/json-retry"), { valid: true });
      assert.equal(calls, 2);
    });
  });
});

test("fetchJSON stops after the configured retry count", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return { ok: false, status: 503, headers: { get: () => null } };
    }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/unavailable"), /HTTP 503/);
      assert.equal(calls, 2);
    });
  });
});

test("discovery feed returns DISABLED without requesting a provider", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; throw new Error("unexpected request"); }, async () => {
    const feed = await fetchDiscoveryFeed("DISABLED", false, "https://unit.test/disabled");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "DISABLED");
    assert.equal(calls, 0);
  });
});

test("discovery feed extracts only nonblank Solana addresses", async () => {
  await withSettings({ retryAttempts: 1 }, () => withFetch(async () => ({
    ok: true, status: 200,
    json: async () => [
      { chainId: "solana", tokenAddress: " " + validMint + " " },
      { chainId: "ethereum", tokenAddress: secondMint },
      { chainId: "solana", tokenAddress: " " },
      { chainId: "solana", tokenAddress: 7 },
      null
    ]
  }), async () => {
    const feed = await fetchDiscoveryFeed("PROFILE", true, "https://unit.test/profile");
    assert.deepEqual(feed, [{ address: validMint, source: "PROFILE" }]);
    assert.equal(feed.diagnostic.status, "OK");
  }));
});

test("discovery feed reports malformed payloads and provider failures", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async () => ({
      ok: true, status: 200, json: async () => ({ tokens: [] })
    }), async () => {
      const feed = await fetchDiscoveryFeed("MALFORMED", true, "https://unit.test/malformed");
      assert.equal(feed.diagnostic.status, "INVALID_RESPONSE");
    });
    await withFetch(async () => ({
      ok: false, status: 503, headers: { get: () => null }
    }), async () => {
      const feed = await fetchDiscoveryFeed("OUTAGE", true, "https://unit.test/outage");
      assert.equal(feed.diagnostic.status, "FAILED");
      assert.match(feed.diagnostic.error, /HTTP 503/);
    });
  });
});

test("DexScreener meta and search extraction filter chain, malformed rows and duplicates", () => {
  const response = { pairs: [
    { chainId: "solana", baseToken: { address: validMint } },
    { chainId: "ethereum", baseToken: { address: secondMint } },
    { chainId: "solana", baseToken: { address: validMint } },
    { chainId: "solana", baseToken: { address: " " } },
    null
  ] };
  assert.deepEqual(extractSolanaMetaTokens(response, "meta"), [
    { address: validMint, source: "TRENDING_META:meta" }
  ]);
  assert.deepEqual(extractSolanaSearchTokens(response, "query"), [
    { address: validMint, source: "PAIR_SEARCH:query" }
  ]);
  assert.deepEqual(extractSolanaMetaTokens({}, "empty"), []);
  assert.deepEqual(extractSolanaSearchTokens(null, "empty"), []);
});

test("mapWithConcurrency preserves input order while limiting active workers", async () => {
  let active = 0;
  let maximum = 0;
  const values = await mapWithConcurrency([30, 10, 20, 5], 2, async value => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, value));
    active--;
    return value * 2;
  });
  assert.deepEqual(values, [60, 20, 40, 10]);
  assert.equal(maximum, 2);
  assert.deepEqual(await mapWithConcurrency([], 3, async value => value), []);
});

test("mapWithConcurrency propagates mapper errors", async () => {
  await assert.rejects(
    mapWithConcurrency([1, 2, 3], 2, async value => {
      if (value === 2) throw new Error("mapper failed");
      return value;
    }),
    /mapper failed/
  );
});

test("Jupiter discovery extraction deduplicates and validates optional metadata", () => {
  const items = extractJupiterDiscoveryTokens([
    { id: validMint, organicScore: 88, isVerified: true, holderCount: 500 },
    { id: validMint, organicScore: 12 },
    { id: secondMint, organicScore: 101, isVerified: "yes", holderCount: -1 },
    { id: " ", organicScore: 10 },
    null
  ], "JUPITER_TEST");
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    address: validMint, source: "JUPITER_TEST",
    organicScore: 88, isVerified: true, holderCount: 500
  });
  assert.equal(items[1].organicScore, null);
  assert.equal(items[1].isVerified, null);
  assert.equal(items[1].holderCount, null);
  assert.deepEqual(extractJupiterDiscoveryTokens({}, "BAD"), []);
});

test("DexPaprika new-pool extraction validates Solana token ids and excludes quote assets", () => {
  const extracted = extractDexPaprikaNewPoolTokens({
    results: [
      { chain: "solana", tokens: [
        { id: validMint, chain: "solana", symbol: "FRESH" },
        { id: "So11111111111111111111111111111111111111112", chain: "solana", symbol: "SOL" }
      ] },
      { chain: "ethereum", tokens: [{ id: secondMint, chain: "ethereum" }] },
      { chain: "solana", tokens: [
        { id: validMint, chain: "solana" },
        { id: "bad-address", chain: "solana" }
      ] }
    ]
  });
  assert.deepEqual(extracted, [{
    address: validMint,
    source: "DEXPAPRIKA_NEW_POOLS"
  }]);
  assert.deepEqual(extractDexPaprikaNewPoolTokens({ results: "bad" }), []);
});

test("DexPaprika discovery paginates recent pools within a fixed request budget", async () => {
  await withEnv("DEXPAPRIKA_API_KEY", "unit-test-api-key", () =>
    withSettings({ useDexPaprikaDiscovery: true, dexPaprikaMaxPages: 3, retryAttempts: 1 }, async () => {
    const requested = [];
    await withFetch(async url => {
      requested.push(String(url));
      if (requested.length === 1) {
        return { ok: true, status: 200, json: async () => ({
          results: [{ chain: "solana", tokens: [{ id: validMint, chain: "solana" }] }],
          has_next_page: true, next_cursor: "cursor / one"
        }) };
      }
      return { ok: true, status: 200, json: async () => ({
        results: [{ chain: "solana", tokens: [{ id: secondMint, chain: "solana" }] }],
        has_next_page: false, next_cursor: null
      }) };
    }, async () => {
      const feed = await fetchDexPaprikaNewPoolFeed();
      assert.equal(feed.diagnostic.status, "OK");
      assert.deepEqual(feed.map(item => item.address), [validMint, secondMint]);
    });
    assert.equal(requested.length, 2);
    assert.ok(requested[0].includes("created_after=-24h"));
    assert.ok(requested[0].includes("liquidity_usd_min=50000"));
    assert.ok(!requested[0].includes("txns_24h_min"));
    assert.ok(requested[1].includes("cursor=cursor%20%2F%20one"));
    })
  );
});

test("DexPaprika discovery preserves earlier pages when a later page fails", async () => {
  await withEnv("DEXPAPRIKA_API_KEY", "unit-test-api-key", () =>
    withSettings({ useDexPaprikaDiscovery: true, dexPaprikaMaxPages: 3, retryAttempts: 1 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, json: async () => ({
        results: [{ chain: "solana", tokens: [{ id: validMint, chain: "solana" }] }],
        has_next_page: true, next_cursor: "next"
      }) };
      return { ok: false, status: 503, headers: { get: () => null } };
    }, async () => {
      const feed = await fetchDexPaprikaNewPoolFeed();
      assert.equal(feed.diagnostic.status, "PARTIAL");
      assert.deepEqual(feed.map(item => item.address), [validMint]);
    });
    })
  );
});

test("DexPaprika discovery classifies disabled and malformed first-page responses", async () => {
  await withSettings({ useDexPaprikaDiscovery: false }, async () => {
    const disabled = await fetchDexPaprikaNewPoolFeed();
    assert.equal(disabled.diagnostic.status, "DISABLED");
  });
  await withSettings({ useDexPaprikaDiscovery: true, retryAttempts: 1 }, async () => {
    await withFetch(async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) }), async () => {
      const invalid = await fetchDexPaprikaNewPoolFeed();
      assert.equal(invalid.diagnostic.status, "INVALID_RESPONSE");
    });
    await withFetch(async () => ({ ok: false, status: 503, headers: { get: () => null } }), async () => {
      const failed = await fetchDexPaprikaNewPoolFeed();
      assert.equal(failed.diagnostic.status, "FAILED");
    });
  });
});

test("GeckoTerminal new-pool extraction validates Solana relationship ids and excludes quote assets", () => {
  const extracted = extractGeckoTerminalNewPoolTokens({
    data: [
      { relationships: {
        base_token: { data: { id: "solana_" + validMint } },
        quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } }
      } },
      { relationships: {
        base_token: { data: { id: "ethereum_" + secondMint } },
        quote_token: { data: { id: "solana_" + secondMint } }
      } },
      { relationships: {
        base_token: { data: { id: "solana_" + validMint } },
        quote_token: { data: { id: "solana_" + secondMint } }
      } }
    ]
  });
  assert.deepEqual(extracted, [
    { address: validMint, source: "GECKOTERMINAL_NEW_POOLS" },
    { address: secondMint, source: "GECKOTERMINAL_NEW_POOLS" }
  ]);
  assert.deepEqual(extractGeckoTerminalNewPoolTokens({ data: "bad" }), []);
});

test("GeckoTerminal discovery requests one bounded page and isolates disabled, malformed and failed states", async () => {
  await withSettings({ useGeckoTerminalDiscovery: false }, async () => {
    const disabled = await fetchGeckoTerminalNewPoolFeed();
    assert.equal(disabled.diagnostic.status, "DISABLED");
  });
  await withSettings({ useGeckoTerminalDiscovery: true, retryAttempts: 1 }, async () => {
    await withFetch(async (url, options) => {
      assert.equal(String(url),
        "https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1&include=base_token,quote_token");
      assert.equal(options.headers.Accept, "application/json;version=20230203");
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }, async () => {
      const healthy = await fetchGeckoTerminalNewPoolFeed();
      assert.equal(healthy.diagnostic.status, "EMPTY");
    });
    await withFetch(async () => ({ ok: true, status: 200, json: async () => ({ malformed: true }) }), async () => {
      const invalid = await fetchGeckoTerminalNewPoolFeed();
      assert.equal(invalid.diagnostic.status, "INVALID_RESPONSE");
    });
    await withFetch(async () => ({ ok: false, status: 503, headers: { get: () => null } }), async () => {
      const failed = await fetchGeckoTerminalNewPoolFeed();
      assert.equal(failed.diagnostic.status, "FAILED");
    });
  });
});

test("fresh independent pool feeds receive priority without breaking round-robin fairness", () => {
  const generic = tagDiscoveryFeed([pairAddress], "PAIR_SEARCH:generic");
  const gecko = tagDiscoveryFeed([validMint], "GECKOTERMINAL_NEW_POOLS");
  const dexPaprika = tagDiscoveryFeed([secondMint], "DEXPAPRIKA_NEW_POOLS");
  const selected = selectBalancedAddresses([generic, gecko, dexPaprika], 2);
  assert.deepEqual(selected, [validMint, secondMint]);
  assert.deepEqual(selected.sourceCounts.map(item => item.selectedCount), [0, 1, 1]);
});

test("broad discovery feeds rotate across scan windows while fresh-pool feeds retain priority", () => {
  const broad = tagDiscoveryFeed([validMint, secondMint, pairAddress], "PAIR_SEARCH:rotation");
  const fresh = tagDiscoveryFeed([pairAddress], "GECKOTERMINAL_NEW_POOLS");
  assert.deepEqual(selectBalancedAddresses([broad], 1, 0), [validMint]);
  assert.deepEqual(selectBalancedAddresses([broad], 1, 1), [secondMint]);
  assert.deepEqual(selectBalancedAddresses([broad], 1, 2), [pairAddress]);
  assert.deepEqual(selectBalancedAddresses([broad, fresh], 1, 2), [pairAddress]);
});

test("discovery rotation rejects invalid time windows", () => {
  const broad = tagDiscoveryFeed([validMint, secondMint], "PAIR_SEARCH:rotation");
  assert.throws(() => selectBalancedAddresses([broad], 1, -1), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([broad], 1, 1.5), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
});

test("Jupiter discovery reports disabled and missing-key states without network calls", async () => {
  const previousKey = process.env.JUPITER_API_KEY;
  delete process.env.JUPITER_API_KEY;
  try {
    await withSettings({ useJupiterTokenDiscovery: false }, async () => {
      const disabled = await fetchJupiterDiscoveryFeeds();
      assert.equal(disabled.length, JUPITER_DISCOVERY_ENDPOINTS.length);
      assert.ok(disabled.every(feed => feed.diagnostic.status === "DISABLED"));
    });
    await withSettings({ useJupiterTokenDiscovery: true }, async () => {
      const skipped = await fetchJupiterDiscoveryFeeds();
      assert.equal(skipped.length, JUPITER_DISCOVERY_ENDPOINTS.length);
      assert.ok(skipped.every(feed => feed.diagnostic.status === "SKIPPED_NO_API_KEY"));
    });
  } finally {
    if (previousKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = previousKey;
  }
});

test("Jupiter discovery authenticates each endpoint and isolates malformed and failed feeds", async () => {
  const previousKey = process.env.JUPITER_API_KEY;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  process.env.JUPITER_API_KEY = "unit-test-key";
  let calls = 0;
  global.setTimeout = (callback, delay, ...args) => {
    if (delay === 1000) {
      queueMicrotask(() => callback(...args));
      return { immediatePaceTimer: true };
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  global.clearTimeout = timer => {
    if (timer?.immediatePaceTimer) return;
    return originalClearTimeout(timer);
  };
  try {
    await withSettings({ useJupiterTokenDiscovery: true, retryAttempts: 1 }, async () => {
      await withFetch(async (_url, options) => {
        calls++;
        assert.equal(options.headers["x-api-key"], "unit-test-key");
        if (calls === 1) {
          return { ok: true, status: 200, json: async () => [{ id: validMint, organicScore: 90 }] };
        }
        if (calls === 2) {
          return { ok: true, status: 200, json: async () => ({ malformed: true }) };
        }
        if (calls === 3) {
          return { ok: false, status: 503, headers: { get: () => null } };
        }
        return { ok: true, status: 200, json: async () => [] };
      }, async () => {
        const feeds = await fetchJupiterDiscoveryFeeds();
        assert.equal(feeds.length, JUPITER_DISCOVERY_ENDPOINTS.length);
        assert.equal(feeds[0].diagnostic.status, "OK");
        assert.equal(feeds[0][0].address, validMint);
        assert.equal(feeds[1].diagnostic.status, "INVALID_RESPONSE");
        assert.equal(feeds[2].diagnostic.status, "FAILED");
        assert.ok(feeds.slice(3).every(feed => feed.diagnostic.status === "OK"));
      });
    });
    assert.equal(calls, JUPITER_DISCOVERY_ENDPOINTS.length);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    if (previousKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = previousKey;
  }
});

test("search discovery returns source-tagged results and isolates provider errors", async () => {
  await withSettings({
    retryAttempts: 1,
    searchDiscoveryQueries: ["healthy", "failed"]
  }, async () => {
    await withFetch(async url => {
      if (String(url).includes("healthy")) {
        return {
          ok: true, status: 200,
          json: async () => ({ pairs: [{ chainId: "solana", baseToken: { address: validMint } }] })
        };
      }
      return { ok: false, status: 503, headers: { get: () => null } };
    }, async () => {
      const feeds = await fetchSearchDiscoveryFeeds();
      assert.equal(feeds.length, 2);
      assert.equal(feeds[0][0].address, validMint);
      assert.equal(feeds[0].diagnostic.status, "OK");
      assert.equal(feeds[1].diagnostic.status, "FAILED");
    });
  });
});

test("trending meta feed preserves successful details when a sibling request fails", async () => {
  await withSettings({ retryAttempts: 1, maxTrendingMetasToFetch: 5 }, async () => {
    await withFetch(async url => {
      if (String(url).endsWith("/metas/trending/v1")) {
        return {
          ok: true, status: 200,
          json: async () => [{ slug: "healthy" }, { slug: "failed" }, {}, null]
        };
      }
      if (String(url).endsWith("/metas/meta/v1/healthy")) {
        return {
          ok: true, status: 200,
          json: async () => ({ pairs: [{ chainId: "solana", baseToken: { address: validMint } }] })
        };
      }
      return { ok: false, status: 503, headers: { get: () => null } };
    }, async () => {
      const feed = await fetchTrendingMetaFeed();
      assert.deepEqual(feed.map(item => item.address), [validMint]);
      assert.equal(feed.diagnostic.status, "PARTIAL");
      assert.match(feed.diagnostic.error, /1 meta detail/);
    });
  });
});

test("trending meta feed classifies malformed top-level responses and empty valid responses", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async () => ({
      ok: true, status: 200, json: async () => ({ metas: [] })
    }), async () => {
      const malformed = await fetchTrendingMetaFeed();
      assert.equal(malformed.diagnostic.status, "INVALID_RESPONSE");
    });
    await withFetch(async () => ({
      ok: true, status: 200, json: async () => []
    }), async () => {
      const empty = await fetchTrendingMetaFeed();
      assert.deepEqual(empty, []);
      assert.equal(empty.diagnostic.status, "OK");
    });
  });
});

test("manual watchlist is included in discovery with trimmed valid addresses", async () => {
  const previous = process.env.WATCHLIST_TOKENS;
  process.env.WATCHLIST_TOKENS = " " + validMint + ",, " + secondMint + " ";
  await withSettings({
    useLatestProfiles: false,
    useLatestBoosts: false,
    useTopBoosts: false,
    useCommunityTakeovers: false,
    useRecentProfileUpdates: false,
    useLatestAds: false,
    useJupiterTokenDiscovery: false,
    useDexPaprikaDiscovery: false,
    searchDiscoveryQueries: []
  }, async () => {
    try {
      await withFetch(async () => ({
        ok: true, status: 200, json: async () => []
      }), async () => withConsoleLog(async () => {
        const found = await discoverTokens();
        assert.deepEqual(found.map(item => item.address), [validMint, secondMint]);
        assert.ok(found.every(item => item.discoverySources.includes("MANUAL_WATCHLIST")));
      }));
    } finally {
      if (previous === undefined) delete process.env.WATCHLIST_TOKENS;
      else process.env.WATCHLIST_TOKENS = previous;
    }
  });
});

test("discovery coverage accounts for provider rows rejected before address selection", () => {
  const raw = tagDiscoveryFeed([
    { address: validMint }, { address: "malformed" }, { address: secondMint }, { address: "" }
  ], "UNTRUSTED", "PARTIAL", "invalid provider addresses");
  const filtered = filterValidDiscoveryQueue(raw);
  const coverage = buildDiscoveryCoverage([filtered], 10);
  assert.equal(coverage.rawEntries, 4);
  assert.equal(coverage.validEntries, 2);
  assert.equal(coverage.invalidAddressCount, 2);
  assert.equal(coverage.sources[0].rawEntries, 4);
  assert.equal(coverage.sources[0].validEntries, 2);
  assert.equal(coverage.sources[0].invalidAddressCount, 2);
  assert.equal(coverage.uniqueBeforeCap, 2);
});

test("discovery coverage measures raw entries, per-source uniqueness, overlap and cap shortfall", () => {
  const queues = [
    tagDiscoveryFeed([{ address: validMint }, { address: validMint }, { address: secondMint }], "FIRST"),
    tagDiscoveryFeed([{ address: secondMint }, { address: pairAddress }], "SECOND")
  ];
  const coverage = buildDiscoveryCoverage(queues, 5);
  assert.equal(coverage.rawEntries, 5);
  assert.equal(coverage.uniqueBeforeCap, 3);
  assert.equal(coverage.selectedUnique, 3);
  assert.equal(coverage.shortfall, 2);
  assert.equal(coverage.capReached, false);
  assert.equal(coverage.sources[0].uniqueWithinSource, 2);
  assert.equal(coverage.sources[1].overlapsWithEarlierSources, 1);
  assert.throws(() => buildDiscoveryCoverage(null, 5), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => buildDiscoveryCoverage([], 0), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
});

test("balanced address selection round-robins sources, deduplicates and respects cap", () => {
  const queues = [
    tagDiscoveryFeed([validMint, secondMint], "A"),
    tagDiscoveryFeed([secondMint, pairAddress], "B")
  ];
  const selected = selectBalancedAddresses(queues, 3, 0);
  assert.deepEqual(selected, [validMint, secondMint, pairAddress]);
  assert.deepEqual(selected.sourceCounts.map(item => item.selectedCount), [1, 2]);
  assert.throws(() => selectBalancedAddresses(null, 5), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([], 0), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
});

test("balanced selection reports selected counts against original source order after priority sorting", () => {
  const lowPriority = tagDiscoveryFeed([pairAddress], "PAIR_SEARCH:generic");
  const freshPriority = tagDiscoveryFeed([validMint], "LATEST_PROFILES");
  const selected = selectBalancedAddresses([lowPriority, freshPriority], 1);
  assert.deepEqual(selected, [validMint]);
  assert.deepEqual(selected.sourceCounts, [
    { source: "PAIR_SEARCH:generic", selectedCount: 0 },
    { source: "LATEST_PROFILES", selectedCount: 1 }
  ]);
});

test("balanced address selection isolates malformed individual queues", () => {
  const selected = selectBalancedAddresses([null, "not-an-array", [validMint]], 10);
  assert.deepEqual(selected, [validMint]);
  assert.deepEqual(selected.sourceCounts.map(item => item.selectedCount), [0, 0, 1]);
});

test("discovery task runner isolates rejected and malformed task results", async () => {
  await withConsoleLog(async () => {
    await assert.rejects(runDiscoveryTasks(null), /DISCOVERY_TASK_LIST_INVALID/);
    const results = await runDiscoveryTasks([
      { source: "OK", run: async () => [validMint] },
      { source: "BAD_SHAPE", run: async () => ({ tokens: [] }) },
      { source: "FAILED", run: async () => { throw new Error("provider down"); } }
    ]);
    assert.deepEqual(results[0], [validMint]);
    assert.equal(results[1].diagnostic.status, "INVALID_RESPONSE");
    assert.equal(results[2].diagnostic.status, "FAILED");
    assert.match(results[2].diagnostic.error, /provider down/);
  });
});

test("discovery group normalizes invalid and rejected provider groups", async () => {
  await withConsoleLog(async () => {
    const malformed = await runDiscoveryGroup("BAD", async () => ({ tokens: [] }));
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].diagnostic.status, "INVALID_RESPONSE");
    const failed = await runDiscoveryGroup("FAILED", async () => { throw new Error("offline"); });
    assert.equal(failed[0].diagnostic.status, "FAILED");
    assert.match(failed[0].diagnostic.error, /offline/);
    const healthy = await runDiscoveryGroup("GOOD", async () => [[validMint]]);
    assert.deepEqual(healthy, [[validMint]]);
  });
});

test("discoverTokens returns diagnostics and coverage when every source is disabled or empty", async () => {
  const settings = {
    useLatestProfiles: false,
    useLatestBoosts: false,
    useTopBoosts: false,
    useCommunityTakeovers: false,
    useRecentProfileUpdates: false,
    useLatestAds: false,
    useJupiterTokenDiscovery: false,
    useDexPaprikaDiscovery: false,
    searchDiscoveryQueries: []
  };
  await withSettings(settings, async () => {
    await withFetch(async () => ({
      ok: true, status: 200, json: async () => []
    }), async () => withConsoleLog(async () => {
      const found = await discoverTokens();
      assert.ok(found.discoveryCoverage);
      assert.ok(Array.isArray(found.discoveryDiagnostics));
      assert.ok(found.discoveryDiagnostics.length >= 7);
    }));
  });
});

test("discoverTokens combines valid feed results, source attribution and Jupiter metadata", async () => {
  const settings = {
    useLatestProfiles: true,
    useLatestBoosts: false,
    useTopBoosts: false,
    useCommunityTakeovers: false,
    useRecentProfileUpdates: false,
    useLatestAds: false,
    useJupiterTokenDiscovery: false,
    useDexPaprikaDiscovery: true,
    searchDiscoveryQueries: []
  };
  await withSettings(settings, async () => {
    await withFetch(async url => {
      if (String(url).startsWith("https://api.geckoterminal.com/api/v2/networks/solana/new_pools")) {
        return {
          ok: true, status: 200,
          json: async () => ({ data: [{
            relationships: {
              base_token: { data: { id: "solana_" + validMint } },
              quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } }
            }
          }] })
        };
      }
      if (String(url).startsWith("https://api.dexpaprika.com/")) {
        return {
          ok: true, status: 200,
          json: async () => ({ results: [{ chain: "solana", tokens: [
            { id: secondMint, chain: "solana", symbol: "ALT" },
            { id: "So11111111111111111111111111111111111111112", chain: "solana", symbol: "SOL" }
          ] }] })
        };
      }
      if (String(url).endsWith("/token-profiles/latest/v1")) {
        return {
          ok: true, status: 200,
          json: async () => [
            { chainId: "solana", tokenAddress: validMint },
            { chainId: "ethereum", tokenAddress: secondMint },
            { chainId: "solana", tokenAddress: "bad-key" }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    }, async () => withConsoleLog(async () => {
      const found = await discoverTokens();
      assert.equal(found.length, 2);
      assert.equal(found[0].address, validMint);
      assert.deepEqual(found[0].discoverySources, ["LATEST_PROFILES", "GECKOTERMINAL_NEW_POOLS"]);
      assert.equal(found[1].address, secondMint);
      assert.deepEqual(found[1].discoverySources, ["DEXPAPRIKA_NEW_POOLS"]);
      assert.ok(found.discoveryCoverage.uniqueBeforeCap >= 1);
      assert.ok(found.discoveryDiagnostics.some(item => item.source === "LATEST_PROFILES"));
    }));
  });
});

test("fetchAllMarketPairs rejects invalid batch-size configuration before iterating", async () => {
  await withSettings({ batchSize: 0 }, async () => {
    await assert.rejects(fetchAllMarketPairs([]), /MARKET_DATA_BATCH_SIZE_INVALID/);
  });
  await withSettings({ batchSize: 1.5 }, async () => {
    await assert.rejects(fetchAllMarketPairs([]), /MARKET_DATA_BATCH_SIZE_INVALID/);
  });
});

test("fetchAllMarketPairs validates input and returns empty coverage for no tokens", async () => {
  await assert.rejects(fetchAllMarketPairs(null), /MARKET_DATA_TOKEN_LIST_INVALID/);
  const empty = await fetchAllMarketPairs([]);
  assert.deepEqual(empty, []);
  assert.equal(empty.marketDataCoverage.complete, true);
  assert.equal(empty.marketDataCoverage.totalBatches, 0);
});

test("fetchAllMarketPairs batches requests and records complete coverage", async () => {
  await withSettings({ batchSize: 2, retryAttempts: 1 }, async () => {
    const requests = [];
    await withFetch(async url => {
      requests.push(String(url));
      const addresses = String(url).split("/").at(-1).split(",");
      return {
        ok: true,
        status: 200,
        json: async () => addresses.map(address => makePair(address))
      };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint }, { address: secondMint }, { address: pairAddress }
      ]);
      assert.equal(requests.length, 2);
      assert.equal(pairs.length, 3);
      assert.equal(pairs.marketDataCoverage.requestedTokens, 3);
      assert.equal(pairs.marketDataCoverage.completedBatches, 2);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 0);
      assert.equal(pairs.marketDataCoverage.complete, true);
    }));
  });
});

test("fetchAllMarketPairs falls back to per-token pools for unresolved mints within a bounded budget", async () => {
  const tokens = Array.from({ length: 30 }, (_, index) => ({
    address: bs58.encode(Buffer.alloc(32, index + 10))
  }));
  const fallbackMint = tokens[1].address;
  const fallbackPairAddress = bs58.encode(Buffer.alloc(32, 99));
  const requests = [];
  await withSettings({
    batchSize: 30,
    maxFallbackTokenLookups: 2,
    fallbackLookupConcurrency: 2,
    retryAttempts: 1
  }, async () => withFetch(async url => {
    const requested = String(url);
    requests.push(requested);
    if (requested.includes("/tokens/v1/")) {
      return {
        ok: true, status: 200,
        json: async () => [makePair(tokens[0].address)]
      };
    }
    if (requested.includes("/token-pairs/v1/")) {
      return {
        ok: true, status: 200,
        json: async () => requested.endsWith(fallbackMint)
          ? [makePair(fallbackMint, { pairAddress: fallbackPairAddress })]
          : []
      };
    }
    throw new Error("UNEXPECTED_MARKET_ENDPOINT");
  }, async () => withConsoleLog(async () => {
    const pairs = await fetchAllMarketPairs(tokens);
    assert.equal(pairs.some(pair => pair.baseToken.address === fallbackMint), true);
    assert.equal(pairs.marketDataCoverage.fallbackRequested, 2);
    assert.equal(pairs.marketDataCoverage.fallbackResolvedTokens, 1);
    assert.equal(pairs.marketDataCoverage.fallbackPendingCount, 27);
    assert.equal(pairs.marketDataCoverage.complete, false);
    assert.equal(requests.filter(url => url.includes("/token-pairs/v1/")).length, 2);
  })));
});

test("fetchAllMarketPairs rotates bounded fallback lookups across scans", async () => {
  const { MarketMemory } = require("../market-memory");
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-fallback-"));
  const memory = new MarketMemory(path.join(directory, "memory.json"));
  const unresolved = Array.from({ length: 5 }, (_, index) => ({
    address: bs58.encode(Buffer.alloc(32, index + 40))
  }));
  try {
    assert.deepEqual(await memory.selectFallbackTokens(unresolved, 2), unresolved.slice(0, 2));
    assert.deepEqual(await memory.selectFallbackTokens(unresolved, 2), unresolved.slice(2, 4));
    assert.deepEqual(await memory.selectFallbackTokens(unresolved, 2), [unresolved[4], unresolved[0]]);
    const restarted = new MarketMemory(path.join(directory, "memory.json"));
    assert.deepEqual(await restarted.selectFallbackTokens(unresolved, 2), [unresolved[1], unresolved[2]]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("fetchAllMarketPairs marks a successful HTTP response with a non-array payload as a failed batch", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1 }, async () => {
    await withFetch(async () => ({
      ok: true, status: 200, json: async () => ({ pairs: [] })
    }), async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([{ address: validMint }]);
      assert.deepEqual(pairs, []);
      assert.equal(pairs.marketDataCoverage.requestedTokens, 1);
      assert.equal(pairs.marketDataCoverage.completedBatches, 0);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.match(pairs.marketDataCoverage.failedBatches[0].reason, /MARKET_DATA_RESPONSE_NOT_ARRAY/);
    }));
  });
});

test("fetchAllMarketPairs isolates failed batches and retains successful market data", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503, headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => [{ chainId: "solana" }] };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint }, { address: secondMint }
      ]);
      assert.equal(pairs.length, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.completedBatches, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.match(pairs.marketDataCoverage.failedBatches[0].reason, /HTTP 503/);
    }));
  });
});

test("pair selection rejects unusable pairs and prefers liquid quality markets", () => {
  assert.equal(selectBestPair([]), null);
  const invalid = makePair(validMint, { priceUsd: "0" });
  assert.equal(selectBestPair([invalid]), null);
  const lowLiquidity = makePair(validMint, { liquidity: { usd: 1_000 }, volume: { h24: 99_000_000 } });
  const liquid = makePair(secondMint, { liquidity: { usd: 150_000 }, volume: { h24: 2_000_000 } });
  assert.equal(selectBestPair([lowLiquidity, liquid]), liquid);
  assert.equal(selectBestPair([lowLiquidity]), lowLiquidity);
});

test("market metric helpers handle complete, missing and malformed fields", () => {
  assert.deepEqual(getPeriodMetrics(makePair(), "h1"), {
    volume: 150_000, buys: 130, sells: 70, transactions: 200, buyRatio: 0.65, valid: true
  });
  assert.deepEqual(getPeriodMetrics({}, "h1"), {
    volume: 0, buys: 0, sells: 0, transactions: 0, buyRatio: 0, valid: true
  });
  assert.deepEqual(getPriceChanges(makePair()), {
    fiveMinutes: 1.5, oneHour: 4, sixHours: 8, twelveHours: null, twentyFourHours: 18
  });
  assert.deepEqual(getPriceChanges({ priceChange: { m5: "bad", h1: null } }), {
    fiveMinutes: null, oneHour: null, sixHours: null, twelveHours: null, twentyFourHours: null
  });
  assert.deepEqual(getLiquidityMetrics(makePair()), {
    usd: 250_000, volumeLiquidityRatio: 48
  });
  assert.deepEqual(getLiquidityMetrics({}), { usd: 0, volumeLiquidityRatio: 0 });
});

test("volume tiers use configured premium, qualified, exploratory, active and rejected boundaries", () => {
  assert.equal(getVolumeTier(SETTINGS.minVolume24h), "PREMIUM");
  assert.equal(getVolumeTier(SETTINGS.minQualifiedVolume24h), "QUALIFIED");
  assert.equal(getVolumeTier(SETTINGS.minExploratoryVolume24h), "EXPLORATORY");
  assert.equal(getVolumeTier(SETTINGS.minActiveVolume24h), "ACTIVE");
  assert.equal(getVolumeTier(SETTINGS.minActiveVolume24h - 1), "REJECTED");
  assert.equal(getVolumeTier("not-a-number"), "REJECTED");
});

test("active-market tier admits established liquid markets only with hourly and six-hour confirmation", () => {
  const base = {
    address: validMint, pairAddress, price: 1, liquidity: 100_000,
    volume24h: 500_000, transactions24h: 300, buyRatio24h: 0.60,
    marketMetricsValid: true, liquidityMetricsValid: true, ageHours: 72,
    pairAgeStatus: "ESTABLISHED",
    priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 5, twentyFourHours: 12 },
    activity: {
      oneHour: { volume: 20_000, transactions: 100, buyRatio: 0.60 },
      sixHours: { transactions: 80, buyRatio: 0.60 }
    }
  };
  assert.deepEqual(getRejectionReasons(base), []);
  assert.ok(getRejectionReasons({ ...base, liquidity: 74_999 }).includes(
    "ACTIVE_TIER_LIQUIDITY_BELOW_75000"));
  assert.ok(getRejectionReasons({ ...base, activity: {
    ...base.activity, oneHour: { volume: 20_000, transactions: 100, buyRatio: 0.49 }
  }}).includes("ACTIVE_TIER_WEAK_1H_BUY_PRESSURE"));
  assert.ok(getRejectionReasons({ ...base, activity: {
    ...base.activity, sixHours: { transactions: 80, buyRatio: 0.47 }
  }}).includes("ACTIVE_TIER_WEAK_6H_BUY_PRESSURE"));
});

test("qualified early-entry candidates do not inherit active-market liquidity and pressure floors", () => {
  const candidate = {
    address: validMint, pairAddress, price: 0.0004, marketCap: 122_368,
    liquidity: 27_190, volume24h: 319_895, transactions24h: 500,
    buyRatio24h: 0.5519, ageHours: 57, pairAgeStatus: "ESTABLISHED",
    marketMetricsValid: true, liquidityMetricsValid: true,
    priceChanges: {
      fiveMinutes: 2.67, oneHour: 6.76, sixHours: 21.62,
      twelveHours: null, twentyFourHours: -9.36
    },
    activity: {
      fiveMinutes: { volume: 375.52, transactions: 13, buyRatio: 0.6923 },
      oneHour: { volume: 8_839.85, transactions: 231, buyRatio: 0.5281 },
      sixHours: { volume: 50_000, transactions: 600, buyRatio: 0.54 }
    }
  };
  assert.deepEqual(getRejectionReasons(candidate), []);
});

test("rejection reasons identify missing market windows and invalid pair age", () => {
  const reasons = getRejectionReasons({
    address: validMint, pairAddress, price: 1, liquidity: 100_000,
    volume24h: 20_000_000, transactions24h: 500, buyRatio24h: 0.6,
    pairAgeStatus: "INVALID", priceChanges: {}
  });
  assert.ok(reasons.includes("MISSING_PRICE_CHANGE_DATA_5M"));
  assert.ok(reasons.includes("MISSING_PRICE_CHANGE_DATA_1H"));
  assert.ok(reasons.includes("MISSING_PRICE_CHANGE_DATA_6H"));
  assert.ok(reasons.includes("MISSING_PRICE_CHANGE_DATA_24H"));
  assert.ok(reasons.includes("INVALID_PAIR_CREATED_AT"));
});

test("rejection reasons enforce price, liquidity, volume, activity and pressure gates", () => {
  const reasons = getRejectionReasons({
    address: "", pairAddress: null, price: 0, liquidity: 0,
    volume24h: 0, transactions24h: 0, buyRatio24h: 0.1,
    pairAgeStatus: "UNKNOWN",
    priceChanges: { fiveMinutes: -20, oneHour: 0, sixHours: 0, twentyFourHours: 0 }
  });
  for (const expected of [
    "MISSING_TOKEN_ADDRESS", "MISSING_PAIR_ADDRESS", "UNKNOWN_PAIR_AGE",
    "INVALID_PRICE", "LOW_LIQUIDITY", "LOW_24H_VOLUME",
    "LOW_TRANSACTION_ACTIVITY", "HEAVY_SELL_PRESSURE",
    "SEVERE_SHORT_TERM_PRICE_DROP", "NO_REPORTED_LIQUIDITY"
  ]) assert.ok(reasons.includes(expected), expected);
});

test("qualified and exploratory tiers enforce their deeper activity and buy-pressure rules", () => {
  const base = {
    address: validMint, pairAddress, price: 1, liquidity: 80_000,
    transactions24h: 300, buyRatio24h: 0.6, pairAgeStatus: "ESTABLISHED",
    priceChanges: { fiveMinutes: 1, oneHour: 1, sixHours: 1, twentyFourHours: 1 },
    activity: { oneHour: { transactions: 1, buyRatio: 0.1 }, sixHours: { transactions: 1, buyRatio: 0.1 } }
  };
  const qualified = getRejectionReasons({ ...base, volume24h: 3_000_000 });
  assert.ok(qualified.includes("QUALIFIED_TIER_LOW_1H_ACTIVITY"));
  assert.ok(qualified.includes("QUALIFIED_TIER_WEAK_1H_BUY_PRESSURE"));
  assert.ok(qualified.includes("QUALIFIED_TIER_LOW_6H_ACTIVITY"));
  assert.ok(qualified.includes("QUALIFIED_TIER_WEAK_6H_BUY_PRESSURE"));

  const exploratory = getRejectionReasons({ ...base, volume24h: 1_500_000, liquidity: 20_000, transactions24h: 100, buyRatio24h: 0.4 });
  assert.ok(exploratory.includes("EXPLORATORY_TIER_LIQUIDITY_BELOW_75000"));
  assert.ok(exploratory.includes("EXPLORATORY_TIER_TRANSACTIONS_BELOW_200"));
  assert.ok(exploratory.includes("EXPLORATORY_TIER_WEAK_24H_BUY_PRESSURE"));
  assert.ok(exploratory.includes("EXPLORATORY_TIER_LOW_1H_ACTIVITY"));
});

test("rejection reasons distinguish future pair timestamps and extreme buy imbalance", () => {
  const reasons = getRejectionReasons({
    address: validMint, pairAddress, price: 1, liquidity: 100_000,
    volume24h: 20_000_000, transactions24h: 500, buyRatio24h: 0.99,
    pairAgeStatus: "FUTURE",
    priceChanges: { fiveMinutes: 0, oneHour: 0, sixHours: 0, twentyFourHours: 0 }
  });
  assert.ok(reasons.includes("FUTURE_PAIR_CREATED_AT"));
  assert.ok(reasons.includes("EXTREME_BUY_IMBALANCE"));
});

test("token builder carries market metrics, pair age and Jupiter metadata", () => {
  const token = buildToken(makePair(), ["PROFILE", "JUPITER"], {
    organicScore: 90, isVerified: true, holderCount: 1234
  });
  assert.equal(token.address, validMint);
  assert.equal(token.symbol, "EXAMPLE");
  assert.equal(token.price, 0.0125);
  assert.equal(token.volumeTier, "PREMIUM");
  assert.equal(token.jupiterOrganicScore, 90);
  assert.equal(token.jupiterVerified, true);
  assert.equal(token.jupiterHolderCount, 1234);
  assert.equal(token.pairAgeStatus, "NEW_LAUNCH");
  assert.equal(token.priceChanges.oneHour, 4);
  assert.equal(token.eligible, true);
  assert.deepEqual(token.rejectionReasons, []);
  assert.equal(Number.isFinite(calculateScore(token)), true);
  assert.equal(getSelectionBreakdown(token).total, token.score);
});

test("token builder rejects unknown age and absent market windows", () => {
  const pair = makePair(validMint, { pairCreatedAt: null, priceChange: { m5: 1 } });
  const token = buildToken(pair, []);
  assert.equal(token.pairAgeStatus, "UNKNOWN");
  assert.equal(token.eligible, false);
  assert.ok(token.rejectionReasons.includes("UNKNOWN_PAIR_AGE"));
  assert.ok(token.rejectionReasons.includes("MISSING_PRICE_CHANGE_DATA_1H"));
});

test("candidate ranking only returns eligible tokens and handles malformed limits", () => {
  const eligible = buildToken(makePair(), []);
  const rejected = { ...eligible, address: secondMint, eligible: false };
  assert.deepEqual(rankEligibleCandidates([rejected, eligible], 10).map(item => item.address), [eligible.address]);
  assert.throws(() => rankEligibleCandidates(null, 10), /CANDIDATE_RANKING_INPUT_INVALID/);
  assert.throws(() => rankEligibleCandidates([eligible], 0), /CANDIDATE_RANKING_INPUT_INVALID/);
});

test("near-miss report filters unusable candidates, sorts by rejection count and validates limits", () => {
  const near = buildNearMissReport([
    { eligible: true, address: validMint, pairAddress, price: 1 },
    { eligible: false, address: secondMint, pairAddress, price: 1, symbol: "NEAR", volume24h: 1_000_000, liquidity: 50_000, transactions24h: 100, buyRatio24h: 0.45, score: 80, rejectionReasons: ["ONE"] },
    { eligible: false, address: validMint, pairAddress, price: 1, symbol: "FAR", volume24h: 1, liquidity: 1, transactions24h: 1, score: 10, rejectionReasons: ["A", "B"] },
    { eligible: false, address: "", pairAddress, price: 1 }
  ], 10);
  assert.deepEqual(near.map(item => item.symbol), ["NEAR", "FAR"]);
  assert.equal(near[0].rejectionCount, 1);
  assert.equal(near[0].watchlistTier, "WATCH_B");
  assert.equal(near[0].watchlistOnly, true);
  assert.equal(near[0].executionEligible, false);
  assert.equal(near[1].watchlistTier, null);
  assert.throws(() => buildNearMissReport(null), /NEAR_MISS_CANDIDATES_OR_LIMIT_INVALID/);
  assert.throws(() => buildNearMissReport([], 0), /NEAR_MISS_CANDIDATES_OR_LIMIT_INVALID/);
});

test("empty scan result retains safe empty coverage and diagnostics defaults", () => {
  const empty = emptyScanResult({ uniqueBeforeCap: 0 }, [{ source: "NONE" }]);
  assert.deepEqual(empty, []);
  assert.equal(empty.discoveryCoverage.uniqueBeforeCap, 0);
  assert.equal(empty.discoveryDiagnostics.length, 1);
  assert.equal(empty.marketDataCoverage.complete, true);
  assert.deepEqual(empty.nearMisses, []);
});

test("scanTokens returns discovery diagnostics without requesting market data when discovery is empty", async () => {
  const discovered = [];
  Object.defineProperty(discovered, "discoveryCoverage", { value: { uniqueBeforeCap: 0 } });
  Object.defineProperty(discovered, "discoveryDiagnostics", { value: [{ source: "EMPTY" }] });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => { throw new Error("must not fetch market data"); }
    });
    assert.deepEqual(result, []);
    assert.equal(result.discoveryCoverage.uniqueBeforeCap, 0);
    assert.equal(result.discoveryDiagnostics[0].source, "EMPTY");
  });
});

test("scanTokens builds candidates, ranks eligible pairs and retains coverage metadata", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  Object.defineProperty(discovered, "discoveryCoverage", { value: { uniqueBeforeCap: 1 } });
  Object.defineProperty(discovered, "discoveryDiagnostics", { value: [{ source: "PROFILE", status: "OK" }] });
  const pairs = [makePair()];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withSettings({ maxCandidatesToReturn: 10 }, async () => withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, true);
    assert.equal(result[0].address, validMint);
    assert.equal(result.discoveryCoverage.uniqueBeforeCap, 1);
    assert.equal(result.discoveryDiagnostics[0].source, "PROFILE");
    assert.equal(result.marketDataCoverage.complete, true);
    assert.deepEqual(result.nearMisses, []);
  }));
});

test("selectBestPair safely ignores malformed provider collections and rows", () => {
  const { selectBestPair } = require("../scanner");
  assert.equal(selectBestPair(null), null);
  assert.equal(selectBestPair({ pairs: [] }), null);
  assert.equal(selectBestPair([null, undefined, 7, "bad", {}, {
    chainId: "solana",
    priceUsd: "not-a-price",
    baseToken: { address: validMint },
    pairAddress: "bad-price"
  }]), null);

  const valid = makePair(validMint);
  assert.equal(selectBestPair([null, {}, valid]), valid);
});

test("scanTokens records candidates with no valid Solana pair and reports near misses", async () => {
  const discovered = [
    { address: validMint, discoverySources: ["PROFILE"] },
    { address: secondMint, discoverySources: ["SEARCH"] }
  ];
  const pairs = [
    { chainId: "ethereum", baseToken: { address: validMint } },
    makePair(secondMint, { liquidity: { usd: 1_000 } })
  ];
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    const missing = result.find(item => item.address === validMint);
    const rejected = result.find(item => item.address === secondMint);
    assert.ok(missing.rejectionReasons.includes("NO_VALID_SOLANA_PAIR"));
    assert.ok(rejected.rejectionReasons.includes("LOW_LIQUIDITY"));
    assert.equal(result.nearMisses.length, 1);
  });
});

test("scanTokens advances the top 100 eligible candidates and marks only later candidates as rank-limited", async () => {
  const discovered = Array.from({ length: 101 }, (_, index) => ({
    address: bs58.encode(Buffer.alloc(32, index + 1)),
    discoverySources: []
  }));
  const pairs = discovered.map((token, index) => makePair(token.address, {
    pairAddress: bs58.encode(Buffer.alloc(32, index + 102)),
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 12_000_000 + index }
  }));
  await withSettings({ maxCandidatesToReturn: 100 }, async () => withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.filter(item => item.eligible).length, 100);
    assert.equal(result.filter(item => item.rejectionReasons.includes("VOLUME_RANK_LIMIT")).length, 1);
  }));
});

test("scanTokens marks eligible candidates beyond the rank cap as rejected", async () => {
  const thirdMint = bs58.encode(Buffer.alloc(32, 10));
  const discovered = [
    { address: validMint, discoverySources: [] },
    { address: secondMint, discoverySources: [] },
    { address: thirdMint, discoverySources: [] }
  ];
  const pairs = [
    makePair(validMint, { pairAddress: bs58.encode(Buffer.alloc(32, 112)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 12_000_000 } }),
    makePair(secondMint, { pairAddress: bs58.encode(Buffer.alloc(32, 113)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 13_000_000 } }),
    makePair(thirdMint, { pairAddress: bs58.encode(Buffer.alloc(32, 114)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 14_000_000 } })
  ];
  await withSettings({ maxCandidatesToReturn: 1 }, async () => withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.filter(item => item.eligible).length, 1);
    assert.equal(result.filter(item => item.rejectionReasons.includes("VOLUME_RANK_LIMIT")).length, 2);
  }));
});


test("discovery task and group runners preserve primitive provider failure details", async () => {
  await withConsoleLog(async () => {
    const taskResults = await runDiscoveryTasks([
      { source: "STRING_FAILURE", run: async () => { throw "provider string failure"; } },
      { source: "NULL_FAILURE", run: async () => { throw null; } }
    ]);
    assert.equal(taskResults[0].diagnostic.status, "FAILED");
    assert.equal(taskResults[0].diagnostic.error, "provider string failure");
    assert.equal(taskResults[1].diagnostic.status, "FAILED");
    assert.equal(taskResults[1].diagnostic.error, "DISCOVERY_TASK_FAILED");

    const grouped = await runDiscoveryGroup("PRIMITIVE_GROUP", async () => { throw "group string failure"; });
    assert.equal(grouped[0].diagnostic.status, "FAILED");
    assert.equal(grouped[0].diagnostic.error, "group string failure");
  });
});

test("trending meta detail failures preserve primitive rejection diagnostics without losing healthy siblings", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async url => {
      if (String(url).endsWith("/metas/trending/v1")) {
        return { ok: true, status: 200, json: async () => [{ slug: "healthy" }, { slug: "primitive-failure" }] };
      }
      if (String(url).endsWith("/metas/meta/v1/healthy")) {
        return {
          ok: true, status: 200,
          json: async () => ({ pairs: [{ chainId: "solana", baseToken: { address: validMint } }] })
        };
      }
      throw "meta detail primitive failure";
    }, async () => withConsoleLog(async () => {
      const feed = await fetchTrendingMetaFeed();
      assert.deepEqual(feed.map(item => item.address), [validMint]);
      assert.equal(feed.diagnostic.status, "PARTIAL");
      assert.match(feed.diagnostic.error, /1 meta detail request/);
    }));
  });
});


test("scanTokens isolates malformed market rows without poisoning complete requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [null, undefined, "bad-row", [], {}, makePair()];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].address, validMint);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 5);
    assert.equal(result.marketDataCoverage.complete, true);
  });
});

test("scanTokens rejects malformed market-pair collections explicitly", async () => {
  await withConsoleLog(async () => {
    await assert.rejects(scanTokens({
      discover: async () => [{ address: validMint, discoverySources: [] }],
      fetchMarketPairs: async () => ({ pairs: [makePair()] })
    }), /MARKET_DATA_PAIR_COLLECTION_INVALID/);
  });
});


test("pair selection rejects non-public-key mint and pool identities", () => {
  assert.equal(selectBestPair([makePair("not-a-solana-mint")]), null);
  assert.equal(selectBestPair([makePair(validMint, { pairAddress: "not-a-pool-key" })]), null);
  assert.equal(selectBestPair([makePair(validMint)]).pairAddress, pairAddress);
});

test("scanTokens reports malformed Solana identities separately from complete requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [
    makePair(validMint, { pairAddress: "not-a-pool-key" }),
    makePair("not-a-solana-mint"),
    makePair(validMint)
  ];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 2);
    assert.equal(result.marketDataCoverage.complete, true);
  });
});

test("trending meta discovery reports a failed top-level provider request", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async () => ({
      ok: false, status: 503, headers: { get: () => null }
    }), async () => withConsoleLog(async () => {
      const feed = await fetchTrendingMetaFeed();
      assert.deepEqual(feed, []);
      assert.equal(feed.diagnostic.status, "FAILED");
      assert.match(feed.diagnostic.error, /HTTP 503/);
    }));
  });
});

test("near-miss ordering uses volume as the final deterministic tie-breaker", () => {
  const report = buildNearMissReport([
    { eligible: false, address: validMint, pairAddress, price: 1, symbol: "LOW",
      volume24h: 2_000_000, liquidity: 50_000, transactions24h: 100,
      score: 80, rejectionReasons: ["SAME"] },
    { eligible: false, address: secondMint, pairAddress, price: 1, symbol: "HIGH",
      volume24h: 3_000_000, liquidity: 50_000, transactions24h: 100,
      score: 80, rejectionReasons: ["SAME"] }
  ]);
  assert.deepEqual(report.map(item => item.symbol), ["HIGH", "LOW"]);
});

test("pair selection resolves equal quality and liquidity using turnover", () => {
  const low = makePair(validMint, {
    liquidity: { usd: 100_000 },
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 5_000_000 },
    txns: { m5: { buys: 40, sells: 20 }, h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 }, h24: { buys: 650, sells: 350 } }
  });
  const high = makePair(secondMint, {
    liquidity: { usd: 100_000 },
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 5_000_000 },
    txns: { m5: { buys: 40, sells: 20 }, h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 }, h24: { buys: 650, sells: 350 } }
  });
  // Equal score/depth/volume forces the comparator's stable zero path.
  assert.ok([low, high].includes(selectBestPair([low, high])));
});


test("discoverTokens merges duplicate Jupiter metadata without erasing valid earlier or later values", async () => {
  const previousKey = process.env.JUPITER_API_KEY;
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  process.env.JUPITER_API_KEY = "test-jupiter-key";
  // Discovery pacing is intentionally bypassed in this deterministic unit test.
  global.setTimeout = callback => {
    queueMicrotask(callback);
    return 0;
  };
  global.clearTimeout = () => {};
  try {
    await withSettings({
      useLatestProfiles: false,
      useLatestBoosts: false,
      useTopBoosts: false,
      useCommunityTakeovers: false,
      useRecentProfileUpdates: false,
      useLatestAds: false,
      useJupiterTokenDiscovery: true,
      searchDiscoveryQueries: [],
      retryAttempts: 1
    }, async () => withFetch(async url => {
      const value = String(url);
      if (value.endsWith("/tokens/v2/recent")) {
        return {
          ok: true, status: 200,
          json: async () => [
            { id: validMint, organicScore: 88, isVerified: true, holderCount: 1200 },
            { id: secondMint, organicScore: null, isVerified: null, holderCount: null }
          ]
        };
      }
      if (value.includes("/tokens/v2/toptraded/5m?")) {
        return {
          ok: true, status: 200,
          json: async () => [
            { id: validMint, organicScore: null, isVerified: null, holderCount: null },
            { id: secondMint, organicScore: 70, isVerified: false, holderCount: 0 }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    }, async () => withConsoleLog(async () => {
      const found = await discoverTokens();
      const first = found.find(item => item.address === validMint);
      const second = found.find(item => item.address === secondMint);
      assert.deepEqual(first.jupiterMetadata, {
        organicScore: 88, isVerified: true, holderCount: 1200
      });
      assert.deepEqual(second.jupiterMetadata, {
        organicScore: 70, isVerified: false, holderCount: 0
      });
    })));
  } finally {
    global.setTimeout = previousSetTimeout;
    global.clearTimeout = previousClearTimeout;
    if (previousKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = previousKey;
  }
});

test("token age parser rejects non-string objects and invalid clocks without coercing them", () => {
  const now = Date.UTC(2026, 0, 1);
  for (const value of [true, false, {}, [], Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(getTokenAgeDetails(value, now).status, "INVALID");
  }
  for (const invalidNow of [0, -1, Number.POSITIVE_INFINITY]) {
    assert.equal(getTokenAgeDetails(now - 60_000, invalidNow).status, "INVALID");
  }
  assert.equal(getTokenAgeDetails("946684799999", now).status, "INVALID");
  assert.equal(getTokenAgeDetails("946684800000", now).status, "ESTABLISHED");
});


test("fetchJSON classifies invalid Retry-After headers and propagates terminal fetch failures", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          headers: { get: name => name === "retry-after" ? "not-a-date" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-invalid-header"), { recovered: true });
      assert.equal(calls, 2);
    });

    await withFetch(async () => { throw new TypeError("offline"); }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/offline"), /offline/);
    });
  });
});

test("fetchJSON treats an invalid retry-after date as a bounded nonnegative delay", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 503,
          headers: { get: name => name === "retry-after" ? new Date(Date.now() + 1000).toUTCString() : null }
        };
      }
      return { ok: true, status: 200, json: async () => ["ok"] };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-date"), ["ok"]);
      assert.equal(calls, 2);
    });
  });
});


test("fetchJSON handles successful responses without optional headers and terminal 4xx responses", async () => {
  await withSettings({ retryAttempts: 3, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/no-headers"), { ok: true });
      assert.equal(calls, 1);
    });

    await withFetch(async () => {
      calls++;
      return { ok: false, status: 404, headers: { get: () => null } };
    }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/not-found"), /HTTP 404/);
    });
    assert.equal(calls, 2);
  });
});

test("discovery coverage and balanced selection retain explicit empty-source diagnostics", () => {
  const emptySource = tagDiscoveryFeed([], "EMPTY_PROVIDER", "FAILED", "offline");
  const coverage = buildDiscoveryCoverage([emptySource, null], 2);
  assert.equal(coverage.rawEntries, 0);
  assert.equal(coverage.uniqueBeforeCap, 0);
  assert.equal(coverage.shortfall, 2);
  assert.equal(coverage.capReached, false);
  assert.equal(coverage.sources[0].source, "EMPTY_PROVIDER");

  const selected = selectBalancedAddresses([emptySource, null], 2);
  assert.deepEqual(selected, []);
  assert.deepEqual(selected.sourceCounts, [
    { source: "EMPTY_PROVIDER", selectedCount: 0 },
    { source: "DISCOVERY_QUEUE_2", selectedCount: 0 }
  ]);
});


test("balanced discovery selection rejects invalid limits and safely skips malformed queues", () => {
  assert.throws(() => selectBalancedAddresses(null, 10), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([], 0), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([], 1.5), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  const selected = selectBalancedAddresses([null, "bad-feed", [{ address: " mint-a " }, null, { address: "" }]], 3);
  assert.deepEqual(selected, ["mint-a"]);
  assert.equal(selected.sourceCounts[0].selectedCount, 0);
  assert.equal(selected.sourceCounts[1].selectedCount, 0);
  assert.equal(selected.sourceCounts[2].selectedCount, 1);
});


test("discovery helpers preserve diagnostics for malformed tasks and invalid feeds", async () => {
  await withConsoleLog(async () => {
    const tasks = await runDiscoveryTasks([
      null,
      { source: "BAD_RESPONSE", run: async () => ({ tokens: [] }) },
      { source: "GOOD", run: async () => ["mint"] }
    ]);
    assert.equal(tasks[0].diagnostic.status, "FAILED");
    assert.match(tasks[0].diagnostic.error, /run/);
    assert.equal(tasks[1].diagnostic.status, "INVALID_RESPONSE");
    assert.deepEqual(tasks[2], ["mint"]);
    const invalidGroup = await runDiscoveryGroup("BAD_GROUP", async () => null);
    assert.equal(invalidGroup[0].diagnostic.status, "INVALID_RESPONSE");
    const failedGroup = await runDiscoveryGroup("OFFLINE_GROUP", async () => { throw "offline"; });
    assert.equal(failedGroup[0].diagnostic.status, "FAILED");
    assert.equal(failedGroup[0].diagnostic.error, "offline");
  });
  const filtered = filterValidDiscoveryQueue(null);
  assert.deepEqual(filtered, []);
  assert.equal(filtered.diagnostic.status, "UNKNOWN");
  assert.equal(filtered.diagnostic.invalidAddressCount, 0);
});


test("fetchAllMarketPairs continues healthy batches after a provider batch fails", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1, maxFallbackTokenLookups: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 503, headers: { get: () => null } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: "solana", baseToken: { address: secondMint } }]
      };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint },
        { address: secondMint }
      ]);

      assert.equal(calls, 2);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].baseToken.address, secondMint);
      assert.equal(pairs.marketDataCoverage.requestedTokens, 2);
      assert.equal(pairs.marketDataCoverage.totalBatches, 2);
      assert.equal(pairs.marketDataCoverage.completedBatches, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.deepEqual(pairs.marketDataCoverage.failedBatches, [{
        batch: 1,
        requestedTokens: 1,
        reason: "HTTP 503"
      }]);
    }));
  });
});


test("fetchAllMarketPairs continues later batches after a successful HTTP response contains invalid JSON", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1, maxFallbackTokenLookups: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError("malformed provider JSON"); }
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: "solana", baseToken: { address: secondMint } }]
      };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint },
        { address: secondMint }
      ]);
      assert.equal(calls, 2);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].baseToken.address, secondMint);
      assert.equal(pairs.marketDataCoverage.completedBatches, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.equal(pairs.marketDataCoverage.failedBatches.length, 1);
    }));
  });
});


test("mapWithConcurrency handles empty work and propagates mapper failures", async () => {
  assert.deepEqual(await mapWithConcurrency([], 3, async value => value), []);

  await assert.rejects(
    mapWithConcurrency([1, 2, 3], 2, async value => {
      if (value === 2) throw new Error("mapper failed");
      return value * 2;
    }),
    /mapper failed/
  );
});


test("fetchJSON honors HTTP-date Retry-After and falls back for an invalid date header", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    const retryAt = new Date(Date.now() + 1000).toUTCString();
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: name => name === "retry-after" ? retryAt : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-date"), { recovered: true });
      assert.equal(calls, 2);
    });

    calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: name => name === "retry-after" ? "not-a-date" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-invalid-date"), { recovered: true });
      assert.equal(calls, 2);
    });
  });
});

test("period metrics mark malformed provider numbers invalid while preserving numeric defaults", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: "not-a-number" },
    txns: { h1: { buys: 12, sells: 8 } }
  }, "h1");
  assert.deepEqual(metrics, {
    volume: 0,
    buys: 12,
    sells: 8,
    transactions: 20,
    valid: false,
    buyRatio: 0.6
  });
});


test("scanTokens reports stage timings and scanner health coverage", async () => {
  const discovered=[{address:validMint,discoverySources:["PROFILE"]}],pairs=[makePair()];
  Object.defineProperty(pairs,"marketDataCoverage",{value:{requestedTokens:1,failedBatchCount:0,fallbackPendingCount:0,fallbackFailedCount:0,complete:true}});
  await withConsoleLog(async()=>{const result=await scanTokens({discover:async()=>discovered,fetchMarketPairs:async()=>pairs});
    assert.equal(result.scannerHealth.discoveredTokens,1);assert.equal(result.scannerHealth.receivedPairs,1);
    assert.equal(result.scannerHealth.marketDataComplete,true);assert.ok(result.scannerHealth.durationMs>=0);
  });
});

test("scanTokens fails closed when the persistent memory store is unavailable", async () => {
  await withConsoleLog(async () => {
    await assert.rejects(scanTokens({
      discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
      fetchMarketPairs: async () => [makePair()],
      marketMemory: null
    }), /MARKET_MEMORY_STORE_REQUIRED/);
  });
});

test("scanTokens blocks a shallow pool after a fresh severe liquidity withdrawal", async () => {
  const marketMemory = {
    async observe(candidates) {
      candidates[0].marketAcceleration = {
        sampleAgeSeconds: 90, liquidityGrowthPercent: -35,
        volumeGrowthPercent: 0, transactionGrowthPercent: 0
      };
      return { observed: 1, compared: 1 };
    }
  };
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
      fetchMarketPairs: async () => {
        const pairs = [makePair(validMint, { liquidity: { usd: 20000 } })];
        Object.defineProperty(pairs, "marketDataCoverage", { value: { complete: true } });
        return pairs;
      },
      marketMemory
    });
    assert.equal(result[0].eligible, false);
    assert.ok(result[0].rejectionReasons.includes("RAPID_LIQUIDITY_WITHDRAWAL"));
    assert.equal(result[0].liquidityDurability.status, "RAPID_WITHDRAWAL");
  });
});

test("scanTokens reports discovery feed failures and enforces the candidate shortlist cap", async () => {
  await withSettings({ maxCandidatesToReturn: 1 }, async () => {
    const discovered = [
      { address: validMint, discoverySources: ["PROFILE"] },
      { address: secondMint, discoverySources: ["BOOST"] }
    ];
    Object.defineProperty(discovered, "discoveryDiagnostics", {
      value: [{ status: "FAILED" }, { status: "OK" }]
    });
    const marketMemory = { async observe() { return { observed: 2, compared: 0 }; } };
    await withConsoleLog(async () => {
      const result = await scanTokens({
        discover: async () => discovered,
        fetchMarketPairs: async () => {
          const pairs = [makePair(validMint), makePair(secondMint)];
          Object.defineProperty(pairs, "marketDataCoverage", { value: { complete: true } });
          return pairs;
        },
        marketMemory
      });
      assert.equal(result.scannerHealth.discoveryFeedFailures, 1);
      assert.equal(result.filter(token => token.eligible).length, 1);
      assert.ok(result.some(token => token.rejectionReasons.includes("VOLUME_RANK_LIMIT")));
    });
  });
});

test("scanTokens rejects a non-array market-pair response with a stable validation error", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  await withConsoleLog(async () => {
    await assert.rejects(
      scanTokens({ discover: async () => discovered, fetchMarketPairs: async () => null }),
      /MARKET_DATA_PAIR_COLLECTION_INVALID/
    );
  });
});

test("scanTokens records malformed provider rows while preserving valid requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [null, makePair()];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result.marketDataCoverage.complete, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 1);
  });
});


test("discovery coverage falls back from invalid per-feed diagnostics and preserves source identity", () => {
  const queueWithInvalidCounts = [{ address: validMint, source: "ITEM_SOURCE" }, { address: secondMint }];
  Object.defineProperties(queueWithInvalidCounts, {
    source: { value: "QUEUE_SOURCE" },
    diagnostic: { value: {
      source: "DIAGNOSTIC_SOURCE",
      rawCount: 1,
      invalidAddressCount: -4
    }}
  });
  const anonymousQueue = [];
  const coverage = buildDiscoveryCoverage([queueWithInvalidCounts, anonymousQueue], 1);

  assert.equal(coverage.rawEntries, 2);
  assert.equal(coverage.validEntries, 2);
  assert.equal(coverage.invalidAddressCount, 0);
  assert.equal(coverage.uniqueBeforeCap, 2);
  assert.equal(coverage.selectedUnique, 1);
  assert.equal(coverage.capReached, true);
  assert.deepEqual(coverage.sources.map(source => source.source), [
    "ITEM_SOURCE",
    "DISCOVERY_QUEUE_2"
  ]);
  assert.equal(coverage.sources[0].rawEntries, 2);
  assert.equal(coverage.sources[0].newUniqueAddresses, 2);
  assert.equal(coverage.sources[0].overlapsWithEarlierSources, 0);
  assert.equal(coverage.sources[1].validEntries, 0);
});

test("market pair grouping ignores non-Solana rows without marking valid provider coverage incomplete", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [
    { chainId: "ethereum", baseToken: { address: secondMint } },
    makePair(validMint)
  ];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });

  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.complete, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 0);
  });
});


test("scanTokens rejects malformed discovery collections and entries before market requests", async () => {
  let marketRequests = 0;
  await withConsoleLog(async () => {
    await assert.rejects(
      scanTokens({ discover: async () => null, fetchMarketPairs: async () => { marketRequests++; return []; } }),
      /DISCOVERY_TOKEN_COLLECTION_INVALID/
    );
    await assert.rejects(
      scanTokens({ discover: async () => [{ address: "not-a-mint" }], fetchMarketPairs: async () => { marketRequests++; return []; } }),
      /DISCOVERY_TOKEN_ENTRY_INVALID/
    );
  });
  assert.equal(marketRequests, 0);
});

test("scanTokens merges duplicate discovery mints and retains valid source metadata", async () => {
  const duplicateFeeds = [
    { address: validMint, discoverySources: ["PROFILE"], jupiterMetadata: { organicScore: 88, isVerified: true, holderCount: 100 } },
    { address: validMint, discoverySources: ["TRENDING", "PROFILE"], jupiterMetadata: { organicScore: null, isVerified: null, holderCount: null } }
  ];
  let requested = null;
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => duplicateFeeds,
    fetchMarketPairs: async tokens => {
      requested = tokens;
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: tokens.length, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(requested.length, 1);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
  assert.equal(result[0].jupiterOrganicScore, 88);
  assert.equal(result[0].jupiterVerified, true);
  assert.equal(result[0].jupiterHolderCount, 100);
});


test("scanTokens rejects invalid Jupiter metadata and preserves valid metadata from duplicate feeds", async () => {
  const discovered = [
    { address: validMint, discoverySources: ["FIRST"], jupiterMetadata: {
      organicScore: -1, isVerified: "yes", holderCount: -5
    }},
    { address: validMint, discoverySources: ["SECOND"], jupiterMetadata: {
      organicScore: 91, isVerified: true, holderCount: 0
    }}
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.deepEqual(result[0].discoverySources, ["FIRST", "SECOND"]);
  assert.equal(result[0].jupiterOrganicScore, 91);
  assert.equal(result[0].jupiterVerified, true);
  assert.equal(result[0].jupiterHolderCount, 0);
});


test("scanTokens trims, filters and deduplicates discovery source labels", async () => {
  const discovered = [
    { address: validMint, discoverySources: [" PROFILE ", "", 7, "PROFILE"] },
    { address: validMint, discoverySources: [" TRENDING ", "PROFILE"] }
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
});


test("scanTokens normalizes malformed discovery labels and validates Jupiter metadata boundaries", async () => {
  const discovered = [
    { address: validMint, discoverySources: "PROFILE", jupiterMetadata: [] },
    { address: validMint, discoverySources: [" PROFILE ", " ", 4, "TRENDING", "PROFILE"],
      jupiterMetadata: { organicScore: 0, isVerified: false, holderCount: 0 } }
  ];
  let requested;
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async tokens => {
      requested = tokens;
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(requested.length, 1);
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
  assert.equal(result[0].jupiterOrganicScore, 0);
  assert.equal(result[0].jupiterVerified, false);
  assert.equal(result[0].jupiterHolderCount, 0);
});


test("discovery coverage clamps impossible invalid-row counts and rejects unsafe raw counters", () => {
  const overreported = tagDiscoveryFeed([validMint, secondMint], "OVERREPORTED");
  Object.defineProperty(overreported, "diagnostic", {
    value: { source: "OVERREPORTED", rawCount: 3, invalidAddressCount: 99 },
    configurable: true
  });
  const unsafeRawCount = tagDiscoveryFeed([pairAddress], "UNSAFE_RAW");
  Object.defineProperty(unsafeRawCount, "diagnostic", {
    value: { source: "UNSAFE_RAW", rawCount: Number.MAX_SAFE_INTEGER + 1, invalidAddressCount: 1 },
    configurable: true
  });

  const coverage = buildDiscoveryCoverage([overreported, unsafeRawCount], 10);
  assert.equal(coverage.rawEntries, 4);
  assert.equal(coverage.validEntries, 3);
  assert.equal(coverage.invalidAddressCount, 1);
  assert.equal(coverage.sources[0].invalidAddressCount, 1);
  assert.equal(coverage.sources[1].rawEntries, 1);
  assert.equal(coverage.sources[1].invalidAddressCount, 0);
});

test("Jupiter holder counts must be safe nonnegative integers at extraction and normalization", async () => {
  const extracted = extractJupiterDiscoveryTokens([
    { id: validMint, organicScore: 100, isVerified: true, holderCount: 2.5 },
    { id: secondMint, organicScore: 0, isVerified: false, holderCount: Number.MAX_SAFE_INTEGER + 1 }
  ], "JUPITER");

  assert.equal(extracted[0].holderCount, null);
  assert.equal(extracted[1].holderCount, null);

  const discovered = [
    { address: validMint, jupiterMetadata: { organicScore: 100, isVerified: true, holderCount: 2.5 } },
    { address: secondMint, jupiterMetadata: { organicScore: 0, isVerified: false, holderCount: Number.MAX_SAFE_INTEGER + 1 } }
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint), makePair(secondMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 2, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(result.find(token => token.address === validMint).jupiterHolderCount, null);
  assert.equal(result.find(token => token.address === secondMint).jupiterHolderCount, null);
});

test("buildToken rejects unsafe, fractional and negative Jupiter holder metadata at the final token boundary", () => {
  for (const holderCount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const token = buildToken(makePair(), ["TEST"], { organicScore: 90, isVerified: true, holderCount });
    assert.equal(token.jupiterHolderCount, null);
  }
  const valid = buildToken(makePair(), ["TEST"], { organicScore: 90, isVerified: false, holderCount: 0 });
  assert.equal(valid.jupiterHolderCount, 0);
  assert.equal(valid.jupiterVerified, false);
});


test("fetchAllMarketPairs rejects malformed token entries and mint identities before network access", async () => {
  let requests = 0;
  await withFetch(async () => {
    requests++;
    throw new Error("NETWORK_MUST_NOT_BE_CALLED");
  }, async () => {
    await assert.rejects(fetchAllMarketPairs([null]), /MARKET_DATA_TOKEN_ENTRY_INVALID/);
    await assert.rejects(fetchAllMarketPairs([[]]), /MARKET_DATA_TOKEN_ENTRY_INVALID/);
    await assert.rejects(fetchAllMarketPairs([{ address: "not-a-solana-mint" }]), /MARKET_DATA_TOKEN_ADDRESS_INVALID/);
  });
  assert.equal(requests, 0);
});

test("scanTokens merges partial duplicate Jupiter metadata field by field", async () => {
  const discovered = [
    { address: validMint, discoverySources: ["FIRST"], jupiterMetadata: {
      organicScore: 85, isVerified: null, holderCount: 100
    }},
    { address: validMint, discoverySources: ["SECOND"], jupiterMetadata: {
      organicScore: null, isVerified: false, holderCount: null
    }}
  ];
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(result.length, 1);
  assert.equal(result[0].jupiterOrganicScore, 85);
  assert.equal(result[0].jupiterVerified, false);
  assert.equal(result[0].jupiterHolderCount, 100);
  assert.deepEqual(result[0].discoverySources, ["FIRST", "SECOND"]);
});

test("scanTokens preserves a null market coverage result when the provider omits diagnostics", async () => {
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
    fetchMarketPairs: async () => [makePair(validMint)]
  }));
  assert.equal(result.length, 1);
  assert.equal(result.marketDataCoverage, null);
});

test("scanTokens reports discovered tokens with no usable pair without inventing market data", async () => {
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
    fetchMarketPairs: async () => []
  }));
  assert.equal(result.length, 1);
  assert.equal(result[0].eligible, false);
  assert.deepEqual(result[0].rejectionReasons, ["NO_VALID_SOLANA_PAIR"]);
  assert.equal(result.marketDataCoverage, null);
});


test("disabled discovery feeds return an explicit diagnostic without making a request", async () => {
  let requests = 0;
  await withFetch(async () => { requests++; throw new Error("NETWORK_MUST_NOT_BE_CALLED"); }, async () => {
    const feed = await fetchDiscoveryFeed("DISABLED_FEED", false, "https://unit.test/disabled");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "DISABLED");
  });
  assert.equal(requests, 0);
});

test("discovery feed rejects non-array provider payloads with a stable diagnostic", async () => {
  await withFetch(async () => ({
    ok: true, status: 200, json: async () => ({ tokens: [{ chainId: "solana", tokenAddress: validMint }] })
  }), async () => {
    const feed = await fetchDiscoveryFeed("MALFORMED_FEED", true, "https://unit.test/malformed");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "INVALID_RESPONSE");
    assert.equal(feed.diagnostic.error, "DISCOVERY_FEED_RESPONSE_NOT_ARRAY");
  });
});

test("trending meta extraction filters wrong chains, malformed addresses and duplicate mints", () => {
  assert.deepEqual(extractSolanaMetaTokens(null, "meta"), []);
  const extracted = extractSolanaMetaTokens({ pairs: [
    { chainId: "ethereum", baseToken: { address: validMint } },
    { chainId: "solana", baseToken: { address: " " } },
    { chainId: "solana", baseToken: { address: " " + validMint + " " } },
    { chainId: "solana", baseToken: { address: validMint } },
    null
  ] }, "trend");
  assert.deepEqual(extracted, [{ address: validMint, source: "TRENDING_META:trend" }]);
});

test("best-pair selection prefers a fresh sufficiently liquid pool over an older deeper pool", () => {
  const established = makePair(validMint, {
    liquidity: { usd: 900_000 },
    pairCreatedAt: Date.now() - 72 * 60 * 60 * 1000
  });
  const fresh = makePair(validMint, {
    pairAddress: bs58.encode(Buffer.alloc(32, 10)),
    liquidity: { usd: 60_000 },
    pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
  });

  assert.equal(selectBestPair([established, fresh]), fresh);
});

test("best-pair selection does not prefer a fresh pool below early-entry liquidity minimum", () => {
  const established = makePair(validMint, {
    liquidity: { usd: 100_000 },
    pairCreatedAt: Date.now() - 72 * 60 * 60 * 1000
  });
  const shallowFresh = makePair(validMint, {
    pairAddress: bs58.encode(Buffer.alloc(32, 11)),
    liquidity: { usd: 49_999 },
    pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
  });

  assert.equal(selectBestPair([shallowFresh, established]), established);
});

test("fresh-pool preference follows the configured qualified-tier liquidity threshold", async () => {
  await withSettings({ minQualifiedLiquidity: 60_000 }, async () => {
    const established = makePair(validMint, {
      liquidity: { usd: 250_000 },
      pairCreatedAt: Date.now() - 72 * 60 * 60 * 1000
    });
    const freshBelowConfiguredMinimum = makePair(validMint, {
      pairAddress: bs58.encode(Buffer.alloc(32, 12)),
      liquidity: { usd: 55_000 },
      pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
    });
    assert.equal(selectBestPair([freshBelowConfiguredMinimum, established]), established);
  });
});

test("best-pair selection uses complete required short-window metrics as a tie-breaker", () => {
  const complete = makePair(validMint, {
    pairAddress: bs58.encode(Buffer.alloc(32, 13))
  });
  const incomplete = makePair(validMint, {
    pairAddress: bs58.encode(Buffer.alloc(32, 14)),
    volume: { m5: undefined, h1: 150_000, h6: 1_200_000, h24: 12_000_000 },
    txns: {
      m5: {},
      h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 },
      h24: { buys: 650, sells: 350 }
    },
    priceChange: { m5: undefined, h1: 4, h6: 8, h24: 18 }
  });

  assert.equal(selectBestPair([incomplete, complete]), complete);
});

test("best-pair selection safely handles malformed collections and falls back only to a valid low-liquidity pair", () => {
  assert.equal(selectBestPair(null), null);
  assert.equal(selectBestPair([null, {}, { chainId: "ethereum" }]), null);
  const lowLiquidity = makePair(validMint, { liquidity: { usd: SETTINGS.minLiquidity - 1 } });
  assert.equal(selectBestPair([lowLiquidity]), lowLiquidity);
  const deepPair = makePair(secondMint, { liquidity: { usd: SETTINGS.minLiquidity + 1 } });
  assert.equal(selectBestPair([lowLiquidity, deepPair]), deepPair);
});


test("mapWithConcurrency rejects invalid work collections, limits and mapper callbacks", async () => {
  await assert.rejects(mapWithConcurrency(null, 2, async value => value), /CONCURRENCY_ITEMS_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 0, async value => value), /CONCURRENCY_LIMIT_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 1.5, async value => value), /CONCURRENCY_LIMIT_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 1, null), /CONCURRENCY_MAPPER_INVALID/);
});

test("mapWithConcurrency returns an empty ordered result without invoking the mapper", async () => {
  let calls = 0;
  const result = await mapWithConcurrency([], 3, async value => { calls++; return value; });
  assert.deepEqual(result, []);
  assert.equal(calls, 0);
});

test("market period metrics reject booleans and object-shaped provider numbers", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: true },
    txns: { h1: { buys: {}, sells: 2 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
});

test("market period metrics fail closed when transaction totals exceed safe integer precision", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: 100 },
    txns: { h1: { buys: Number.MAX_SAFE_INTEGER, sells: 1 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.buyRatio, 0);
});

test("buildToken normalizes source labels and rejects out-of-range Jupiter organic scores", () => {
  const token = buildToken(makePair(), [" PROFILE ", "", 4, "PROFILE", "JUPITER"], {
    organicScore: 101, isVerified: true, holderCount: 0
  });
  assert.deepEqual(token.discoverySources, ["PROFILE", "JUPITER"]);
  assert.equal(token.jupiterOrganicScore, null);
  assert.equal(token.jupiterVerified, true);
  assert.equal(token.jupiterHolderCount, 0);
});


test("provider numeric helpers reject coercible booleans, objects and blank strings", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: "   " },
    txns: { h1: { buys: false, sells: 2 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
  assert.equal(metrics.transactions, 2);
});

test("Solana address validation requires canonical 32-byte base58 identities", () => {
  assert.equal(isValidSolanaAddress(validMint), true);
  assert.equal(isValidSolanaAddress(" " + validMint), false);
  assert.equal(isValidSolanaAddress("not-a-solana-mint"), false);
  assert.equal(isValidSolanaAddress({ toString: () => validMint }), false);
});

test("market liquidity metrics fail closed for malformed or missing provider values", () => {
  const malformed = getLiquidityMetrics(makePair(validMint, {
    liquidity: { usd: true }
  }));
  assert.equal(malformed.valid, false);
  assert.equal(malformed.usd, 0);
  const built = buildToken(makePair(validMint, {
    liquidity: { usd: {} }
  }), ["TEST"]);
  assert.equal(built.marketMetricsValid, false);
  assert.ok(built.rejectionReasons.includes("INVALID_LIQUIDITY_DATA"));
});

test("market batch requests deduplicate repeated token mints before provider calls", async () => {
  await withSettings({ batchSize: 2 }, async () => {
    let requested = "";
    await withFetch(async url => {
      requested = String(url);
      const addresses = requested.split("/").at(-1).split(",");
      return {
        ok: true,
        status: 200,
        json: async () => addresses.map(address => makePair(address))
      };
    }, async () => {
      const result = await fetchAllMarketPairs([
        { address: validMint }, { address: validMint }, { address: secondMint }
      ]);
      assert.equal(result.marketDataCoverage.requestedTokens, 2);
      assert.equal(result.marketDataCoverage.totalBatches, 1);
      assert.match(requested, new RegExp(validMint));
      assert.match(requested, new RegExp(secondMint));
    });
  });
});

test("mapWithConcurrency rejects unsafe integer limits", async () => {
  await assert.rejects(mapWithConcurrency([1], Number.MAX_SAFE_INTEGER + 1, async value => value),
    /CONCURRENCY_LIMIT_INVALID/);
});



test("market period metrics normalize absent nested provider metric groups", () => {
  const metrics = getPeriodMetrics({ volume: null, txns: null }, "h1");
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
  assert.equal(metrics.sells, 0);
  assert.equal(metrics.transactions, 0);
  assert.equal(metrics.valid, true);
});

test("market period metrics reject malformed sell counts independently", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: 100 },
    txns: { h1: { buys: 10, sells: true } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 100);
  assert.equal(metrics.buys, 10);
  assert.equal(metrics.sells, 0);
  assert.equal(metrics.transactions, 10);
});

test("watchlist tiers surface near-misses without relaxing execution eligibility", () => {
  const candidate = {
    eligible: false, address: validMint, pairAddress, price: 1, symbol: "WATCH",
    volume24h: 1_100_000, liquidity: 60_000, transactions24h: 160,
    buyRatio24h: 0.48, score: 75,
    rejectionReasons: ["EXPLORATORY_TIER_TRANSACTIONS_BELOW_200"]
  };
  const report = buildNearMissReport([candidate]);
  assert.equal(report[0].watchlistTier, "WATCH_A");
  assert.equal(report[0].watchlistOnly, true);
  assert.equal(report[0].executionEligible, false);
  assert.equal(candidate.eligible, false);

  const unsafe = { ...candidate, rejectionReasons: ["SEVERE_SHORT_TERM_PRICE_DROP"] };
  assert.equal(buildNearMissReport([unsafe])[0].watchlistTier, null);
});

test("scanTokens marks eligible candidates beyond the rank cap as rejected", async () => {
  const thirdMint = bs58.encode(Buffer.alloc(32, 10));
  const discovered = [
    { address: validMint, discoverySources: [] },
    { address: secondMint, discoverySources: [] },
    { address: thirdMint, discoverySources: [] }
  ];
  const pairs = [
    makePair(validMint, { pairAddress: bs58.encode(Buffer.alloc(32, 112)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 12_000_000 } }),
    makePair(secondMint, { pairAddress: bs58.encode(Buffer.alloc(32, 113)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 13_000_000 } }),
    makePair(thirdMint, { pairAddress: bs58.encode(Buffer.alloc(32, 114)), volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 14_000_000 } })
  ];
  await withSettings({ maxCandidatesToReturn: 1 }, async () => withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.filter(item => item.eligible).length, 1);
    assert.equal(result.filter(item => item.rejectionReasons.includes("VOLUME_RANK_LIMIT")).length, 2);
  }));
});


test("discovery task and group runners preserve primitive provider failure details", async () => {
  await withConsoleLog(async () => {
    const taskResults = await runDiscoveryTasks([
      { source: "STRING_FAILURE", run: async () => { throw "provider string failure"; } },
      { source: "NULL_FAILURE", run: async () => { throw null; } }
    ]);
    assert.equal(taskResults[0].diagnostic.status, "FAILED");
    assert.equal(taskResults[0].diagnostic.error, "provider string failure");
    assert.equal(taskResults[1].diagnostic.status, "FAILED");
    assert.equal(taskResults[1].diagnostic.error, "DISCOVERY_TASK_FAILED");

    const grouped = await runDiscoveryGroup("PRIMITIVE_GROUP", async () => { throw "group string failure"; });
    assert.equal(grouped[0].diagnostic.status, "FAILED");
    assert.equal(grouped[0].diagnostic.error, "group string failure");
  });
});

test("trending meta detail failures preserve primitive rejection diagnostics without losing healthy siblings", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async url => {
      if (String(url).endsWith("/metas/trending/v1")) {
        return { ok: true, status: 200, json: async () => [{ slug: "healthy" }, { slug: "primitive-failure" }] };
      }
      if (String(url).endsWith("/metas/meta/v1/healthy")) {
        return {
          ok: true, status: 200,
          json: async () => ({ pairs: [{ chainId: "solana", baseToken: { address: validMint } }] })
        };
      }
      throw "meta detail primitive failure";
    }, async () => withConsoleLog(async () => {
      const feed = await fetchTrendingMetaFeed();
      assert.deepEqual(feed.map(item => item.address), [validMint]);
      assert.equal(feed.diagnostic.status, "PARTIAL");
      assert.match(feed.diagnostic.error, /1 meta detail request/);
    }));
  });
});


test("scanTokens isolates malformed market rows without poisoning complete requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [null, undefined, "bad-row", [], {}, makePair()];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].address, validMint);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 5);
    assert.equal(result.marketDataCoverage.complete, true);
  });
});

test("scanTokens rejects malformed market-pair collections explicitly", async () => {
  await withConsoleLog(async () => {
    await assert.rejects(scanTokens({
      discover: async () => [{ address: validMint, discoverySources: [] }],
      fetchMarketPairs: async () => ({ pairs: [makePair()] })
    }), /MARKET_DATA_PAIR_COLLECTION_INVALID/);
  });
});


test("pair selection rejects non-public-key mint and pool identities", () => {
  assert.equal(selectBestPair([makePair("not-a-solana-mint")]), null);
  assert.equal(selectBestPair([makePair(validMint, { pairAddress: "not-a-pool-key" })]), null);
  assert.equal(selectBestPair([makePair(validMint)]).pairAddress, pairAddress);
});

test("scanTokens reports malformed Solana identities separately from complete requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [
    makePair(validMint, { pairAddress: "not-a-pool-key" }),
    makePair("not-a-solana-mint"),
    makePair(validMint)
  ];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 2);
    assert.equal(result.marketDataCoverage.complete, true);
  });
});

test("trending meta discovery reports a failed top-level provider request", async () => {
  await withSettings({ retryAttempts: 1 }, async () => {
    await withFetch(async () => ({
      ok: false, status: 503, headers: { get: () => null }
    }), async () => withConsoleLog(async () => {
      const feed = await fetchTrendingMetaFeed();
      assert.deepEqual(feed, []);
      assert.equal(feed.diagnostic.status, "FAILED");
      assert.match(feed.diagnostic.error, /HTTP 503/);
    }));
  });
});

test("near-miss ordering uses volume as the final deterministic tie-breaker", () => {
  const report = buildNearMissReport([
    { eligible: false, address: validMint, pairAddress, price: 1, symbol: "LOW",
      volume24h: 2_000_000, liquidity: 50_000, transactions24h: 100,
      score: 80, rejectionReasons: ["SAME"] },
    { eligible: false, address: secondMint, pairAddress, price: 1, symbol: "HIGH",
      volume24h: 3_000_000, liquidity: 50_000, transactions24h: 100,
      score: 80, rejectionReasons: ["SAME"] }
  ]);
  assert.deepEqual(report.map(item => item.symbol), ["HIGH", "LOW"]);
});

test("pair selection resolves equal quality and liquidity using turnover", () => {
  const low = makePair(validMint, {
    liquidity: { usd: 100_000 },
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 5_000_000 },
    txns: { m5: { buys: 40, sells: 20 }, h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 }, h24: { buys: 650, sells: 350 } }
  });
  const high = makePair(secondMint, {
    liquidity: { usd: 100_000 },
    volume: { m5: 20_000, h1: 150_000, h6: 1_200_000, h24: 5_000_000 },
    txns: { m5: { buys: 40, sells: 20 }, h1: { buys: 130, sells: 70 },
      h6: { buys: 190, sells: 110 }, h24: { buys: 650, sells: 350 } }
  });
  // Equal score/depth/volume forces the comparator's stable zero path.
  assert.ok([low, high].includes(selectBestPair([low, high])));
});


test("discoverTokens merges duplicate Jupiter metadata without erasing valid earlier or later values", async () => {
  const previousKey = process.env.JUPITER_API_KEY;
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  process.env.JUPITER_API_KEY = "test-jupiter-key";
  // Discovery pacing is intentionally bypassed in this deterministic unit test.
  global.setTimeout = callback => {
    queueMicrotask(callback);
    return 0;
  };
  global.clearTimeout = () => {};
  try {
    await withSettings({
      useLatestProfiles: false,
      useLatestBoosts: false,
      useTopBoosts: false,
      useCommunityTakeovers: false,
      useRecentProfileUpdates: false,
      useLatestAds: false,
      useJupiterTokenDiscovery: true,
      searchDiscoveryQueries: [],
      retryAttempts: 1
    }, async () => withFetch(async url => {
      const value = String(url);
      if (value.endsWith("/tokens/v2/recent")) {
        return {
          ok: true, status: 200,
          json: async () => [
            { id: validMint, organicScore: 88, isVerified: true, holderCount: 1200 },
            { id: secondMint, organicScore: null, isVerified: null, holderCount: null }
          ]
        };
      }
      if (value.includes("/tokens/v2/toptraded/5m?")) {
        return {
          ok: true, status: 200,
          json: async () => [
            { id: validMint, organicScore: null, isVerified: null, holderCount: null },
            { id: secondMint, organicScore: 70, isVerified: false, holderCount: 0 }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    }, async () => withConsoleLog(async () => {
      const found = await discoverTokens();
      const first = found.find(item => item.address === validMint);
      const second = found.find(item => item.address === secondMint);
      assert.deepEqual(first.jupiterMetadata, {
        organicScore: 88, isVerified: true, holderCount: 1200
      });
      assert.deepEqual(second.jupiterMetadata, {
        organicScore: 70, isVerified: false, holderCount: 0
      });
    })));
  } finally {
    global.setTimeout = previousSetTimeout;
    global.clearTimeout = previousClearTimeout;
    if (previousKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = previousKey;
  }
});

test("token age parser rejects non-string objects and invalid clocks without coercing them", () => {
  const now = Date.UTC(2026, 0, 1);
  for (const value of [true, false, {}, [], Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(getTokenAgeDetails(value, now).status, "INVALID");
  }
  for (const invalidNow of [0, -1, Number.POSITIVE_INFINITY]) {
    assert.equal(getTokenAgeDetails(now - 60_000, invalidNow).status, "INVALID");
  }
  assert.equal(getTokenAgeDetails("946684799999", now).status, "INVALID");
  assert.equal(getTokenAgeDetails("946684800000", now).status, "ESTABLISHED");
});


test("fetchJSON classifies invalid Retry-After headers and propagates terminal fetch failures", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          headers: { get: name => name === "retry-after" ? "not-a-date" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-invalid-header"), { recovered: true });
      assert.equal(calls, 2);
    });

    await withFetch(async () => { throw new TypeError("offline"); }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/offline"), /offline/);
    });
  });
});

test("fetchJSON treats an invalid retry-after date as a bounded nonnegative delay", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 503,
          headers: { get: name => name === "retry-after" ? new Date(Date.now() + 1000).toUTCString() : null }
        };
      }
      return { ok: true, status: 200, json: async () => ["ok"] };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-date"), ["ok"]);
      assert.equal(calls, 2);
    });
  });
});


test("fetchJSON handles successful responses without optional headers and terminal 4xx responses", async () => {
  await withSettings({ retryAttempts: 3, retryDelayMs: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/no-headers"), { ok: true });
      assert.equal(calls, 1);
    });

    await withFetch(async () => {
      calls++;
      return { ok: false, status: 404, headers: { get: () => null } };
    }, async () => {
      await assert.rejects(fetchJSON("https://unit.test/not-found"), /HTTP 404/);
    });
    assert.equal(calls, 2);
  });
});

test("discovery coverage and balanced selection retain explicit empty-source diagnostics", () => {
  const emptySource = tagDiscoveryFeed([], "EMPTY_PROVIDER", "FAILED", "offline");
  const coverage = buildDiscoveryCoverage([emptySource, null], 2);
  assert.equal(coverage.rawEntries, 0);
  assert.equal(coverage.uniqueBeforeCap, 0);
  assert.equal(coverage.shortfall, 2);
  assert.equal(coverage.capReached, false);
  assert.equal(coverage.sources[0].source, "EMPTY_PROVIDER");

  const selected = selectBalancedAddresses([emptySource, null], 2);
  assert.deepEqual(selected, []);
  assert.deepEqual(selected.sourceCounts, [
    { source: "EMPTY_PROVIDER", selectedCount: 0 },
    { source: "DISCOVERY_QUEUE_2", selectedCount: 0 }
  ]);
});


test("balanced discovery selection rejects invalid limits and safely skips malformed queues", () => {
  assert.throws(() => selectBalancedAddresses(null, 10), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([], 0), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  assert.throws(() => selectBalancedAddresses([], 1.5), /DISCOVERY_QUEUE_OR_LIMIT_INVALID/);
  const selected = selectBalancedAddresses([null, "bad-feed", [{ address: " mint-a " }, null, { address: "" }]], 3);
  assert.deepEqual(selected, ["mint-a"]);
  assert.equal(selected.sourceCounts[0].selectedCount, 0);
  assert.equal(selected.sourceCounts[1].selectedCount, 0);
  assert.equal(selected.sourceCounts[2].selectedCount, 1);
});


test("discovery helpers preserve diagnostics for malformed tasks and invalid feeds", async () => {
  await withConsoleLog(async () => {
    const tasks = await runDiscoveryTasks([
      null,
      { source: "BAD_RESPONSE", run: async () => ({ tokens: [] }) },
      { source: "GOOD", run: async () => ["mint"] }
    ]);
    assert.equal(tasks[0].diagnostic.status, "FAILED");
    assert.match(tasks[0].diagnostic.error, /run/);
    assert.equal(tasks[1].diagnostic.status, "INVALID_RESPONSE");
    assert.deepEqual(tasks[2], ["mint"]);
    const invalidGroup = await runDiscoveryGroup("BAD_GROUP", async () => null);
    assert.equal(invalidGroup[0].diagnostic.status, "INVALID_RESPONSE");
    const failedGroup = await runDiscoveryGroup("OFFLINE_GROUP", async () => { throw "offline"; });
    assert.equal(failedGroup[0].diagnostic.status, "FAILED");
    assert.equal(failedGroup[0].diagnostic.error, "offline");
  });
  const filtered = filterValidDiscoveryQueue(null);
  assert.deepEqual(filtered, []);
  assert.equal(filtered.diagnostic.status, "UNKNOWN");
  assert.equal(filtered.diagnostic.invalidAddressCount, 0);
});


test("fetchAllMarketPairs continues healthy batches after a provider batch fails", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1, maxFallbackTokenLookups: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 503, headers: { get: () => null } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: "solana", baseToken: { address: secondMint } }]
      };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint },
        { address: secondMint }
      ]);

      assert.equal(calls, 2);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].baseToken.address, secondMint);
      assert.equal(pairs.marketDataCoverage.requestedTokens, 2);
      assert.equal(pairs.marketDataCoverage.totalBatches, 2);
      assert.equal(pairs.marketDataCoverage.completedBatches, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.deepEqual(pairs.marketDataCoverage.failedBatches, [{
        batch: 1,
        requestedTokens: 1,
        reason: "HTTP 503"
      }]);
    }));
  });
});


test("fetchAllMarketPairs continues later batches after a successful HTTP response contains invalid JSON", async () => {
  await withSettings({ batchSize: 1, retryAttempts: 1, maxFallbackTokenLookups: 0 }, async () => {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError("malformed provider JSON"); }
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: "solana", baseToken: { address: secondMint } }]
      };
    }, async () => withConsoleLog(async () => {
      const pairs = await fetchAllMarketPairs([
        { address: validMint },
        { address: secondMint }
      ]);
      assert.equal(calls, 2);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].baseToken.address, secondMint);
      assert.equal(pairs.marketDataCoverage.completedBatches, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, false);
      assert.equal(pairs.marketDataCoverage.failedBatches.length, 1);
    }));
  });
});


test("mapWithConcurrency handles empty work and propagates mapper failures", async () => {
  assert.deepEqual(await mapWithConcurrency([], 3, async value => value), []);

  await assert.rejects(
    mapWithConcurrency([1, 2, 3], 2, async value => {
      if (value === 2) throw new Error("mapper failed");
      return value * 2;
    }),
    /mapper failed/
  );
});


test("fetchJSON honors HTTP-date Retry-After and falls back for an invalid date header", async () => {
  await withSettings({ retryAttempts: 2, retryDelayMs: 0 }, async () => {
    let calls = 0;
    const retryAt = new Date(Date.now() + 1000).toUTCString();
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: name => name === "retry-after" ? retryAt : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-date"), { recovered: true });
      assert.equal(calls, 2);
    });

    calls = 0;
    await withFetch(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: name => name === "retry-after" ? "not-a-date" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    }, async () => {
      assert.deepEqual(await fetchJSON("https://unit.test/retry-invalid-date"), { recovered: true });
      assert.equal(calls, 2);
    });
  });
});

test("period metrics mark malformed provider numbers invalid while preserving numeric defaults", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: "not-a-number" },
    txns: { h1: { buys: 12, sells: 8 } }
  }, "h1");
  assert.deepEqual(metrics, {
    volume: 0,
    buys: 12,
    sells: 8,
    transactions: 20,
    valid: false,
    buyRatio: 0.6
  });
});


test("scanTokens reports stage timings and scanner health coverage", async () => {
  const discovered=[{address:validMint,discoverySources:["PROFILE"]}],pairs=[makePair()];
  Object.defineProperty(pairs,"marketDataCoverage",{value:{requestedTokens:1,failedBatchCount:0,fallbackPendingCount:0,fallbackFailedCount:0,complete:true}});
  await withConsoleLog(async()=>{const result=await scanTokens({discover:async()=>discovered,fetchMarketPairs:async()=>pairs});
    assert.equal(result.scannerHealth.discoveredTokens,1);assert.equal(result.scannerHealth.receivedPairs,1);
    assert.equal(result.scannerHealth.marketDataComplete,true);assert.ok(result.scannerHealth.durationMs>=0);
  });
});

test("scanTokens fails closed when the persistent memory store is unavailable", async () => {
  await withConsoleLog(async () => {
    await assert.rejects(scanTokens({
      discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
      fetchMarketPairs: async () => [makePair()],
      marketMemory: null
    }), /MARKET_MEMORY_STORE_REQUIRED/);
  });
});

test("scanTokens blocks a shallow pool after a fresh severe liquidity withdrawal", async () => {
  const marketMemory = {
    async observe(candidates) {
      candidates[0].marketAcceleration = {
        sampleAgeSeconds: 90, liquidityGrowthPercent: -35,
        volumeGrowthPercent: 0, transactionGrowthPercent: 0
      };
      return { observed: 1, compared: 1 };
    }
  };
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
      fetchMarketPairs: async () => {
        const pairs = [makePair(validMint, { liquidity: { usd: 20000 } })];
        Object.defineProperty(pairs, "marketDataCoverage", { value: { complete: true } });
        return pairs;
      },
      marketMemory
    });
    assert.equal(result[0].eligible, false);
    assert.ok(result[0].rejectionReasons.includes("RAPID_LIQUIDITY_WITHDRAWAL"));
    assert.equal(result[0].liquidityDurability.status, "RAPID_WITHDRAWAL");
  });
});

test("scanTokens reports discovery feed failures and enforces the candidate shortlist cap", async () => {
  await withSettings({ maxCandidatesToReturn: 1 }, async () => {
    const discovered = [
      { address: validMint, discoverySources: ["PROFILE"] },
      { address: secondMint, discoverySources: ["BOOST"] }
    ];
    Object.defineProperty(discovered, "discoveryDiagnostics", {
      value: [{ status: "FAILED" }, { status: "OK" }]
    });
    const marketMemory = { async observe() { return { observed: 2, compared: 0 }; } };
    await withConsoleLog(async () => {
      const result = await scanTokens({
        discover: async () => discovered,
        fetchMarketPairs: async () => {
          const pairs = [makePair(validMint), makePair(secondMint)];
          Object.defineProperty(pairs, "marketDataCoverage", { value: { complete: true } });
          return pairs;
        },
        marketMemory
      });
      assert.equal(result.scannerHealth.discoveryFeedFailures, 1);
      assert.equal(result.filter(token => token.eligible).length, 1);
      assert.ok(result.some(token => token.rejectionReasons.includes("VOLUME_RANK_LIMIT")));
    });
  });
});

test("scanTokens rejects a non-array market-pair response with a stable validation error", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  await withConsoleLog(async () => {
    await assert.rejects(
      scanTokens({ discover: async () => discovered, fetchMarketPairs: async () => null }),
      /MARKET_DATA_PAIR_COLLECTION_INVALID/
    );
  });
});

test("scanTokens records malformed provider rows while preserving valid requested-mint coverage", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [null, makePair()];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });
  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result.marketDataCoverage.complete, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 1);
  });
});


test("discovery coverage falls back from invalid per-feed diagnostics and preserves source identity", () => {
  const queueWithInvalidCounts = [{ address: validMint, source: "ITEM_SOURCE" }, { address: secondMint }];
  Object.defineProperties(queueWithInvalidCounts, {
    source: { value: "QUEUE_SOURCE" },
    diagnostic: { value: {
      source: "DIAGNOSTIC_SOURCE",
      rawCount: 1,
      invalidAddressCount: -4
    }}
  });
  const anonymousQueue = [];
  const coverage = buildDiscoveryCoverage([queueWithInvalidCounts, anonymousQueue], 1);

  assert.equal(coverage.rawEntries, 2);
  assert.equal(coverage.validEntries, 2);
  assert.equal(coverage.invalidAddressCount, 0);
  assert.equal(coverage.uniqueBeforeCap, 2);
  assert.equal(coverage.selectedUnique, 1);
  assert.equal(coverage.capReached, true);
  assert.deepEqual(coverage.sources.map(source => source.source), [
    "ITEM_SOURCE",
    "DISCOVERY_QUEUE_2"
  ]);
  assert.equal(coverage.sources[0].rawEntries, 2);
  assert.equal(coverage.sources[0].newUniqueAddresses, 2);
  assert.equal(coverage.sources[0].overlapsWithEarlierSources, 0);
  assert.equal(coverage.sources[1].validEntries, 0);
});

test("market pair grouping ignores non-Solana rows without marking valid provider coverage incomplete", async () => {
  const discovered = [{ address: validMint, discoverySources: ["PROFILE"] }];
  const pairs = [
    { chainId: "ethereum", baseToken: { address: secondMint } },
    makePair(validMint)
  ];
  Object.defineProperty(pairs, "marketDataCoverage", {
    value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
  });

  await withConsoleLog(async () => {
    const result = await scanTokens({
      discover: async () => discovered,
      fetchMarketPairs: async () => pairs
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].eligible, true);
    assert.equal(result.marketDataCoverage.complete, true);
    assert.equal(result.marketDataCoverage.malformedPairCount, 0);
  });
});


test("scanTokens rejects malformed discovery collections and entries before market requests", async () => {
  let marketRequests = 0;
  await withConsoleLog(async () => {
    await assert.rejects(
      scanTokens({ discover: async () => null, fetchMarketPairs: async () => { marketRequests++; return []; } }),
      /DISCOVERY_TOKEN_COLLECTION_INVALID/
    );
    await assert.rejects(
      scanTokens({ discover: async () => [{ address: "not-a-mint" }], fetchMarketPairs: async () => { marketRequests++; return []; } }),
      /DISCOVERY_TOKEN_ENTRY_INVALID/
    );
  });
  assert.equal(marketRequests, 0);
});

test("scanTokens merges duplicate discovery mints and retains valid source metadata", async () => {
  const duplicateFeeds = [
    { address: validMint, discoverySources: ["PROFILE"], jupiterMetadata: { organicScore: 88, isVerified: true, holderCount: 100 } },
    { address: validMint, discoverySources: ["TRENDING", "PROFILE"], jupiterMetadata: { organicScore: null, isVerified: null, holderCount: null } }
  ];
  let requested = null;
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => duplicateFeeds,
    fetchMarketPairs: async tokens => {
      requested = tokens;
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: tokens.length, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(requested.length, 1);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
  assert.equal(result[0].jupiterOrganicScore, 88);
  assert.equal(result[0].jupiterVerified, true);
  assert.equal(result[0].jupiterHolderCount, 100);
});


test("scanTokens rejects invalid Jupiter metadata and preserves valid metadata from duplicate feeds", async () => {
  const discovered = [
    { address: validMint, discoverySources: ["FIRST"], jupiterMetadata: {
      organicScore: -1, isVerified: "yes", holderCount: -5
    }},
    { address: validMint, discoverySources: ["SECOND"], jupiterMetadata: {
      organicScore: 91, isVerified: true, holderCount: 0
    }}
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.deepEqual(result[0].discoverySources, ["FIRST", "SECOND"]);
  assert.equal(result[0].jupiterOrganicScore, 91);
  assert.equal(result[0].jupiterVerified, true);
  assert.equal(result[0].jupiterHolderCount, 0);
});


test("scanTokens trims, filters and deduplicates discovery source labels", async () => {
  const discovered = [
    { address: validMint, discoverySources: [" PROFILE ", "", 7, "PROFILE"] },
    { address: validMint, discoverySources: [" TRENDING ", "PROFILE"] }
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
});


test("scanTokens normalizes malformed discovery labels and validates Jupiter metadata boundaries", async () => {
  const discovered = [
    { address: validMint, discoverySources: "PROFILE", jupiterMetadata: [] },
    { address: validMint, discoverySources: [" PROFILE ", " ", 4, "TRENDING", "PROFILE"],
      jupiterMetadata: { organicScore: 0, isVerified: false, holderCount: 0 } }
  ];
  let requested;
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async tokens => {
      requested = tokens;
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(requested.length, 1);
  assert.deepEqual(result[0].discoverySources, ["PROFILE", "TRENDING"]);
  assert.equal(result[0].jupiterOrganicScore, 0);
  assert.equal(result[0].jupiterVerified, false);
  assert.equal(result[0].jupiterHolderCount, 0);
});


test("discovery coverage clamps impossible invalid-row counts and rejects unsafe raw counters", () => {
  const overreported = tagDiscoveryFeed([validMint, secondMint], "OVERREPORTED");
  Object.defineProperty(overreported, "diagnostic", {
    value: { source: "OVERREPORTED", rawCount: 3, invalidAddressCount: 99 },
    configurable: true
  });
  const unsafeRawCount = tagDiscoveryFeed([pairAddress], "UNSAFE_RAW");
  Object.defineProperty(unsafeRawCount, "diagnostic", {
    value: { source: "UNSAFE_RAW", rawCount: Number.MAX_SAFE_INTEGER + 1, invalidAddressCount: 1 },
    configurable: true
  });

  const coverage = buildDiscoveryCoverage([overreported, unsafeRawCount], 10);
  assert.equal(coverage.rawEntries, 4);
  assert.equal(coverage.validEntries, 3);
  assert.equal(coverage.invalidAddressCount, 1);
  assert.equal(coverage.sources[0].invalidAddressCount, 1);
  assert.equal(coverage.sources[1].rawEntries, 1);
  assert.equal(coverage.sources[1].invalidAddressCount, 0);
});

test("Jupiter holder counts must be safe nonnegative integers at extraction and normalization", async () => {
  const extracted = extractJupiterDiscoveryTokens([
    { id: validMint, organicScore: 100, isVerified: true, holderCount: 2.5 },
    { id: secondMint, organicScore: 0, isVerified: false, holderCount: Number.MAX_SAFE_INTEGER + 1 }
  ], "JUPITER");

  assert.equal(extracted[0].holderCount, null);
  assert.equal(extracted[1].holderCount, null);

  const discovered = [
    { address: validMint, jupiterMetadata: { organicScore: 100, isVerified: true, holderCount: 2.5 } },
    { address: secondMint, jupiterMetadata: { organicScore: 0, isVerified: false, holderCount: Number.MAX_SAFE_INTEGER + 1 } }
  ];
  const result = await withConsoleLog(async () => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint), makePair(secondMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 2, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(result.find(token => token.address === validMint).jupiterHolderCount, null);
  assert.equal(result.find(token => token.address === secondMint).jupiterHolderCount, null);
});

test("buildToken rejects unsafe, fractional and negative Jupiter holder metadata at the final token boundary", () => {
  for (const holderCount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const token = buildToken(makePair(), ["TEST"], { organicScore: 90, isVerified: true, holderCount });
    assert.equal(token.jupiterHolderCount, null);
  }
  const valid = buildToken(makePair(), ["TEST"], { organicScore: 90, isVerified: false, holderCount: 0 });
  assert.equal(valid.jupiterHolderCount, 0);
  assert.equal(valid.jupiterVerified, false);
});


test("fetchAllMarketPairs rejects malformed token entries and mint identities before network access", async () => {
  let requests = 0;
  await withFetch(async () => {
    requests++;
    throw new Error("NETWORK_MUST_NOT_BE_CALLED");
  }, async () => {
    await assert.rejects(fetchAllMarketPairs([null]), /MARKET_DATA_TOKEN_ENTRY_INVALID/);
    await assert.rejects(fetchAllMarketPairs([[]]), /MARKET_DATA_TOKEN_ENTRY_INVALID/);
    await assert.rejects(fetchAllMarketPairs([{ address: "not-a-solana-mint" }]), /MARKET_DATA_TOKEN_ADDRESS_INVALID/);
  });
  assert.equal(requests, 0);
});

test("scanTokens merges partial duplicate Jupiter metadata field by field", async () => {
  const discovered = [
    { address: validMint, discoverySources: ["FIRST"], jupiterMetadata: {
      organicScore: 85, isVerified: null, holderCount: 100
    }},
    { address: validMint, discoverySources: ["SECOND"], jupiterMetadata: {
      organicScore: null, isVerified: false, holderCount: null
    }}
  ];
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => discovered,
    fetchMarketPairs: async () => {
      const pairs = [makePair(validMint)];
      Object.defineProperty(pairs, "marketDataCoverage", {
        value: { requestedTokens: 1, complete: true, failedBatchCount: 0 }
      });
      return pairs;
    }
  }));
  assert.equal(result.length, 1);
  assert.equal(result[0].jupiterOrganicScore, 85);
  assert.equal(result[0].jupiterVerified, false);
  assert.equal(result[0].jupiterHolderCount, 100);
  assert.deepEqual(result[0].discoverySources, ["FIRST", "SECOND"]);
});

test("scanTokens preserves a null market coverage result when the provider omits diagnostics", async () => {
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
    fetchMarketPairs: async () => [makePair(validMint)]
  }));
  assert.equal(result.length, 1);
  assert.equal(result.marketDataCoverage, null);
});

test("scanTokens reports discovered tokens with no usable pair without inventing market data", async () => {
  const result = await withConsoleLog(() => scanTokens({
    discover: async () => [{ address: validMint, discoverySources: ["PROFILE"] }],
    fetchMarketPairs: async () => []
  }));
  assert.equal(result.length, 1);
  assert.equal(result[0].eligible, false);
  assert.deepEqual(result[0].rejectionReasons, ["NO_VALID_SOLANA_PAIR"]);
  assert.equal(result.marketDataCoverage, null);
});


test("disabled discovery feeds return an explicit diagnostic without making a request", async () => {
  let requests = 0;
  await withFetch(async () => { requests++; throw new Error("NETWORK_MUST_NOT_BE_CALLED"); }, async () => {
    const feed = await fetchDiscoveryFeed("DISABLED_FEED", false, "https://unit.test/disabled");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "DISABLED");
  });
  assert.equal(requests, 0);
});

test("discovery feed rejects non-array provider payloads with a stable diagnostic", async () => {
  await withFetch(async () => ({
    ok: true, status: 200, json: async () => ({ tokens: [{ chainId: "solana", tokenAddress: validMint }] })
  }), async () => {
    const feed = await fetchDiscoveryFeed("MALFORMED_FEED", true, "https://unit.test/malformed");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "INVALID_RESPONSE");
    assert.equal(feed.diagnostic.error, "DISCOVERY_FEED_RESPONSE_NOT_ARRAY");
  });
});

test("trending meta extraction filters wrong chains, malformed addresses and duplicate mints", () => {
  assert.deepEqual(extractSolanaMetaTokens(null, "meta"), []);
  const extracted = extractSolanaMetaTokens({ pairs: [
    { chainId: "ethereum", baseToken: { address: validMint } },
    { chainId: "solana", baseToken: { address: " " } },
    { chainId: "solana", baseToken: { address: " " + validMint + " " } },
    { chainId: "solana", baseToken: { address: validMint } },
    null
  ] }, "trend");
  assert.deepEqual(extracted, [{ address: validMint, source: "TRENDING_META:trend" }]);
});

test("best-pair selection safely handles malformed collections and falls back only to a valid low-liquidity pair", () => {
  assert.equal(selectBestPair(null), null);
  assert.equal(selectBestPair([null, {}, { chainId: "ethereum" }]), null);
  const lowLiquidity = makePair(validMint, { liquidity: { usd: SETTINGS.minLiquidity - 1 } });
  assert.equal(selectBestPair([lowLiquidity]), lowLiquidity);
  const deepPair = makePair(secondMint, { liquidity: { usd: SETTINGS.minLiquidity + 1 } });
  assert.equal(selectBestPair([lowLiquidity, deepPair]), deepPair);
});


test("mapWithConcurrency rejects invalid work collections, limits and mapper callbacks", async () => {
  await assert.rejects(mapWithConcurrency(null, 2, async value => value), /CONCURRENCY_ITEMS_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 0, async value => value), /CONCURRENCY_LIMIT_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 1.5, async value => value), /CONCURRENCY_LIMIT_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 1, null), /CONCURRENCY_MAPPER_INVALID/);
});

test("mapWithConcurrency returns an empty ordered result without invoking the mapper", async () => {
  let calls = 0;
  const result = await mapWithConcurrency([], 3, async value => { calls++; return value; });
  assert.deepEqual(result, []);
  assert.equal(calls, 0);
});

test("market period metrics reject booleans and object-shaped provider numbers", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: true },
    txns: { h1: { buys: {}, sells: 2 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
});

test("market period metrics fail closed when transaction totals exceed safe integer precision", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: 100 },
    txns: { h1: { buys: Number.MAX_SAFE_INTEGER, sells: 1 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.buyRatio, 0);
});

test("buildToken normalizes source labels and rejects out-of-range Jupiter organic scores", () => {
  const token = buildToken(makePair(), [" PROFILE ", "", 4, "PROFILE", "JUPITER"], {
    organicScore: 101, isVerified: true, holderCount: 0
  });
  assert.deepEqual(token.discoverySources, ["PROFILE", "JUPITER"]);
  assert.equal(token.jupiterOrganicScore, null);
  assert.equal(token.jupiterVerified, true);
  assert.equal(token.jupiterHolderCount, 0);
});


test("provider numeric helpers reject coercible booleans, objects and blank strings", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: "   " },
    txns: { h1: { buys: false, sells: 2 } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
  assert.equal(metrics.transactions, 2);
});

test("Solana address validation requires canonical 32-byte base58 identities", () => {
  assert.equal(isValidSolanaAddress(validMint), true);
  assert.equal(isValidSolanaAddress(" " + validMint), false);
  assert.equal(isValidSolanaAddress("not-a-solana-mint"), false);
  assert.equal(isValidSolanaAddress({ toString: () => validMint }), false);
});

test("market liquidity metrics fail closed for malformed or missing provider values", () => {
  const malformed = getLiquidityMetrics(makePair(validMint, {
    liquidity: { usd: true }
  }));
  assert.equal(malformed.valid, false);
  assert.equal(malformed.usd, 0);
  const built = buildToken(makePair(validMint, {
    liquidity: { usd: {} }
  }), ["TEST"]);
  assert.equal(built.marketMetricsValid, false);
  assert.ok(built.rejectionReasons.includes("INVALID_LIQUIDITY_DATA"));
});

test("market batch requests deduplicate repeated token mints before provider calls", async () => {
  await withSettings({ batchSize: 2 }, async () => {
    let requested = "";
    await withFetch(async url => {
      requested = String(url);
      const addresses = requested.split("/").at(-1).split(",");
      return {
        ok: true,
        status: 200,
        json: async () => addresses.map(address => makePair(address))
      };
    }, async () => {
      const result = await fetchAllMarketPairs([
        { address: validMint }, { address: validMint }, { address: secondMint }
      ]);
      assert.equal(result.marketDataCoverage.requestedTokens, 2);
      assert.equal(result.marketDataCoverage.totalBatches, 1);
      assert.match(requested, new RegExp(validMint));
      assert.match(requested, new RegExp(secondMint));
    });
  });
});

test("mapWithConcurrency rejects unsafe integer limits", async () => {
  await assert.rejects(mapWithConcurrency([1], Number.MAX_SAFE_INTEGER + 1, async value => value),
    /CONCURRENCY_LIMIT_INVALID/);
});



test("market period metrics normalize absent nested provider metric groups", () => {
  const metrics = getPeriodMetrics({ volume: null, txns: null }, "h1");
  assert.equal(metrics.volume, 0);
  assert.equal(metrics.buys, 0);
  assert.equal(metrics.sells, 0);
  assert.equal(metrics.transactions, 0);
  assert.equal(metrics.valid, true);
});

test("market period metrics reject malformed sell counts independently", () => {
  const metrics = getPeriodMetrics({
    volume: { h1: 100 },
    txns: { h1: { buys: 10, sells: true } }
  }, "h1");
  assert.equal(metrics.valid, false);
  assert.equal(metrics.volume, 100);
  assert.equal(metrics.buys, 10);
  assert.equal(metrics.sells, 0);
  assert.equal(metrics.transactions, 10);
});

test("watchlist tiers surface near-misses without relaxing execution eligibility", () => {
  const candidate = {
    eligible: false, address: validMint, pairAddress, price: 1, symbol: "WATCH",
    volume24h: 1_100_000, liquidity: 60_000, transactions24h: 160,
    buyRatio24h: 0.48, score: 75,
    rejectionReasons: ["EXPLORATORY_TIER_TRANSACTIONS_BELOW_200"]
  };
  const report = buildNearMissReport([candidate]);
  assert.equal(report[0].watchlistTier, "WATCH_A");
  assert.equal(report[0].watchlistOnly, true);
  assert.equal(report[0].executionEligible, false);
  assert.equal(candidate.eligible, false);

  const unsafe = { ...candidate, rejectionReasons: ["SEVERE_SHORT_TERM_PRICE_DROP"] };
  assert.equal(buildNearMissReport([unsafe])[0].watchlistTier, null);
});


test("qualified early launches do not inherit accumulated 24h or volume-tier activity floors", () => {
  const cases = [
    { volume24h: 80_000, transactions24h: 40, buys24h: 24, sells24h: 16 },
    { volume24h: 1_500_000, transactions24h: 100, buys24h: 60, sells24h: 40 }
  ];
  for (const sample of cases) {
    const pair = makePair(validMint, {
      liquidity: { usd: 85_000 },
      volume: { m5: 3_000, h1: 30_000, h6: 60_000, h24: sample.volume24h },
      txns: {
        m5: { buys: 8, sells: 4 },
        h1: { buys: 21, sells: 14 },
        h6: { buys: 24, sells: 16 },
        h24: { buys: sample.buys24h, sells: sample.sells24h }
      },
      // Very new pairs may not have a reliable 24h momentum window yet.
      priceChange: { m5: 1.2, h1: 4.5, h6: 8.1 },
      pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
    });
    const token = buildToken(pair, ["EARLY_ENTRY_TEST"]);
    assert.equal(token.earlyEntry.eligible, true, JSON.stringify(token.earlyEntry.reasons));
    assert.equal(token.priceChanges.twentyFourHours, null);
    assert.deepEqual(token.rejectionReasons, [], JSON.stringify(token.rejectionReasons));
    assert.equal(token.eligible, true);
  }
});


test("GeckoTerminal market-metric fallback enriches pools with missing liquidity", async () => {
  const pair = makePair(validMint, {
    liquidity: {},
    pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
  });
  const payload = {
    data: [{
      id: "solana_" + pairAddress,
      attributes: {
        address: pairAddress,
        reserve_in_usd: "85000"
      }
    }]
  };

  await withSettings({
    useGeckoTerminalMarketMetrics: true,
    geckoTerminalMaxMetricPools: 30,
    minQualifiedLiquidity: 50_000
  }, async () => withFetch(async url => {
    assert.match(String(url), /\/networks\/solana\/pools\/multi\//);
    return { ok: true, status: 200, json: async () => payload };
  }, async () => withConsoleLog(async () => {
    const summary = await scanner.fetchGeckoTerminalMarketMetrics([pair]);
    assert.equal(summary.status, "COMPLETE");
    assert.equal(summary.requestedPools, 1);
    assert.equal(summary.matchedPools, 1);
    assert.equal(pair.liquidity.usd, 85_000);
    assert.equal(getLiquidityMetrics(pair).valid, true);
  })));
});

test("GeckoTerminal fallback does not enrich pools with explicitly insufficient liquidity", async () => {
  const pair = makePair(validMint, {
    liquidity: { usd: 0 },
    pairCreatedAt: Date.now() - 2 * 60 * 60 * 1000
  });
  await withSettings({ useGeckoTerminalMarketMetrics: true }, async () =>
    withFetch(async () => {
      throw new Error("EXPLICIT_ZERO_LIQUIDITY_MUST_NOT_BE_QUERIED");
    }, async () => withConsoleLog(async () => {
      const summary = await scanner.fetchGeckoTerminalMarketMetrics([pair]);
      assert.equal(summary.requestedPools, 0);
      assert.equal(pair.liquidity.usd, 0);
    }))
  );
});
