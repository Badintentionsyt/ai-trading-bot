"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAdvancedIntelligenceProvider, pearsonCorrelation, extractWalletEvidence } =
  require("../advanced-intelligence-provider");

test("Pearson correlation requires sufficient finite aligned observations", () => {
  assert.equal(pearsonCorrelation([1, 2, 3, 4, 5, 6, 7, 8], [2, 4, 6, 8, 10, 12, 14, 16]), 1);
  assert.equal(pearsonCorrelation([1, 1, 1, 1, 1, 1, 1, 1], [1, 2, 3, 4, 5, 6, 7, 8]), null);
  assert.equal(pearsonCorrelation([1, 2, 3], [1, 2, 3]), null);
});

test("wallet graph edges require shared transaction fee-payer evidence", () => {
  const owners = new Map([["token-account-a", "holder-a"], ["token-account-b", "holder-b"]]);
  const result = extractWalletEvidence([{
    transaction: { signatures: ["signature-1"], message: { accountKeys: [
      "shared-funder", "token-account-a", "token-account-b"
    ] } },
    blockTime: 1_800_000_000,
    meta: { preTokenBalances: [], postTokenBalances: [] }
}], owners, 1_800_000_000_000);
  assert.deepEqual(result.wallets.map(item => item.address).sort(), ["holder-a", "holder-b"]);
  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0].type, "SHARED_FUNDER");
  assert.equal(result.edges[0].evidence, "COMMON_TRANSACTION_FEE_PAYER");
});

test("provider reports disabled integrations honestly without network calls", async () => {
  let calls = 0;
  const provider = createAdvancedIntelligenceProvider({
    enabled: false,
    fetchImpl: async () => { calls++; throw new Error("unexpected request"); }
  });
  const result = await provider.collect({ candidates: [{ address: "mint", pairAddress: "pool" }] });
  assert.equal(result.providerHealth.status, "DISABLED");
  assert.equal(result.providerHealth.providers.solanaRpc.status, "DISABLED");
  assert.equal(result.providerHealth.providers.geckoTerminal.status, "DISABLED");
  assert.equal(calls, 0);
});

test("provider calculates correlation only from timestamp-aligned GeckoTerminal hourly candles", async () => {
  const calls = [];
  const candles = Array.from({ length: 16 }, (_, index) => {
    const close = 1 + index * 0.07 + (index % 3) * 0.01;
    return [1_800_000_000 + index * 3600, close, close, close, close, 1000];
  }).reverse();
  const fetchImpl = async url => {
    calls.push(url);
    return { ok: true, json: async () => ({ data: { attributes: { ohlcv_list: candles } } }) };
  };
  const provider = createAdvancedIntelligenceProvider({ enabled: true, rpcUrl: null, fetchImpl,
    now: () => 1_800_060_000_000 });
  const result = await provider.collect({ candidates: [
    { address: "mint-a", symbol: "AAA", pairAddress: "pool-a" },
    { address: "mint-b", symbol: "BBB", pairAddress: "pool-b" }
  ] });
  assert.equal(calls.length, 2);
  assert.equal(result.correlationPairs.length, 1);
  assert.equal(result.correlationPairs[0].source, "GECKOTERMINAL_OHLCV");
  assert.equal(result.correlationPairs[0].sampleCount, 15);
  assert.ok(result.correlationPairs[0].correlation > 0.99);
  assert.equal(result.providerHealth.providers.geckoTerminal.status, "AVAILABLE");
});
