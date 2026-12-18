"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDexScreenerMarketDataProvider } = require("../realtime-market-data");

test("market data provider selects the deepest Solana pair and caches liquidity", async () => {
  let calls = 0, now = 1000;
  const provider = createDexScreenerMarketDataProvider({
    now: () => now,
    fetchImpl: async url => {
      calls++;
      assert.match(url, /TOKEN/);
      return { ok: true, async json() { return { pairs: [
        { chainId: "ethereum", baseToken: { address: "TOKEN" }, liquidity: { usd: 1_000_000 } },
        { chainId: "solana", baseToken: { address: "TOKEN", symbol: "TKN" }, pairAddress: "pool-a", liquidity: { usd: 20_000 } },
        { chainId: "solana", baseToken: { address: "TOKEN", symbol: "TKN" }, pairAddress: "pool-b", liquidity: { usd: 40_000 } }
      ] }; } };
    }
  });
  const first = await provider("TOKEN");
  const second = await provider("TOKEN");
  assert.equal(first.liquidityUsd, 40_000);
  assert.equal(first.pairAddress, "pool-b");
  assert.equal(second, first);
  assert.equal(calls, 1);
  now += 15_001;
  await provider("TOKEN");
  assert.equal(calls, 2);
});

test("market data provider fails closed when no Solana liquidity pair exists", async () => {
  const provider = createDexScreenerMarketDataProvider({
    fetchImpl: async () => ({ ok: true, async json() { return { pairs: [] }; } })
  });
  await assert.rejects(provider("TOKEN"), /REALTIME_MARKET_LIQUIDITY_UNAVAILABLE/);
});
