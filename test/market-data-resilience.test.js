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

test("GeckoTerminal market fallback fills only missing short-window metrics for the exact pool", async () => {
  const candidate = {
    ...pair(mintA),
    pairCreatedAt: null,
    volume: { h24: 900_000 },
    txns: { h24: { buys: 600, sells: 300 } },
    priceChange: { h24: 12 }
  };
  await withSettings({ retryAttempts: 1, useGeckoTerminalMarketMetrics: true }, async () => {
    await withFetch(async (url, options) => {
      assert.equal(String(url),
        "https://api.geckoterminal.com/api/v2/networks/solana/pools/multi/" + pairAddress);
      assert.equal(options.headers.accept, "application/json;version=20230203");
      const poolCreatedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      return response({ data: [{
        id: "solana_" + pairAddress,
        attributes: {
          address: pairAddress,
          pool_created_at: poolCreatedAt,
          reserve_in_usd: "120000",
          volume_usd: { m5: "5000", h1: "30000", h6: "90000", h24: "1000000" },
          transactions: {
            m5: { buys: 12, sells: 3 },
            h1: { buys: 40, sells: 10 },
            h6: { buys: 90, sells: 30 },
            h24: { buys: 700, sells: 300 }
          },
          price_change_percentage: { m5: "1.2", h1: "4.5", h6: "8", h24: "15" }
        }
      }] });
    }, async () => {
      const result = await scanner.fetchGeckoTerminalMarketMetrics([candidate]);
      assert.equal(result.status, "COMPLETE");
      assert.equal(result.requestedPools, 1);
      assert.equal(result.matchedPools, 1);
      assert.ok(result.fieldsFilled >= 13);
      assert.equal(candidate.volume.m5, 5000);
      assert.equal(candidate.volume.h1, 30000);
      assert.equal(candidate.volume.h24, 900000);
      assert.equal(candidate.txns.m5.buys, 12);
      assert.equal(candidate.priceChange.m5, 1.2);
      assert.equal(candidate.priceChange.h24, 12);
      assert.equal(Date.parse(poolCreatedAt), candidate.pairCreatedAt);
      const built = scanner.buildToken(candidate, ["GECKOTERMINAL_NEW_POOLS"]);
      assert.equal(scanner.evaluateEarlyEntry(built).eligible, true);
    });
  });
});

test("GeckoTerminal market fallback never overwrites populated fields or accepts another pool's data", async () => {
  const candidate = {
    ...pair(mintA),
    pairCreatedAt: null,
    volume: { m5: 777 },
    priceChange: { h1: -3 }
  };
  const result = scanner.mergeGeckoTerminalPoolMetrics(candidate, {
    id: "solana_" + bs58.encode(Buffer.alloc(32, 99)),
    attributes: {
      address: bs58.encode(Buffer.alloc(32, 99)),
      volume_usd: { m5: "9999", h1: "20000" },
      price_change_percentage: { h1: "5" }
    }
  });
  assert.equal(result, 0);
  assert.equal(candidate.volume.m5, 777);
  assert.equal(candidate.priceChange.h1, -3);
  assert.equal(candidate.volume.h1, undefined);
});

test("GeckoTerminal market fallback is bounded to 30 fresh or unknown-age liquid pools", async () => {
  const candidates = Array.from({ length: 35 }, (_, index) => ({
    ...pair(bs58.encode(Buffer.alloc(32, index + 1))),
    pairAddress: bs58.encode(Buffer.alloc(32, index + 60)),
    pairCreatedAt: null
  }));
  const old = {
    ...pair(bs58.encode(Buffer.alloc(32, 120))),
    pairAddress: bs58.encode(Buffer.alloc(32, 121)),
    pairCreatedAt: Date.now() - 36 * 60 * 60 * 1000
  };
  const lowLiquidity = {
    ...pair(bs58.encode(Buffer.alloc(32, 122))),
    pairAddress: bs58.encode(Buffer.alloc(32, 123)),
    liquidity: { usd: 49_999 },
    pairCreatedAt: null
  };
  await withSettings({ retryAttempts: 1, useGeckoTerminalMarketMetrics: true }, async () => {
    await withFetch(async url => {
      const addresses = String(url).split("/pools/multi/")[1].split(",");
      assert.equal(addresses.length, 30);
      return response({ data: [] });
    }, async () => {
      const result = await scanner.fetchGeckoTerminalMarketMetrics([...candidates, old, lowLiquidity]);
      assert.equal(result.requestedPools, 30);
      assert.equal(result.status, "NO_MATCHES");
    });
  });
});

test("GeckoTerminal market fallback fails closed without interrupting the scan", async () => {
  const candidate = { ...pair(mintA), pairCreatedAt: null };
  await withSettings({ retryAttempts: 1, useGeckoTerminalMarketMetrics: true }, async () => {
    await withFetch(async () => response({ error: "unavailable" }, 503), async () => {
      const result = await scanner.fetchGeckoTerminalMarketMetrics([candidate]);
      assert.equal(result.status, "FAILED");
      assert.equal(result.failed, true);
      assert.equal(candidate.volume, undefined);
    });
  });
});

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
