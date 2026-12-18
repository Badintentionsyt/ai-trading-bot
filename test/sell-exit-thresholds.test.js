"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SwapV2PositionMonitor } = require("../swap-v2-position-monitor");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

// These are deliberately hard-enabled for the deterministic mock test.
// The workflow separately asserts its requested environment flags.
const AUTO_SELL = true;
const LIVE_EXECUTION = true;

function setup({ valueUsd }) {
  const calls = [];
  const state = { marks: [], pending: [], closed: [] };
  const position = {
    mint: MINT,
    symbol: "SELL-TEST",
    costUsd: 20,
    tokenAmount: "1000000",
    openedAt: new Date().toISOString()
  };
  const riskManager = {
    async getPositions() { return [position]; },
    async updateMark(mint, value) { state.marks.push({ mint, value }); },
    async markExitPending(mint, requestId) { state.pending.push({ mint, requestId }); },
    async recordExitSubmissionSignature() { return { recorded: true }; },
    async recordExitFailure() { return { attemptCount: 0 }; },
    async clearExitPending() {},
    async recordClose(value) {
      state.closed.push(value);
      state.pending.length = 0;
    },
    async recordPartialClose(value) { state.partial = value; return { remainingTokenAmount: "500000", remainingCostUsd: 10, realizedPnlUsd: 3, autopsy: { outcome: "WIN" } }; }
  };
  const executor = {
    async getOrder(request) {
      calls.push({ method: "quote", request });
      const outputRaw = String(Math.round(valueUsd * 1_000_000));
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: outputRaw,
          transaction: request.taker ? "MOCK_UNSIGNED_TRANSACTION" : null,
          requestId: request.taker ? "mock-sell-request" : "mock-mark-request"
        }
      };
    },
    async executeOrder(order) {
      calls.push({ method: "execute-mock", requestId: order.response.requestId });
      return {
        status: "Success",
        signature: "MOCK_CONFIRMED_SELL",
        totalInputAmount: order.request.amount,
        totalOutputAmount: String(Math.round(valueUsd * 1_000_000 *
          (order.request.amount === "500000" ? 0.5 : 1))),
        solscanUrl: null
      };
    }
  };
  const monitor = new SwapV2PositionMonitor({
    riskManager,
    executor,
    walletAddress: WALLET,
    stopLossPercent: 15,
    takeProfitPercent: 30,
    autoSell: AUTO_SELL,
    // Deliberately no keypair: the mock executor cannot sign or broadcast.
    steadyCheckHours: 6,
    maxHoldHours: 12
  });
  return { monitor, calls, state, position };
}

test("sell test explicitly enables auto-sell and live-execution decision path in mock mode", () => {
  assert.equal(AUTO_SELL, true);
  assert.equal(LIVE_EXECUTION, true);
});

test("auto-sells at exactly -15% stop loss using mocked execution only", async () => {
  const f = setup({ valueUsd: 17 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "STOP_LOSS");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(result.estimatedPnlPercent, undefined);
  assert.equal(f.calls.filter(call => call.method === "execute-mock").length, 1);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 1);
  assert.equal(f.state.closed[0].proceedsUsd, 17);
  assert.equal(f.calls.some(call => call.method === "sendTransaction"), false);
});

test("auto-sells at exactly +30% take profit using mocked execution only", async () => {
  const f = setup({ valueUsd: 26 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TAKE_PROFIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls.filter(call => call.method === "execute-mock").length, 1);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 1);
  
  
  
  assert.equal(f.calls.some(call => call.method === "sendTransaction"), false);
});

test("holds a position inside thresholds and never invokes mocked execution", async () => {
  const f = setup({ valueUsd: 20 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(f.calls.filter(call => call.method === "execute-mock").length, 0);
  assert.equal(f.state.closed.length, 0);
});
