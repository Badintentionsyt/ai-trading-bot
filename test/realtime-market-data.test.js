"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDexScreenerMarketDataProvider } = require("../realtime-market-data");

test("market data provider rejects non-finite or backwards observation clocks", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  const payload = { pairs: [
    { chainId: "solana", baseToken: { address: mint, symbol: "SOL" },
      liquidity: { usd: 25_000 }, pairAddress: "pool" }
  ] };
  for (const clock of [
    [1000, NaN],
    [1000, Infinity],
    [1000, 999]
  ]) {
    let index = 0;
    const provider = createDexScreenerMarketDataProvider({
      now: () => clock[Math.min(index++, clock.length - 1)],
      fetchImpl: async () => ({ ok: true, async json() { return payload; } })
    });
    await assert.rejects(provider(mint), /REALTIME_MARKET_CLOCK_INVALID/);
  }
});

test("market data provider rejects request durations beyond its timeout budget", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  let now = 1000;
  const provider = createDexScreenerMarketDataProvider({
    now: () => now,
    requestTimeoutMs: 100,
    fetchImpl: async () => {
      now = 5_000;
      return { ok: true, async json() { return { pairs: [
        { chainId: "solana", baseToken: { address: mint, symbol: "SOL" },
          liquidity: { usd: 25_000 }, pairAddress: "pool" }
      ] }; } };
    }
  });
  await assert.rejects(provider(mint), /REQUEST_DURATION_INVALID/);
});

test("market data provider rejects boolean and empty-string liquidity values", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  for (const usd of [true, false, "", "   ", null]) {
    const provider = createDexScreenerMarketDataProvider({
      fetchImpl: async () => ({ ok: true, async json() { return { pairs: [
        { chainId: "solana", baseToken: { address: mint, symbol: "SOL" },
          liquidity: { usd }, pairAddress: "pool" }
      ] }; } })
    });
    await assert.rejects(provider(mint), /LIQUIDITY_UNAVAILABLE/);
  }
});

test("market data provider selects the deepest Solana pair and caches liquidity", async () => {
  let calls = 0, now = 1000;
  const provider = createDexScreenerMarketDataProvider({
    now: () => now,
    fetchImpl: async url => {
      calls++;
      assert.match(url, /So111/);
      return { ok: true, async json() { return { pairs: [
        { chainId: "ethereum", baseToken: { address: "So11111111111111111111111111111111111111112" }, liquidity: { usd: 1_000_000 } },
        { chainId: "solana", baseToken: { address: "So11111111111111111111111111111111111111112", symbol: "TKN" }, pairAddress: "pool-a", liquidity: { usd: 20_000 } },
        { chainId: "solana", baseToken: { address: "So11111111111111111111111111111111111111112", symbol: "TKN" }, pairAddress: "pool-b", liquidity: { usd: 40_000 } }
      ] }; } };
    }
  });
  const first = await provider("So11111111111111111111111111111111111111112");
  const second = await provider("So11111111111111111111111111111111111111112");
  assert.equal(first.liquidityUsd, 40_000);
  assert.equal(first.pairAddress, "pool-b");
  assert.equal(second, first);
  assert.equal(calls, 1);
  now += 15_001;
  await provider("So11111111111111111111111111111111111111112");
  assert.equal(calls, 2);
});

test("market data provider fails closed when no Solana liquidity pair exists", async () => {
  const provider = createDexScreenerMarketDataProvider({
    fetchImpl: async () => ({ ok: true, async json() { return { pairs: [] }; } })
  });
  await assert.rejects(provider("So11111111111111111111111111111111111111112"), /REALTIME_MARKET_LIQUIDITY_UNAVAILABLE/);
});


test("market data provider coalesces concurrent lookups for one mint", async () => {
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const mint = "So11111111111111111111111111111111111111112";
  const provider = createDexScreenerMarketDataProvider({
    fetchImpl: async () => {
      calls++; await gate;
      return { ok: true, async json() { return { pairs: [
        { chainId: "solana", baseToken: { address: mint, symbol: "SOL" },
          liquidity: { usd: 25_000 }, pairAddress: "pool" }
      ] }; } };
    }
  });
  const first = provider(mint), second = provider(mint);
  assert.equal(calls, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(calls, 1);
  assert.equal(provider.status().metrics.counters.inflight_deduplications, 1);
});

test("market data provider validates mint and HTTPS endpoint", async () => {
  assert.throws(() => createDexScreenerMarketDataProvider({ baseUrl: "http://example.test" }),
    /BASE_URL_INVALID/);
  const provider = createDexScreenerMarketDataProvider();
  await assert.rejects(provider("not a mint"), /MINT_INVALID/);
});

test("market data provider opens its circuit after repeated provider failures", async () => {
  let calls = 0;
  const mint = "So11111111111111111111111111111111111111112";
  const provider = createDexScreenerMarketDataProvider({
    circuitFailureThreshold: 2,
    fetchImpl: async () => { calls++; return { ok: true, async json() { return { pairs: [] }; } }; }
  });
  await assert.rejects(provider(mint), /LIQUIDITY_UNAVAILABLE/);
  await assert.rejects(provider(mint), /LIQUIDITY_UNAVAILABLE/);
  await assert.rejects(provider(mint), /CIRCUIT_OPEN/);
  assert.equal(calls, 2);
  assert.equal(provider.status().circuit.state, "OPEN");
});

test("market data provider rejects malformed or oversized payload shapes", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  const provider = createDexScreenerMarketDataProvider({
    fetchImpl: async () => ({ ok: true, async json() { return { pairs: "not-an-array" }; } })
  });
  await assert.rejects(provider(mint), /PAYLOAD_INVALID/);
});

test("market data provider aborts requests at its configured timeout", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  const provider = createDexScreenerMarketDataProvider({
    requestTimeoutMs: 100,
    fetchImpl: async (_url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  await assert.rejects(provider(mint), /aborted/);
});


test("market data provider rejects short and non-base58 mint identifiers", async () => {
  const provider = createDexScreenerMarketDataProvider();
  await assert.rejects(provider("1234"), /MINT_INVALID/);
  await assert.rejects(provider("I".repeat(32)), /MINT_INVALID/);
});
