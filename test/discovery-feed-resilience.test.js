"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SETTINGS } = require("../scanner");

test("discovery feed returns a disabled diagnostic without making a request", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async () => { calls++; throw new Error("must not fetch"); };
    const feed = await fetchDiscoveryFeed("DISABLED_FEED", false, "https://example.invalid");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "DISABLED");
    assert.equal(feed.diagnostic.source, "DISABLED_FEED");
    assert.equal(calls, 0);
  } finally {
    global.fetch = oldFetch;
  }
});

test("discovery feed accepts only nonblank Solana token addresses and records its source", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { chainId: "solana", tokenAddress: " mint-valid " },
        { chainId: "ethereum", tokenAddress: "mint-eth" },
        { chainId: "solana", tokenAddress: "   " },
        { chainId: "solana", tokenAddress: 42 },
        null
      ]
    });
    const feed = await fetchDiscoveryFeed("PROFILE_FEED", true, "https://example.invalid/profiles");
    assert.deepEqual(feed, [{ address: "mint-valid", source: "PROFILE_FEED" }]);
    assert.equal(feed.diagnostic.status, "OK");
    assert.equal(feed.diagnostic.count, 1);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("discovery feed classifies a non-array provider payload as invalid", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ tokens: [] }) });
    const feed = await fetchDiscoveryFeed("MALFORMED_FEED", true, "https://example.invalid/malformed");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "INVALID_RESPONSE");
    assert.equal(feed.diagnostic.error, "DISCOVERY_FEED_RESPONSE_NOT_ARRAY");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("discovery feed isolates provider request failures and retains a bounded diagnostic", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => ({ ok: false, status: 503, headers: { get: () => null } });
    const feed = await fetchDiscoveryFeed("OUTAGE_FEED", true, "https://example.invalid/outage");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "FAILED");
    assert.equal(feed.diagnostic.source, "OUTAGE_FEED");
    assert.match(feed.diagnostic.error, /HTTP 503/);
    assert.ok(feed.diagnostic.error.length <= 180);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("trending meta discovery classifies malformed top-level payloads", async () => {
  const { fetchTrendingMetaFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ metas: [] }) });
    const feed = await fetchTrendingMetaFeed();
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "INVALID_RESPONSE");
    assert.equal(feed.diagnostic.error, "TRENDING_META_RESPONSE_NOT_ARRAY");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("trending meta discovery preserves successful detail data when a sibling detail request fails", async () => {
  const { fetchTrendingMetaFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async url => {
      if (url.endsWith("/metas/trending/v1")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ slug: "healthy-meta" }, { slug: "failed-meta" }, {}, null]
        };
      }
      if (url.endsWith("/metas/meta/v1/healthy-meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            pairs: [{ chainId: "solana", baseToken: { address: "mint-healthy" } }]
          })
        };
      }
      return { ok: false, status: 503, headers: { get: () => null } };
    };
    const feed = await fetchTrendingMetaFeed();
    assert.deepEqual(feed.map(item => item.address), ["mint-healthy"]);
    assert.equal(feed.diagnostic.status, "PARTIAL");
    assert.match(feed.diagnostic.error, /1 meta detail request/);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("search discovery classifies malformed provider payloads without fabricating tokens", async () => {
  const { fetchSearchDiscoveryFeeds } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldQueries = SETTINGS.searchDiscoveryQueries;
  try {
    SETTINGS.retryAttempts = 1;
    SETTINGS.searchDiscoveryQueries = ["focused-test-query"];
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ pairs: "not-an-array" })
    });
    const feeds = await fetchSearchDiscoveryFeeds();
    assert.equal(feeds.length, 1);
    assert.deepEqual(feeds[0], []);
    assert.equal(feeds[0].diagnostic.status, "INVALID_RESPONSE");
    assert.equal(feeds[0].diagnostic.error, "PAIR_SEARCH_RESPONSE_INVALID");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.searchDiscoveryQueries = oldQueries;
  }
});

test("discovery task runner converts fulfilled non-array results into invalid-response diagnostics", async () => {
  const { runDiscoveryTasks } = require("../scanner");
  const results = await runDiscoveryTasks([
    { source: "MALFORMED_TASK", run: async () => ({ tokens: [] }) }
  ]);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], []);
  assert.equal(results[0].diagnostic.status, "INVALID_RESPONSE");
  assert.equal(results[0].diagnostic.source, "MALFORMED_TASK");
  assert.equal(results[0].diagnostic.error, "DISCOVERY_TASK_RESPONSE_NOT_ARRAY");
});


test("fetchJSON retries a rate-limited discovery request and bypasses caches", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    SETTINGS.retryDelayMs = 0;
    global.fetch = async (_url, options) => {
      calls++;
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers["cache-control"], "no-cache");
      assert.equal(options.headers.pragma, "no-cache");
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: name => name === "retry-after" ? "0" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ healthy: true }) };
    };

    const payload = await fetchJSON("https://example.invalid/rate-limited");
    assert.deepEqual(payload, { healthy: true });
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});

test("fetchJSON does not retry permanent client errors", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 3;
    global.fetch = async () => {
      calls++;
      return { ok: false, status: 400, headers: { get: () => null } };
    };

    await assert.rejects(
      fetchJSON("https://example.invalid/bad-request"),
      error => error.message === "HTTP 400" && error.retryable === false
    );
    assert.equal(calls, 1);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});


test("Jupiter discovery reports disabled and missing-key states without network calls", async () => {
  const { fetchJupiterDiscoveryFeeds, JUPITER_DISCOVERY_ENDPOINTS } = require("../scanner");
  const oldEnabled = SETTINGS.useJupiterTokenDiscovery;
  const oldKey = process.env.JUPITER_API_KEY;
  const oldFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async () => { calls++; throw new Error("unexpected provider request"); };
    SETTINGS.useJupiterTokenDiscovery = false;
    const disabled = await fetchJupiterDiscoveryFeeds();
    assert.equal(disabled.length, JUPITER_DISCOVERY_ENDPOINTS.length);
    assert.ok(disabled.every(feed => feed.diagnostic.status === "DISABLED"));

    SETTINGS.useJupiterTokenDiscovery = true;
    delete process.env.JUPITER_API_KEY;
    const skipped = await fetchJupiterDiscoveryFeeds();
    assert.equal(skipped.length, JUPITER_DISCOVERY_ENDPOINTS.length);
    assert.ok(skipped.every(feed => feed.diagnostic.status === "SKIPPED_NO_API_KEY"));
    assert.equal(calls, 0);
  } finally {
    SETTINGS.useJupiterTokenDiscovery = oldEnabled;
    if (oldKey === undefined) delete process.env.JUPITER_API_KEY;
    else process.env.JUPITER_API_KEY = oldKey;
    global.fetch = oldFetch;
  }
});

test("fetchJSON honors HTTP-date Retry-After values while bounding the delay", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  const oldNow = Date.now;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    SETTINGS.retryDelayMs = 0;
    Date.now = () => Date.parse("2026-01-01T00:00:00.000Z");
    global.fetch = async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          headers: { get: name => name === "retry-after" ? "Thu, 01 Jan 2026 00:00:02 GMT" : null }
        };
      }
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/date-retry"), { recovered: true });
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
    Date.now = oldNow;
  }
});

test("fetchJSON propagates exhausted retryable failures and rejects malformed retry-after hints safely", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldDelay = SETTINGS.retryDelayMs;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    SETTINGS.retryDelayMs = 0;
    global.fetch = async () => {
      calls++;
      return {
        ok: false, status: 503,
        headers: { get: name => name === "retry-after" ? "not-a-date-or-number" : null }
      };
    };
    await assert.rejects(fetchJSON("https://example.invalid/exhausted"), /HTTP 503/);
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.retryDelayMs = oldDelay;
  }
});

test("fetchDiscoveryFeed retains a bounded failure diagnostic for non-Error throws", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => { throw "provider threw a string"; };
    const feed = await fetchDiscoveryFeed("THROWN_VALUE_FEED", true, "https://example.invalid/string-error");
    assert.equal(feed.diagnostic.status, "FAILED");
    assert.equal(feed.diagnostic.error, "provider threw a string");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});


test("discovery diagnostics normalize numeric throws and fetchJSON safely handles null rejection", async () => {
  const { runDiscoveryTasks, fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  try {
    const results = await runDiscoveryTasks([
      { source: "NUMERIC_FAILURE", run: async () => { throw 42; } }
    ]);
    assert.equal(results[0].diagnostic.status, "FAILED");
    assert.equal(results[0].diagnostic.error, "42");

    SETTINGS.retryAttempts = 1;
    global.fetch = async () => { throw null; };
    let rejected = false;
    try {
      await fetchJSON("https://example.invalid/null-rejection");
    } catch (error) {
      rejected = true;
      assert.equal(error, null);
    }
    assert.equal(rejected, true);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});


test("fetchJSON does not retry a non-retryable client error", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 4;
    global.fetch = async () => {
      calls++;
      return { ok: false, status: 400, headers: { get: () => null }, text: async () => "bad request" };
    };
    await assert.rejects(fetchJSON("https://example.invalid/client-error"), /HTTP 400/);
    assert.equal(calls, 1);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("fetchJSON accepts a zero-second numeric Retry-After and retries once", async () => {
  const { fetchJSON } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 2;
    global.fetch = async () => {
      calls++;
      if (calls === 1) return {
        ok: false, status: 429,
        headers: { get: name => name === "retry-after" ? "0" : null }
      };
      return { ok: true, status: 200, json: async () => ({ recovered: true }) };
    };
    assert.deepEqual(await fetchJSON("https://example.invalid/zero-retry"), { recovered: true });
    assert.equal(calls, 2);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});

test("discovery task runner rejects malformed task lists and records invalid task results", async () => {
  const { runDiscoveryTasks } = require("../scanner");
  await assert.rejects(runDiscoveryTasks(null), /DISCOVERY_TASK_LIST_INVALID/);
  const results = await runDiscoveryTasks([
    { source: "INVALID_RESULT", run: async () => ({ tokens: [] }) },
    { source: "VALID_RESULT", run: async () => [{ address: "valid" }] }
  ]);
  assert.equal(results[0].diagnostic.status, "INVALID_RESPONSE");
  assert.equal(results[1].length, 1);
  assert.equal(results[1][0].address, "valid");
});


test("discovery diagnostics survive provider errors with hostile message accessors", async () => {
  const { fetchDiscoveryFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const hostileError = new Proxy({}, {
    get(_target, property) {
      if (property === "message" || property === "retryable") {
        throw new Error("hostile provider error accessor");
      }
      return undefined;
    }
  });
  try {
    SETTINGS.retryAttempts = 1;
    global.fetch = async () => { throw hostileError; };
    const feed = await fetchDiscoveryFeed("HOSTILE_ERROR_FEED", true, "https://example.invalid/hostile");
    assert.deepEqual(feed, []);
    assert.equal(feed.diagnostic.status, "FAILED");
    assert.equal(feed.diagnostic.error, "hostile provider error accessor");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
  }
});


test("provider error normalization uses a safe fallback for empty fallback text and hostile accessors", () => {
  const { getErrorMessage } = require("../scanner");
  assert.equal(getErrorMessage(null, "CUSTOM_FALLBACK"), "CUSTOM_FALLBACK");
  assert.equal(getErrorMessage("  provider unavailable  "), "  provider unavailable  ");
  const hostile = new Proxy({}, {
    get(_target, property) {
      if (property === "message") throw new Error("message getter failed");
      return undefined;
    }
  });
  assert.equal(getErrorMessage(hostile, ""), "UNKNOWN_PROVIDER_ERROR");
  assert.equal(getErrorMessage(hostile, "CUSTOM_FALLBACK"), "CUSTOM_FALLBACK");
});


test("provider error normalization covers native errors, non-string messages, and falsy values", () => {
  const { getErrorMessage } = require("../scanner");
  assert.equal(getErrorMessage(new Error("provider timeout")), "provider timeout");
  assert.equal(getErrorMessage({ message: 42 }), "[object Object]");
  assert.equal(getErrorMessage(0), "0");
  assert.equal(getErrorMessage({ message: "" }, "PROVIDER_FALLBACK"), "PROVIDER_FALLBACK");
  assert.equal(getErrorMessage({ message: "x".repeat(220) }).length, 180);
});


test("DexPaprika new-pool discovery leaves 24h transaction eligibility to the scanner", async () => {
  const { fetchDexPaprikaNewPoolFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldPages = SETTINGS.dexPaprikaMaxPages;
  let requestedUrl = "";
  try {
    SETTINGS.retryAttempts = 1;
    SETTINGS.dexPaprikaMaxPages = 1;
    global.fetch = async url => {
      requestedUrl = String(url);
      return {
        ok: true, status: 200,
        json: async () => ({
          results: [{
            chain: "solana",
            tokens: [
              { chain: "solana", id: "11111111111111111111111111111111" },
              { chain: "ethereum", id: "0x0000000000000000000000000000000000000001" }
            ]
          }]
        })
      };
    };
    const feed = await fetchDexPaprikaNewPoolFeed();
    assert.match(requestedUrl, /created_after=-24h/);
    assert.match(requestedUrl, /liquidity_usd_min=50000/);
    assert.doesNotMatch(requestedUrl, /txns_24h_min/);
    assert.equal(feed.length, 1);
    assert.equal(feed[0].source, "DEXPAPRIKA_NEW_POOLS");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.dexPaprikaMaxPages = oldPages;
  }
});

test("GeckoTerminal new-pool discovery paginates and preserves unique Solana mints", async () => {
  const { fetchGeckoTerminalNewPoolFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldPages = SETTINGS.geckoTerminalMaxPages;
  const oldPageDelay = SETTINGS.geckoTerminalPageDelayMs;
  const requested = [];
  const makePool = address => ({
    relationships: {
      base_token: { data: { id: "solana_" + address } },
      quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } }
    }
  });
  try {
    SETTINGS.retryAttempts = 1;
    SETTINGS.geckoTerminalMaxPages = 3;
    SETTINGS.geckoTerminalPageDelayMs = 0;
    global.fetch = async url => {
      requested.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get("page"));
      return {
        ok: true, status: 200,
        json: async () => ({
          data: page === 1
            ? [makePool("11111111111111111111111111111111")]
            : page === 2
              ? [makePool("11111111111111111111111111111112")]
              : []
        })
      };
    };
    const feed = await fetchGeckoTerminalNewPoolFeed();
    assert.deepEqual(requested.map(url => Number(new URL(url).searchParams.get("page"))), [1, 2, 3]);
    assert.deepEqual(feed.map(item => item.address), [
      "11111111111111111111111111111111",
      "11111111111111111111111111111112"
    ]);
    assert.equal(feed.diagnostic.status, "OK");
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.geckoTerminalMaxPages = oldPages;
    SETTINGS.geckoTerminalPageDelayMs = oldPageDelay;
    SETTINGS.geckoTerminalPageDelayMs = 0;
  }
});

test("GeckoTerminal retains first-page discoveries when a later page fails", async () => {
  const { fetchGeckoTerminalNewPoolFeed } = require("../scanner");
  const oldFetch = global.fetch;
  const oldAttempts = SETTINGS.retryAttempts;
  const oldPages = SETTINGS.geckoTerminalMaxPages;
  const oldPageDelay = SETTINGS.geckoTerminalPageDelayMs;
  try {
    SETTINGS.retryAttempts = 1;
    SETTINGS.geckoTerminalMaxPages = 2;
    SETTINGS.geckoTerminalPageDelayMs = 0;
    global.fetch = async url => {
      const page = Number(new URL(String(url)).searchParams.get("page"));
      if (page === 2) return { ok: false, status: 503, headers: { get: () => null } };
      return {
        ok: true, status: 200,
        json: async () => ({
          data: [{
            relationships: {
              base_token: { data: { id: "solana_11111111111111111111111111111111" } },
              quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } }
            }
          }]
        })
      };
    };
    const feed = await fetchGeckoTerminalNewPoolFeed();
    assert.equal(feed.length, 1);
    assert.equal(feed.diagnostic.status, "PARTIAL");
    assert.match(feed.diagnostic.error, /HTTP 503/);
  } finally {
    global.fetch = oldFetch;
    SETTINGS.retryAttempts = oldAttempts;
    SETTINGS.geckoTerminalMaxPages = oldPages;
    SETTINGS.geckoTerminalPageDelayMs = oldPageDelay;
    SETTINGS.geckoTerminalPageDelayMs = 0;
  }
});


test("DexPaprika keyless discovery never sends a cursor and reports pagination limits", async () => {
  const { fetchDexPaprikaNewPoolFeed } = require("../scanner");
  const oldFetch = global.fetch, oldAttempts = SETTINGS.retryAttempts, oldPages = SETTINGS.dexPaprikaMaxPages;
  const oldKey = process.env.DEXPAPRIKA_API_KEY;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 1; SETTINGS.dexPaprikaMaxPages = 8; delete process.env.DEXPAPRIKA_API_KEY;
    global.fetch = async url => {
      calls++; assert.doesNotMatch(String(url), /cursor=/);
      return { ok: true, status: 200, json: async () => ({ results: [], has_next_page: true, next_cursor: "opaque" }) };
    };
    const feed = await fetchDexPaprikaNewPoolFeed();
    assert.equal(calls, 1);
    assert.equal(feed.diagnostic.paginationLimitedByCredentials, true);
    assert.equal(feed.diagnostic.credentialMode, "KEYLESS");
    assert.equal(feed.diagnostic.pagesFetched, 1);
  } finally {
    global.fetch = oldFetch; SETTINGS.retryAttempts = oldAttempts; SETTINGS.dexPaprikaMaxPages = oldPages;
    if (oldKey === undefined) delete process.env.DEXPAPRIKA_API_KEY; else process.env.DEXPAPRIKA_API_KEY = oldKey;
  }
});

test("DexPaprika keyed discovery sends the bare Authorization key and caps pagination at five pages", async () => {
  const { fetchDexPaprikaNewPoolFeed } = require("../scanner");
  const oldFetch = global.fetch, oldAttempts = SETTINGS.retryAttempts, oldPages = SETTINGS.dexPaprikaMaxPages;
  const oldKey = process.env.DEXPAPRIKA_API_KEY;
  let calls = 0;
  try {
    SETTINGS.retryAttempts = 1; SETTINGS.dexPaprikaMaxPages = 8; process.env.DEXPAPRIKA_API_KEY = "api_test_key";
    global.fetch = async (_url, options) => {
      calls++; assert.equal(options.headers.Authorization, "api_test_key");
      return { ok: true, status: 200, json: async () => ({ results: [], has_next_page: true, next_cursor: "cursor-" + calls }) };
    };
    const feed = await fetchDexPaprikaNewPoolFeed();
    assert.equal(calls, 5); assert.equal(feed.diagnostic.pagesFetched, 5);
    assert.equal(feed.diagnostic.pageLimit, 5); assert.equal(feed.diagnostic.credentialMode, "KEY_CONFIGURED");
  } finally {
    global.fetch = oldFetch; SETTINGS.retryAttempts = oldAttempts; SETTINGS.dexPaprikaMaxPages = oldPages;
    if (oldKey === undefined) delete process.env.DEXPAPRIKA_API_KEY; else process.env.DEXPAPRIKA_API_KEY = oldKey;
  }
});

test("GeckoTerminal discovery defaults to conservative public API pacing", () => {
  assert.ok(SETTINGS.geckoTerminalPageDelayMs >= 6_000);
});
