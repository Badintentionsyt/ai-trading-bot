"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PositionMonitor, fetchSolUsdPrice } = require("../position-monitor");
const { SOL_MINT } = require("../trade-coordinator");

function setup({ outAmount = "85000000", solUsdPrice = 100 } = {}) {
  const positions = [{
    mint: "ExampleMint111111111111111111111111111111",
    symbol: "TEST",
    costUsd: 20,
    tokenAmount: "1000000"
  }];
  const marks = [];
  const riskManager = {
    async getPositions() { return positions; },
    async updateMark(mint, value) {
      marks.push({ mint, value });
      return { dailyLossUsd: 3, tradingHalted: false };
    }
  };
  const requests = [];
  const executor = {
    async getOrder(request) {
      requests.push(request);
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount,
          requestId: "read-only-quote",
          transaction: "not-submitted"
        }
      };
    }
  };
  const monitor = new PositionMonitor({
    riskManager,
    executor,
    walletAddress: "Wallet111111111111111111111111111111111",
    solUsdPriceProvider: async () => solUsdPrice
  });
  return { monitor, marks, requests };
}

test("marks position using a Jupiter reverse quote and SOL/USD price", async () => {
  const { monitor, marks, requests } = setup({ outAmount: "180000000", solUsdPrice: 100 });
  const result = await monitor.monitorAll();

  assert.equal(result.checked, 1);
  assert.equal(requests[0].inputMint, "ExampleMint111111111111111111111111111111");
  assert.equal(requests[0].outputMint, SOL_MINT);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].value, 18);
  assert.equal(result.results[0].signal, "HOLD");
  assert.equal(result.results[0].execution, "NOT_EXECUTED");
});

test("signals stop loss and take profit without submitting a sale", async () => {
  const stop = setup({ outAmount: "160000000", solUsdPrice: 100 });
  const stopResult = await stop.monitor.monitorAll();
  assert.equal(stopResult.results[0].signal, "STOP_LOSS");
  assert.equal(stopResult.results[0].execution, "NOT_EXECUTED");

  const take = setup({ outAmount: "270000000", solUsdPrice: 100 });
  const takeResult = await take.monitor.monitorAll();
  assert.equal(takeResult.results[0].signal, "TAKE_PROFIT");
  assert.equal(takeResult.results[0].execution, "NOT_EXECUTED");
});

test("fails closed on mismatched or invalid quote amounts", async () => {
  const { monitor } = setup();
  monitor.executor.getOrder = async request => ({
    request,
    response: { inputMint: request.inputMint, outputMint: request.outputMint,
      inAmount: "1", outAmount: "100000000" }
  });
  const result = await monitor.monitorAll();
  assert.equal(result.results[0].signal, "MARK_UNAVAILABLE");
  assert.match(result.results[0].error, /INPUT_MISMATCH/);
});

test("returns a clean result when no positions are open", async () => {
  const { monitor } = setup();
  monitor.riskManager.getPositions = async () => [];
  const result = await monitor.monitorAll();
  assert.equal(result.checked, 0);
  assert.deepEqual(result.results, []);
});

test("selects the deepest wrapped-SOL USD market for the free SOL price", async () => {
  const price = await fetchSolUsdPrice({
    fetchImpl: async url => {
      assert.match(url, /So11111111111111111111111111111111111111112/);
      return {
        ok: true,
        async json() {
          return {
            pairs: [
              {
                chainId: "solana",
                baseToken: { address: SOL_MINT },
                priceUsd: "99",
                liquidity: { usd: 1000 }
              },
              {
                chainId: "solana",
                baseToken: { address: SOL_MINT },
                priceUsd: "100",
                liquidity: { usd: 5000 }
              },
              {
                chainId: "ethereum",
                baseToken: { address: SOL_MINT },
                priceUsd: "999",
                liquidity: { usd: 999999 }
              }
            ]
          };
        }
      };
    }
  });
  assert.equal(price, 100);
});


test("SOL price provider rejects malformed and oversized provider payloads", async () => {
  await assert.rejects(fetchSolUsdPrice({ fetchImpl: async () => ({ ok: true, json: async () => ({ pairs: {} }) }) }),
    /PAYLOAD_INVALID/);
  await assert.rejects(fetchSolUsdPrice({ maxPairs: 1, fetchImpl: async () => ({
    ok: true, json: async () => ({ pairs: [{}, {}] })
  }) }), /PAYLOAD_INVALID/);
});

test("SOL price provider rejects non-finite, zero, and thin-liquidity markets", async () => {
  await assert.rejects(fetchSolUsdPrice({ fetchImpl: async () => ({
    ok: true, json: async () => ({ pairs: [
      { chainId: "solana", baseToken: { address: SOL_MINT }, priceUsd: "NaN", liquidity: { usd: 50_000 } },
      { chainId: "solana", baseToken: { address: SOL_MINT }, priceUsd: "100", liquidity: { usd: 999 } }
    ] })
  }) }), /NOT_FOUND/);
});

test("SOL price provider rejects invalid response envelopes and status codes", async () => {
  await assert.rejects(fetchSolUsdPrice({ fetchImpl: async () => ({}) }), /RESPONSE_INVALID/);
  await assert.rejects(fetchSolUsdPrice({ fetchImpl: async () => ({ ok: false, status: 429 }) }), /HTTP_429/);
});

test("SOL price provider validates timeout, liquidity, and pair bounds", () => {
  assert.rejects(fetchSolUsdPrice({ requestTimeoutMs: 0 }), /OPTIONS_INVALID/);
  assert.rejects(fetchSolUsdPrice({ minimumLiquidityUsd: -1 }), /OPTIONS_INVALID/);
  assert.rejects(fetchSolUsdPrice({ maxPairs: 0 }), /OPTIONS_INVALID/);
});

test("SOL price provider aborts timed-out requests and clears its timer", async () => {
  let timeoutCallback, cleared = false, signal;
  const pending = fetchSolUsdPrice({
    requestTimeoutMs: 100,
    setTimeoutImpl: callback => { timeoutCallback = callback; return 1; },
    clearTimeoutImpl: id => { cleared = id === 1; },
    fetchImpl: async (_url, options) => {
      signal = options.signal;
      return new Promise((resolve, reject) => signal.addEventListener("abort",
        () => reject(new Error("request aborted")), { once: true }));
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  timeoutCallback();
  await assert.rejects(pending, /aborted/);
  assert.equal(signal.aborted, true);
  assert.equal(cleared, true);
});


test("position monitor rejects quotes bound to a different mint, output asset, or wallet", async () => {
  const cases = [
    quote => { quote.request.inputMint = "OtherMint"; },
    quote => { quote.request.outputMint = "OtherAsset"; },
    quote => { quote.request.taker = "OtherWallet"; },
    quote => { quote.response.outputMint = "OtherAsset"; }
  ];
  for (const mutate of cases) {
    const { monitor } = setup();
    monitor.executor.getOrder = async request => {
      const quote = { request: { ...request }, response: {
        inputMint: request.inputMint, outputMint: request.outputMint,
        inAmount: request.amount, outAmount: "85000000"
      } };
      mutate(quote);
      return quote;
    };
    const result = await monitor.monitorAll();
    assert.equal(result.results[0].signal, "MARK_UNAVAILABLE");
    assert.match(result.results[0].error, /MISMATCH/);
  }
});

test("position monitor rejects malformed quote envelopes and invalid position cost", async () => {
  const { monitor } = setup();
  monitor.executor.getOrder = async () => ({ response: {} });
  let result = await monitor.monitorAll();
  assert.equal(result.results[0].signal, "MARK_UNAVAILABLE");
  assert.match(result.results[0].error, /ENVELOPE_INVALID/);
  monitor.riskManager.getPositions = async () => [{ mint: "ExampleMint111111111111111111111111111111", tokenAmount: "1", costUsd: 0 }];
  result = await monitor.monitorAll();
  assert.equal(result.results[0].signal, "MARK_UNAVAILABLE");
  assert.match(result.results[0].error, /POSITION_INVALID/);
});


test("position monitor redacts provider URLs from mark failures", async () => {
  const { monitor } = setup();
  monitor.executor.getOrder = async () => { throw new Error("quote failed https://jupiter.example.test/order"); };
  const result = await monitor.monitorAll();
  assert.equal(result.results[0].signal, "MARK_UNAVAILABLE");
  assert.doesNotMatch(result.results[0].error, /jupiter\.example\.test/);
  assert.match(result.results[0].error, /\[URL\]/);
});
