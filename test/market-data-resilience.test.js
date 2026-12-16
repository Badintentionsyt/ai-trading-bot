"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const bs58 = require("bs58");
const scanner = require("../scanner");
const { MarketMemory } = require("../market-memory");

const mintA = bs58.encode(Buffer.alloc(32, 21));
const mintB = bs58.encode(Buffer.alloc(32, 22));
const pairAddress = bs58.encode(Buffer.alloc(32, 23));

function withSettings(changes, run) {
  const previous = {};
  for (const [key, value] of Object.entries(changes)) {
    previous[key] = scanner.SETTINGS[key];
    scanner.SETTINGS[key] = value;
  }
  return Promise.resolve().then(run).finally(() => {
    for (const [key, value] of Object.entries(previous)) scanner.SETTINGS[key] = value;
  });
}

function withFetch(mock, run) {
  const previous = global.fetch;
  global.fetch = mock;
  return Promise.resolve().then(run).finally(() => { global.fetch = previous; });
}

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => payload
  };
}

function pair(address) {
  return {
    chainId: "solana",
    pairAddress,
    baseToken: { address },
    priceUsd: "1",
    liquidity: { usd: 100_000 }
  };
}

test("failed market batches receive one bounded recovery pass", async () => {
  await withSettings({
    retryAttempts: 1,
    batchSize: 30,
    batchRecoveryAttempts: 1,
    batchRecoveryDelayMs: 0,
    maxFallbackTokenLookups: 0
  }, async () => {
    let calls = 0;
    await withFetch(async url => {
      assert.match(String(url), /tokens\/v1\/solana/);
      calls++;
      return calls === 1 ? response({ error: "temporary" }, 503) : response([pair(mintA)]);
    }, async () => {
      const pairs = await scanner.fetchAllMarketPairs([{ address: mintA }]);
      assert.equal(calls, 2);
      assert.equal(pairs.length, 1);
      assert.equal(pairs.marketDataCoverage.failedBatchCount, 0);
      assert.equal(pairs.marketDataCoverage.recoveredBatchCount, 1);
      assert.equal(pairs.marketDataCoverage.complete, true);
    });
  });
});

test("malformed pair rows are isolated and do not suppress fallback recovery", async () => {
  await withSettings({
    retryAttempts: 1,
    batchSize: 30,
    batchRecoveryAttempts: 0,
    maxFallbackTokenLookups: 1,
    fallbackLookupConcurrency: 1
  }, async () => {
    const requested = [];
    await withFetch(async url => {
      if (String(url).includes("/tokens/v1/")) {
        return response([{
          chainId: "solana",
          baseToken: { address: mintA },
          pairAddress: "malformed-pair-address",
          priceUsd: "0.5"
        }]);
      }
      requested.push(String(url));
      return response([]);
    }, async () => {
      const pairs = await scanner.fetchAllMarketPairs([{ address: mintA }]);
      assert.equal(requested.length, 1);
      assert.match(requested[0], new RegExp(mintA));
      assert.equal(pairs.marketDataCoverage.fallbackRequested, 1);
      assert.equal(pairs.marketDataCoverage.fallbackCheckedTokens, 1);
      assert.equal(pairs.marketDataCoverage.fallbackNoPairTokens, 1);
      assert.equal(pairs.marketDataCoverage.complete, true);
    });
  });
});

test("fallback no-pair accounting excludes malformed-price batch rows from matched tokens", async () => {
  await withSettings({
    retryAttempts: 1,
    batchSize: 30,
    batchRecoveryAttempts: 0,
    maxFallbackTokenLookups: 2,
    fallbackLookupConcurrency: 2
  }, async () => {
    await withFetch(async url => {
      if (String(url).includes("/tokens/v1/")) {
        return response([{
          ...pair(mintA),
          priceUsd: "not-a-price"
        }]);
      }
      if (String(url).includes("/token-pairs/v1/")) return response([]);
      throw new Error("UNEXPECTED_MARKET_ENDPOINT");
    }, async () => {
      const pairs = await scanner.fetchAllMarketPairs([{ address: mintA }, { address: mintB }]);
      const coverage = pairs.marketDataCoverage;
      assert.equal(coverage.fallbackRequested, 2);
      assert.equal(coverage.fallbackCheckedTokens, 2);
      assert.equal(coverage.fallbackResolvedTokens, 0);
      assert.equal(coverage.fallbackNoPairTokens, 2);
      assert.equal(coverage.matchedTokens, 0);
      assert.equal(coverage.noPairTokens, 2);
      assert.equal(coverage.unresolvedTokens, 0);
      assert.equal(coverage.fallbackAccountingConsistent, true);
      assert.equal(coverage.complete, true);
    });
  });
});

test("Jupiter price corroboration records large cross-provider divergence without inventing pair data", async () => {
  const candidate = { address: mintA, eligible: true, priceUsd: "1" };
  const result = await scanner.crossCheckJupiterPrices([candidate], {
    apiKey: "test-key",
    fetcher: async (url, headers) => {
      assert.match(url, /^https:\/\/api\.jup\.ag\/price\/v3\?ids=/);
      assert.equal(headers["x-api-key"], "test-key");
      return { [mintA]: { usdPrice: 0.5, blockId: 123 } };
    }
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(result.matched, 1);
  assert.equal(result.severeDivergence, 1);
  assert.equal(result.results[0].status, "SEVERE_DIVERGENCE");
  assert.equal(result.results[0].divergencePercent, 100);
  assert.equal(candidate.eligible, true);
});

test("Jupiter price corroboration reports omitted token prices as partial", async () => {
  const result = await scanner.crossCheckJupiterPrices([
    { address: mintA, eligible: true, price: "1" },
    { address: mintB, eligible: true, price: "2" }
  ], {
    apiKey: "test-key",
    fetcher: async () => ({ [mintA]: { usdPrice: 1, blockId: 124 } })
  });
  assert.equal(result.status, "PARTIAL");
  assert.equal(result.matched, 1);
  assert.equal(result.missing, 1);
  assert.equal(result.results[1].status, "NO_REFERENCE_PRICE");
});

test("Jupiter price corroboration skips cleanly when no API key is configured", async () => {
  const result = await scanner.crossCheckJupiterPrices([
    { address: mintA, eligible: true, priceUsd: "1" }
  ], { apiKey: "" });
  assert.equal(result.status, "SKIPPED_NO_API_KEY");
  assert.equal(result.requested, 1);
  assert.deepEqual(result.results, []);
});

test("fallback ranking prioritizes verified/high-signal tokens and rotates to avoid starvation", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-fallback-priority-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const memory = new MarketMemory(path.join(directory, "memory.json"));
  const low = { address: mintA, discoverySources: ["PAIR_SEARCH"], jupiterMetadata: null };
  const high = {
    address: mintB,
    discoverySources: ["JUPITER_TOPTRADED", "JUPITER_RECENT"],
    jupiterMetadata: { isVerified: true, organicScore: 90, holderCount: 25_000 }
  };
  const middle = {
    address: pairAddress,
    discoverySources: ["JUPITER_RECENT"],
    jupiterMetadata: { isVerified: false, organicScore: 20, holderCount: 1_000 }
  };

  assert.deepEqual(await memory.selectFallbackTokens([low, high, middle], 1), [high]);
  assert.deepEqual(await memory.selectFallbackTokens([low, high, middle], 1), [middle]);
  assert.deepEqual(await memory.selectFallbackTokens([low, high, middle], 1), [low]);
});
