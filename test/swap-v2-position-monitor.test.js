"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SwapV2PositionMonitor } = require("../swap-v2-position-monitor");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function setup({ quoteValue = "17000000", executeError } = {}) {
  const calls = [];
  const state = { marks: [], pending: [], cleared: [], closed: [] };
  const position = { mint: MINT, symbol: "TEST", costUsd: 20, tokenAmount: "1000000" };
  const riskManager = {
    async getPositions() { return [position]; },
    async updateMark(mint, value) { state.marks.push({ mint, value }); },
    async markExitPending(mint, requestId) { state.pending.push({ mint, requestId }); },
    async clearExitPending(mint, requestId) { state.cleared.push({ mint, requestId }); },
    async recordClose(value) { state.closed.push(value); }
  };
  const executor = {
    async getOrder(request) {
      calls.push(request);
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: quoteValue,
          transaction: request.taker ? "signed-order-placeholder" : null,
          requestId: request.taker ? "sell-request-1" : "quote-only"
        }
      };
    },
    async executeOrder(order) {
      if (executeError) throw executeError;
      return { status: "Success", signature: "sell-signature", totalOutputAmount: "16800000" };
    }
  };
  const monitor = new SwapV2PositionMonitor({
    riskManager, executor, walletAddress: WALLET, autoSell: true,
    confirmation: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK"
  });
  return { monitor, position, calls, state };
}

test("automatically sells a position when the Swap V2 quote reaches the stop-loss threshold", async () => {
  const f = setup();
  const result = await f.monitor.monitorAll();
  assert.equal(result.results[0].signal, "STOP_LOSS");
  assert.equal(result.results[0].execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].taker, undefined);
  assert.equal(f.calls[1].taker, WALLET);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.closed[0].proceedsUsd, 16.8);
  assert.equal(f.state.closed[0].orderId, "sell-signature");
});

test("locks an ambiguous sell and does not automatically retry it", async () => {
  const f = setup({ executeError: new Error("network timeout") });
  const first = await f.monitor.checkPosition(f.position);
  assert.equal(first.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(f.state.pending.length, 1);
  const before = f.calls.length;
  const second = await f.monitor.checkPosition({
    ...f.position,
    exitPending: { requestId: "sell-request-1", createdAt: new Date().toISOString() }
  });
  assert.equal(second.execution, "HELD_NO_RETRY");
  assert.equal(f.calls.length, before);
});

test("clears an exit lock only when Jupiter explicitly confirms the sell failed", async () => {
  const error = new Error("Jupiter confirmed failure");
  error.code = "JUPITER_EXECUTION_FAILED";
  error.definitive = true;
  const f = setup({ executeError: error });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_CONFIRMED_FAILED");
  assert.equal(f.state.cleared.length, 1);
  assert.equal(f.state.closed.length, 0);
});

test("automatically sells a position when the Swap V2 quote reaches the take-profit threshold", async () => {
  const f = setup({ quoteValue: "27000000" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TAKE_PROFIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
});
