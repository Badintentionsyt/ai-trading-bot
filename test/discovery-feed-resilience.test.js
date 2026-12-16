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
