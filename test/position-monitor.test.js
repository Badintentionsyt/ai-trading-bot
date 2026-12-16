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
    response: { inAmount: "1", outAmount: "100000000" }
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
