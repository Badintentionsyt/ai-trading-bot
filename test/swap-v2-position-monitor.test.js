"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SwapV2PositionMonitor, quotePriceImpactPercent } = require("../swap-v2-position-monitor");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function setup({ quoteValue = "17000000", sellQuoteValue = quoteValue, executeError, forceExitAll = false, earlyLossExitPercent = 8, openedAt = new Date().toISOString(), timeExitReferenceValueUsd, timeExitReferenceAt } = {}) {
  const calls = [];
  const state = { marks: [], pending: [], cleared: [], closed: [], signatures: [] };
  const position = {
    mint: MINT, symbol: "TEST", costUsd: 20, tokenAmount: "1000000", openedAt,
    ...(timeExitReferenceValueUsd === undefined ? {} : { timeExitReferenceValueUsd }),
    ...(timeExitReferenceAt === undefined ? {} : { timeExitReferenceAt })
  };
  const riskManager = {
    async getPositions() { return [position]; },
    async updateMark(mint, value, reference) {
      state.marks.push({ mint, value });
      if (reference) {
        position.timeExitReferenceValueUsd = reference.valueUsd;
        position.timeExitReferenceAt = reference.at;
      }
    },
    async markExitPending(mint, requestId) { state.pending.push({ mint, requestId }); },
    async recordExitSubmissionSignature(mint, requestId, signature) {
      const existing = state.signatures.find(item =>
        item.mint === mint && item.requestId === requestId
      );
      if (existing && existing.signature !== signature) {
        throw new Error("EXIT_SIGNATURE_CONFLICT");
      }
      if (!existing) state.signatures.push({ mint, requestId, signature });
      return { recorded: true };
    },
    async recordExitFailure(value) {
      state.failures = state.failures || [];
      state.failures.push(value);
      return { attemptCount: 1, nextAttemptAt: new Date(Date.now() + 1000).toISOString() };
    },
    async clearExitPending(mint, requestId) { state.cleared.push({ mint, requestId }); },
    async recordClose(value) { state.closed.push(value); },
    async recordPartialClose(value) { state.partial = value; return { remainingTokenAmount: "500000", remainingCostUsd: 10, realizedPnlUsd: 3, autopsy: { outcome: "WIN" } }; }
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
          outAmount: request.taker ? sellQuoteValue : quoteValue,
          transaction: request.taker ? "signed-order-placeholder" : null,
          requestId: request.taker ? "sell-request-1" : "quote-only"
        }
      };
    },
    async executeOrder(order, options = {}) {
      const signature = executeError?.signature || "sell-signature";
      if (typeof options.onSigned === "function") {
        await options.onSigned({ signature, lastValidBlockHeight: null });
      }
      if (executeError) throw executeError;
      const partial = order.request.amount === "500000";
      return { status: "Success", signature, totalInputAmount: order.request.amount,
        totalOutputAmount: partial ? "8400000" : "16800000" };
    }
  };
  const monitor = new SwapV2PositionMonitor({
    riskManager, executor, walletAddress: WALLET, autoSell: true,
    confirmation: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK",
    earlyLossExitPercent,
    forceExitAll
  });
  return { monitor, position, calls, state };
}

test("rejects invalid cost basis and monitor clock before requesting executable quotes", async () => {
  const badCost = setup();
  badCost.position.costUsd = 0;
  await assert.rejects(badCost.monitor.checkPosition(badCost.position), /POSITION_COST_BASIS_INVALID/);
  assert.equal(badCost.calls.length, 0);

  const badClock = setup();
  await assert.rejects(badClock.monitor.checkPosition(badClock.position, Infinity),
    /POSITION_MONITOR_CLOCK_INVALID/);
  assert.equal(badClock.calls.length, 0);
});

test("parses Jupiter decimal price impact into percentage units defensively", () => {
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "0.025" }), 2.5);
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "0" }), 0);
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "-0.0029944135317174912" }), -0.299);
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "-1.0001" }), null);
  assert.equal(quotePriceImpactPercent({}), null);
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "1.5" }), null);
  assert.equal(quotePriceImpactPercent({ priceImpactPct: "not-a-number" }), null);
});

test("automatically sells a position when the Swap V2 quote reaches the hard stop-loss threshold", async () => {
  const f = setup({ quoteValue: "16000000" });
  const result = await f.monitor.monitorAll();
  assert.equal(result.results[0].signal, "STOP_LOSS");
  assert.equal(result.results[0].execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].taker, undefined);
  assert.equal(f.calls[1].taker, WALLET);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.closed[0].proceedsUsd, 16.8);
  assert.equal(f.state.closed[0].orderId, "sell-signature");
  assert.deepEqual(f.state.signatures, [{
    mint: MINT, requestId: "sell-request-1", signature: "sell-signature"
  }]);
});

test("automatically exits at the earlier 8 percent loss threshold before the 15 percent hard stop", async () => {
  const f = setup({ quoteValue: "18400000" });
  const result = await f.monitor.monitorAll();
  assert.equal(result.results[0].signal, "EARLY_LOSS_EXIT");
  assert.equal(result.results[0].execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.state.closed.length, 1);
});

test("blocks a confirmed-exit attempt when the signed sell quote returns effectively zero proceeds", async () => {
  const f = setup({ quoteValue: "17000000", sellQuoteValue: "49" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "STOP_LOSS");
  assert.equal(result.execution, "SELL_QUOTE_VALUE_BELOW_EXECUTION_FLOOR");
  assert.equal(result.attention, true);
  assert.equal(result.reconciliationRequired, true);
  assert.equal(result.estimatedSellValueUsd, 0.000049);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 0);
});

test("read-only wallet balance mismatch blocks quote and sell and reports raw amounts", async () => {
  const f = setup({ quoteValue: "16000000" });
  f.monitor.tokenBalanceProvider = async ({ walletAddress, mint }) => {
    assert.equal(walletAddress, WALLET);
    assert.equal(mint, MINT);
    return { raw: "900000", decimals: 6, readOnly: true };
  };
  const result = await f.monitor.monitorAll();
  assert.equal(result.results[0].signal, "MANUAL_WALLET_SALE_OR_BALANCE_CHANGE_DETECTED");
  assert.equal(result.results[0].execution, "HELD_NO_RETRY");
  assert.equal(result.results[0].reconciliationRequired, true);
  assert.equal(result.results[0].reconciliationStatus, "ONCHAIN_TRANSACTION_VERIFICATION_REQUIRED");
  assert.deepEqual(result.results[0].walletBalanceDiagnostics, {
    status: "LEDGER_SHORTFALL", recordedTokenAmount: "1000000", walletTokenAmount: "900000", differenceRaw: "100000", tokenDecimals: 6
  });
  assert.equal(result.results[0].estimatedRemainingTokenAmount, "900000");
  assert.equal(result.results[0].estimatedRemainingCostUsd, 18);
  assert.equal(result.results[0].ledgerUnchanged, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 0);
});

test("locks an ambiguous sell and does not automatically retry it", async () => {
  const f = setup({ executeError: new Error("network timeout") });
  const first = await f.monitor.checkPosition(f.position);
  assert.equal(first.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(f.state.pending.length, 1);
  assert.deepEqual(f.state.signatures, [{
    mint: MINT, requestId: "sell-request-1", signature: "sell-signature"
  }]);
  const before = f.calls.length;
  const second = await f.monitor.checkPosition({
    ...f.position,
    exitPending: { requestId: "sell-request-1", createdAt: new Date().toISOString() }
  });
  assert.equal(second.execution, "HELD_NO_RETRY");
  assert.equal(f.calls.length, before);
});

test("keeps sponsored sell reservations locked when submission outcome is ambiguous", async () => {
  const f = setup();
  f.monitor.executor.executeOrder = async (_order, options = {}) => {
    await options.onSigned({ signature: null, lastValidBlockHeight: 123 });
    const error = new Error("sponsored submission response timed out");
    error.code = "JUPITER_EXECUTION_OUTCOME_UNKNOWN";
    error.executionSubmitted = true;
    throw error;
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(f.state.closed.length, 0);
  assert.equal(f.state.pending.length, 1);
  assert.deepEqual(f.state.signatures, []);
});

test("supports sponsored sells whose final transaction signature arrives after submission", async () => {
  const f = setup();
  f.monitor.executor.executeOrder = async (_order, options = {}) => {
    await options.onSigned({ signature: null, lastValidBlockHeight: 123 });
    return {
      status: "Success",
      signature: "sponsored-final-transaction-signature",
      totalInputAmount: f.position.tokenAmount,
      totalOutputAmount: "16800000"
    };
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.state.closed.length, 1);
  assert.deepEqual(f.state.signatures, [{
    mint: MINT,
    requestId: "sell-request-1",
    signature: "sponsored-final-transaction-signature"
  }]);
});

test("holds a sell when Jupiter omits the signature for a submitted transaction", async () => {
  const f = setup();
  f.monitor.executor.executeOrder = async (_order, options = {}) => {
    await options.onSigned({ signature: "persisted-signed-signature", lastValidBlockHeight: 123 });
    return {
      status: "Success",
      totalInputAmount: f.position.tokenAmount,
      totalOutputAmount: "16800000"
    };
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(f.state.closed.length, 0);
  assert.deepEqual(f.state.signatures, [{
    mint: MINT,
    requestId: "sell-request-1",
    signature: "persisted-signed-signature"
  }]);
});

test("holds a sell when Jupiter's returned signature differs from the pre-persisted signed transaction", async () => {
  const f = setup();
  f.monitor.executor.executeOrder = async (_order, options = {}) => {
    await options.onSigned({ signature: "persisted-signed-signature", lastValidBlockHeight: 123 });
    return {
      status: "Success",
      signature: "different-returned-signature",
      totalInputAmount: f.position.tokenAmount,
      totalOutputAmount: "16800000"
    };
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(f.state.closed.length, 0);
  assert.deepEqual(f.state.signatures, [{
    mint: MINT,
    requestId: "sell-request-1",
    signature: "persisted-signed-signature"
  }]);
});

test("monitor report counts ambiguous submitted sells as unresolved exits", async () => {
  const f = setup({ executeError: new Error("network timeout") });
  const report = await f.monitor.monitorAll();
  assert.equal(report.results[0].execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(report.results[0].reconciliationRequired, true);
  assert.equal(report.unresolvedExits, 1);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.cleared.length, 0);
});

test("keeps a submitted Jupiter sell failure locked until chain reconciliation", async () => {
  const error = new Error("Jupiter reported a failed execution");
  error.code = "JUPITER_EXECUTION_FAILED";
  error.definitive = true;
  error.signature = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const f = setup({ executeError: error });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(result.requestId, "sell-request-1");
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.state.closed.length, 0);
  assert.deepEqual(f.state.signatures, [{
    mint: MINT, requestId: "sell-request-1",
    signature: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
  }]);
});

test("automatically sells and emits a take-profit alert at the executable 30 percent threshold", async () => {
  const f = setup({ quoteValue: "26000000" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TAKE_PROFIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls[1].amount, "1000000");
  assert.equal(f.state.closed.length, 1);
  assert.equal(result.takeProfitAlert.type, "TAKE_PROFIT_THRESHOLD_REACHED");
  assert.equal(result.takeProfitAlert.thresholdPercent, 30);
  assert.equal(result.takeProfitAlert.executableValueUsd, 26);
});

test("retries an ambiguous exit only after finalized expiry and unchanged wallet balance are proven", async () => {
  const f = setup();
  f.position.exitPending = {
    requestId: "old-request",
    createdAt: new Date(Date.now() - 60000).toISOString(),
    expectedInputAmount: "1000000",
    lastValidBlockHeight: 100
  };
  f.monitor.pendingExitReconciler = async ({ position, exitPending }) => {
    assert.equal(position.mint, MINT);
    assert.equal(exitPending.requestId, "old-request");
    return { status: "CONFIRMED_EXPIRED_NO_FILL", finalizedBlockHeight: 110 };
  };
  let balanceReads = 0;
  f.monitor.tokenBalanceProvider = async () => {
    balanceReads++;
    return { raw: balanceReads <= 2 ? f.position.tokenAmount : "0", decimals: 6 };
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(balanceReads, 3);
  assert.equal(f.state.cleared.length, 1);
  assert.equal(f.state.cleared[0].requestId, "old-request");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
});

test("does not retry an expired exit when its persisted reserved amount is missing or stale", async () => {
  const f = setup();
  f.position.exitPending = {
    requestId: "old-request",
    createdAt: new Date(Date.now() - 60000).toISOString(),
    expectedInputAmount: "999999",
    lastValidBlockHeight: 100
  };
  f.monitor.pendingExitReconciler = async () => ({ status: "CONFIRMED_EXPIRED_NO_FILL" });
  f.monitor.tokenBalanceProvider = async () => ({ raw: "1000000", decimals: 6 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "HELD_NO_RETRY");
  assert.equal(result.reconciliationStatus, "EXIT_RESERVED_INPUT_AMOUNT_MISMATCH");
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.calls.length, 0);
});

test("does not release an expired sell reservation without an independent wallet balance provider", async () => {
  const f = setup();
  f.position.exitPending = {
    requestId: "old-request",
    createdAt: new Date(Date.now() - 60000).toISOString(),
    expectedInputAmount: "1000000",
    lastValidBlockHeight: 100
  };
  f.monitor.pendingExitReconciler = async () => ({ status: "CONFIRMED_EXPIRED_NO_FILL" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "HELD_NO_RETRY");
  assert.equal(result.reconciliationStatus, "WALLET_BALANCE_PROVIDER_REQUIRED");
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.calls.length, 0);
});

test("does not release an expired sell reservation when wallet balance differs from the original position", async () => {
  const f = setup();
  f.position.exitPending = {
    requestId: "old-request",
    createdAt: new Date(Date.now() - 60000).toISOString(),
    expectedInputAmount: "1000000",
    lastValidBlockHeight: 100
  };
  f.monitor.pendingExitReconciler = async () => ({ status: "CONFIRMED_EXPIRED_NO_FILL" });
  f.monitor.tokenBalanceProvider = async () => ({ raw: "999999", decimals: 6 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "HELD_NO_RETRY");
  assert.equal(result.reconciliationStatus, "WALLET_BALANCE_MISMATCH");
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.calls.length, 0);
});

test("keeps ambiguous exits locked when chain expiry cannot be proven", async () => {
  const f = setup();
  f.position.exitPending = {
    requestId: "old-request",
    createdAt: new Date().toISOString(),
    expectedInputAmount: "1000000",
    lastValidBlockHeight: 100
  };
  f.monitor.pendingExitReconciler = async () => ({ status: "STILL_VALID_OR_UNFINALIZED" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "HELD_NO_RETRY");
  assert.equal(result.retryBlocked, true);
  assert.equal(f.calls.length, 0);
});

const SIX_HOURS = 6 * 60 * 60 * 1000;
const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const BASE_TIME = Date.parse("2026-12-15T00:00:00.000Z");

test("sells a red position after one hour when executable value moved no more than ten cents", async () => {
  const f = setup({
    quoteValue: "19750000",
    openedAt: new Date(BASE_TIME).toISOString(),
    timeExitReferenceValueUsd: 19.70,
    timeExitReferenceAt: new Date(BASE_TIME).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 60 * 60 * 1000);
  assert.equal(result.signal, "STAGNANT_LOSS_EXIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(result.steadyDriftUsd, 0.05);
});

test("does not stagnant-exit a green position even when value moved less than ten cents", async () => {
  const f = setup({
    quoteValue: "20050000",
    openedAt: new Date(BASE_TIME).toISOString(),
    timeExitReferenceValueUsd: 20,
    timeExitReferenceAt: new Date(BASE_TIME).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 60 * 60 * 1000);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(f.position.timeExitReferenceValueUsd, 20.05);
});

test("resets the one-hour reference when value moves more than ten cents", async () => {
  const f = setup({
    quoteValue: "19850000",
    openedAt: new Date(BASE_TIME).toISOString(),
    timeExitReferenceValueUsd: 19.70,
    timeExitReferenceAt: new Date(BASE_TIME).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 60 * 60 * 1000);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(result.steadyDriftUsd, 0.15);
  assert.equal(f.position.timeExitReferenceValueUsd, 19.85);
  assert.equal(f.position.timeExitReferenceAt, new Date(BASE_TIME + 60 * 60 * 1000).toISOString());
});

test("does not stagnant-exit a red position before it has been held one hour", async () => {
  const f = setup({
    quoteValue: "19750000",
    openedAt: new Date(BASE_TIME).toISOString(),
    timeExitReferenceValueUsd: 19.70,
    timeExitReferenceAt: new Date(BASE_TIME).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 59 * 60 * 1000);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
});

test("sells at twelve hours even when position is not steady", async () => {
  const f = setup({
    quoteValue: "22000000",
    openedAt: new Date(BASE_TIME).toISOString(),
    timeExitReferenceValueUsd: 20,
    timeExitReferenceAt: new Date(BASE_TIME).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + TWELVE_HOURS);
  assert.equal(result.signal, "MAX_HOLD_TIME");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
});

test("force-exit-all sells a position regardless of its current PnL signal", async () => {
  const f = setup({ quoteValue: "22000000", forceExitAll: true });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "MANUAL_EXIT_ALL");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.state.closed[0].proceedsUsd, 16.8);
});


test("does not close the full position when a confirmed sell consumes only part of its tokens", async () => {
  const f = setup();
  f.monitor.executor.executeOrder = async () => ({
    status: "Success",
    signature: "partial-sell-signature",
    totalInputAmount: "500000",
    totalOutputAmount: "8400000"
  });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.match(result.reason, /PARTIAL_INPUT_REQUIRES_RECONCILIATION/);
  assert.equal(f.state.closed.length, 0);
  assert.equal(f.state.pending.length, 1);
});


test("invalid or zero mark quotes never trigger a sell or mutate the position ledger", async () => {
  const f = setup({ quoteValue: "0" });
  const report = await f.monitor.monitorAll();
  assert.equal(report.results[0].signal, "MARK_UNAVAILABLE");
  assert.equal(report.results[0].execution, "NOT_EXECUTED");
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 0);
});


test("future-dated openedAt metadata fails closed without submitting a sell", async () => {
  const f = setup({
    quoteValue: "17000000",
    openedAt: new Date(BASE_TIME + 5 * 60 * 1000).toISOString()
  });
  await assert.rejects(
    f.monitor.checkPosition(f.position, BASE_TIME),
    /POSITION_TIME_METADATA_INVALID/
  );
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.state.closed.length, 0);
});


test("position monitor constructor rejects incomplete dependencies and unsafe threshold combinations", () => {
  const validRisk = {
    getPositions() {}, updateMark() {}, markExitPending() {},
    recordExitSubmissionSignature() {}, recordExitFailure() {}, clearExitPending() {},
    recordClose() {}, recordPartialClose() {}
  };
  const validExecutor = { getOrder() {}, executeOrder() {} };
  const base = { riskManager: validRisk, executor: validExecutor, walletAddress: WALLET };
  assert.throws(() => new SwapV2PositionMonitor({ ...base, riskManager: null }), /PERSISTENT_RISK_MANAGER_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({ ...base, riskManager: { ...validRisk, recordClose: null } }), /PERSISTENT_RISK_MANAGER_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({
    ...base, riskManager: { ...validRisk, recordExitSubmissionSignature: null }
  }), /PERSISTENT_RISK_MANAGER_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({
    ...base, riskManager: { ...validRisk, recordExitFailure: null }
  }), /PERSISTENT_RISK_MANAGER_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({ ...base, executor: null }), /JUPITER_SWAP_V2_EXECUTOR_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({
    ...base, executor: { getOrder() {} }, autoSell: true
  }), /JUPITER_SWAP_V2_EXECUTOR_REQUIRED/);
  assert.throws(() => new SwapV2PositionMonitor({ ...base, walletAddress: " " }), /EXPECTED_WALLET_REQUIRED/);
  for (const value of [0, -1, 100, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new SwapV2PositionMonitor({ ...base, stopLossPercent: value }), /EXIT_THRESHOLDS_INVALID/);
  }
  assert.throws(() => new SwapV2PositionMonitor({ ...base, takeProfitPercent: 0 }), /EXIT_THRESHOLDS_INVALID/);
  for (const settings of [
    { steadyCheckHours: 0 },
    { steadyCheckHours: Number.NaN },
    { steadyCheckHours: 6, maxHoldHours: 5 },
    { steadyCheckHours: 6, maxHoldHours: Number.POSITIVE_INFINITY },
    { steadyBandUsd: -0.01 },
    { steadyBandUsd: Number.NaN }
  ]) {
    assert.throws(() => new SwapV2PositionMonitor({ ...base, ...settings }), /TIME_EXIT_THRESHOLDS_INVALID/);
  }
  const monitor = new SwapV2PositionMonitor({
    ...base, executor: { getOrder() {} }, autoSell: false, forceExitAll: "true"
  });
  assert.equal(monitor.forceExitAll, false);
});

test("position monitor fails closed on malformed quote bindings and invalid position amounts", async () => {
  const f = setup();
  await assert.rejects(
    f.monitor.checkPosition({ ...f.position, tokenAmount: "1.5" }),
    /POSITION_TOKEN_AMOUNT_INVALID/
  );
  f.monitor.executor.getOrder = async request => ({
    request: { ...request, amount: "different-amount" },
    response: {
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      inAmount: request.amount,
      outAmount: "17000000",
      transaction: null
    }
  });
  await assert.rejects(f.monitor.checkPosition(f.position), /POSITION_MARK_QUOTE_MISMATCH/);
});


test("rejects sell quotes whose response mints do not match the requested pair", async () => {
  for (const field of ["inputMint", "outputMint"]) {
    const f = setup({ quoteValue: "16000000" });
    f.monitor.executor.getOrder = async request => ({
      request,
      response: {
        inputMint: field === "inputMint" && request.taker ? "WrongMint" : request.inputMint,
        outputMint: field === "outputMint" && request.taker ? "WrongMint" : request.outputMint,
        inAmount: request.amount,
        outAmount: "17000000",
        transaction: request.taker ? "unsigned-placeholder" : null,
        requestId: request.taker ? "sell-request-1" : "quote-only"
      }
    });
    await assert.rejects(f.monitor.checkPosition(f.position), /SWAP_V2_SELL_ORDER_MISMATCH/);
    assert.equal(f.state.pending.length, 0);
    assert.equal(f.state.closed.length, 0);
  }
});

test("does not submit a sell when the sell quote has a missing or malformed request ID", async () => {
  for (const requestId of [undefined, "", 7]) {
    const f = setup({ quoteValue: "16000000" });
    f.monitor.executor.getOrder = async request => ({
      request,
      response: {
        inputMint: request.inputMint,
        outputMint: request.outputMint,
        inAmount: request.amount,
        outAmount: "17000000",
        transaction: request.taker ? "unsigned-placeholder" : null,
        ...(requestId === undefined ? {} : { requestId })
      }
    });
    await assert.rejects(f.monitor.checkPosition(f.position), /SWAP_V2_SELL_ORDER_MISMATCH/);
    assert.equal(f.state.pending.length, 0);
    assert.equal(f.state.closed.length, 0);
  }
});

test("does not execute a sell when persisting the exit-pending reservation fails", async () => {
  const f = setup();
  let executeCalls = 0;
  f.monitor.executor.executeOrder = async () => {
    executeCalls += 1;
    throw new Error("must not execute");
  };
  f.monitor.riskManager.markExitPending = async () => {
    throw new Error("reservation persistence failed");
  };
  await assert.rejects(f.monitor.checkPosition(f.position), /reservation persistence failed/);
  assert.equal(executeCalls, 0);
  assert.equal(f.state.closed.length, 0);
});

test("keeps an ambiguous exit locked when ledger close persistence fails after a confirmed fill", async () => {
  const f = setup();
  f.monitor.riskManager.recordClose = async () => {
    throw new Error("close ledger write failed");
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_OUTCOME_UNKNOWN_HOLD");
  assert.equal(result.requestId, "sell-request-1");
  assert.match(result.reason, /close ledger write failed/);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.state.closed.length, 0);
});

test("continues monitoring other positions when one position mark is stale or unavailable", async () => {
  const f = setup({ quoteValue: "16000000" });
  const second = {
    ...f.position,
    mint: "So11111111111111111111111111111111111111112",
    symbol: "SECOND"
  };
  f.monitor.riskManager.getPositions = async () => [f.position, second];
  let count = 0;
  f.monitor.executor.getOrder = async request => {
    count += 1;
    if (count === 1) throw new Error("stale mark quote");
    return {
      request,
      response: {
        inputMint: request.inputMint,
        outputMint: request.outputMint,
        inAmount: request.amount,
        outAmount: "27000000",
        transaction: null,
        requestId: "second-mark"
      }
    };
  };
  const report = await f.monitor.monitorAll();
  assert.equal(report.checked, 2);
  assert.equal(report.results[0].signal, "MARK_UNAVAILABLE");
  // First position mark failed; second position needed a mark quote and a sell quote.
  assert.equal(count, 3);
  assert.equal(f.state.marks.length, 1);
  assert.equal(report.results[1].execution, "NOT_EXECUTED");
  assert.equal(f.state.closed.length, 0);
});

test("does not release an exit lock when balance-bound failure persistence fails", async () => {
  const error = new Error("pre-submission validation failure");
  error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
  error.definitive = true;
  error.executionSubmitted = false;
  const f = setup({ executeError: error });
  f.monitor.riskManager.recordExitFailure = async () => {
    throw new Error("exit retry persistence failed");
  };
  await assert.rejects(f.monitor.checkPosition(f.position), /exit retry persistence failed/);
  assert.equal(f.state.closed.length, 0);
});


test("initializes a missing steady-exit reference and reports mark price-impact warnings without selling", async () => {
  const f = setup({ quoteValue: "20000000" });
  f.monitor.autoSell = false;
  f.monitor.executor.getOrder = async request => ({
    request,
    response: {
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      inAmount: request.amount,
      outAmount: "20000000",
      transaction: null,
      priceImpactPct: "0.035"
    }
  });
  const now = Date.now();
  const result = await f.monitor.checkPosition({
    ...f.position,
    timeExitReferenceValueUsd: undefined,
    timeExitReferenceAt: undefined
  }, now);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(result.markPriceImpactPercent, 3.5);
  assert.equal(result.liquidityWarning, "MARK_QUOTE_PRICE_IMPACT_OVER_2_PERCENT");
  assert.equal(f.state.marks.length, 1);
});

test("reports sell quote price-impact warning on confirmed exits", async () => {
  const f = setup({ quoteValue: "16000000" });
  f.monitor.executor.getOrder = async request => ({
    request,
    response: {
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      inAmount: request.amount,
      outAmount: request.taker ? "16800000" : "16000000",
      transaction: request.taker ? "signed-order-placeholder" : null,
      requestId: request.taker ? "sell-request-impact" : "quote-only",
      priceImpactPct: request.taker ? "0.04" : "0.005"
    }
  });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(result.markPriceImpactPercent, 0.5);
  assert.equal(result.sellPriceImpactPercent, 4);
  assert.equal(result.liquidityWarning, "SELL_QUOTE_PRICE_IMPACT_OVER_2_PERCENT");
});

test("returns an explicit empty monitoring report when no positions are open", async () => {
  const f = setup();
  f.monitor.riskManager.getPositions = async () => [];
  const report = await f.monitor.monitorAll();
  assert.deepEqual(report, {
    checked: 0,
    results: [],
    warning: "NO_OPEN_POSITIONS"
  });
});


test("uses faster default trailing protection while retaining the hard stop-loss threshold", async () => {
  const f = setup({ quoteValue: "21100000" });
  f.position.highWaterValueUsd = 22;
  assert.equal(f.monitor.trailingStopActivationPercent, 6);
  assert.equal(f.monitor.trailingStopDrawdownPercent, 4);
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TRAILING_PROFIT_EXIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(result.trailingExit.triggered, true);
  assert.equal(f.monitor.stopLossPercent, 15);
});

test("trailing profit protection exits after an activated peak retraces while retaining the hard stop-loss", async () => {
  const f = setup({ quoteValue: "22400000" });
  f.position.highWaterValueUsd = 25;
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TRAILING_PROFIT_EXIT");
  assert.equal(result.trailingExit.activated, true);
  assert.equal(result.trailingExit.triggered, true);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
});

test("hard stop-loss retains priority and remains unchanged with trailing protection enabled", async () => {
  const f = setup({ quoteValue: "17000000" });
  f.position.highWaterValueUsd = 25;
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "STOP_LOSS");
  assert.equal(result.trailingExit.triggered, true);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
});


test("exact wallet balances proceed while unexplained surplus is held for reconciliation", async () => {
  const exact = setup({ quoteValue: "20000000" });
  exact.monitor.tokenBalanceProvider = async () => ({ raw: "1000000", decimals: 6, readOnly: true });
  const exactResult = await exact.monitor.checkPosition(exact.position);
  assert.equal(exactResult.walletBalanceDiagnostics.status, "EXACT_MATCH");
  assert.equal(exact.calls.length, 1);

  const surplus = setup({ quoteValue: "20000000" });
  surplus.monitor.tokenBalanceProvider = async () => ({ raw: "1250000", decimals: 6, readOnly: true });
  const surplusResult = await surplus.monitor.checkPosition(surplus.position);
  assert.equal(surplusResult.signal, "UNRECONCILED_WALLET_SURPLUS_DETECTED");
  assert.equal(surplusResult.execution, "HELD_NO_RETRY");
  assert.equal(surplusResult.reconciliationRequired, true);
  assert.equal(surplusResult.reconciliationStatus, "ONCHAIN_TRANSACTION_VERIFICATION_REQUIRED");
  assert.equal(surplusResult.walletBalanceDiagnostics.status, "WALLET_SURPLUS");
  assert.equal(surplusResult.walletBalanceDiagnostics.differenceRaw, "250000");
  assert.equal(surplusResult.untrackedTokenAmount, "250000");
  assert.equal(surplusResult.ledgerUnchanged, true);
  assert.equal(surplus.calls.length, 0);
  assert.equal(surplus.state.closed.length, 0);
});


test("sells the entire position at the take-profit threshold", async () => {
  const f = setup({ quoteValue: "26000000" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TAKE_PROFIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls[1].amount, "1000000");
  assert.equal(f.state.closed.length, 1);
});


test("waits for persisted sell retry backoff before requesting another sell", async () => {
  const f = setup({ quoteValue: "19000000" });
  f.position.exitRetry = {
    attemptCount: 1,
    lastFailedAt: new Date(BASE_TIME).toISOString(),
    nextAttemptAt: new Date(BASE_TIME + 5 * 60 * 1000).toISOString()
  };
  f.position.openedAt = new Date(BASE_TIME).toISOString();
  const before = f.calls.length;
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 60 * 1000);
  assert.equal(result.execution, "SELL_RETRY_BACKOFF");
  assert.equal(result.retryAttemptCount, 1);
  assert.equal(f.calls.length, before + 1); // fresh executable mark only; no sell order
});

test("stops automatic sells after three definitive failures", async () => {
  const f = setup();
  f.position.exitRetry = {
    attemptCount: 3,
    lastFailedAt: new Date(BASE_TIME).toISOString(),
    nextAttemptAt: null,
    lastReason: "confirmed failure"
  };
  f.position.openedAt = new Date(BASE_TIME).toISOString();
  const result = await f.monitor.checkPosition(f.position, BASE_TIME + 60 * 60 * 1000);
  assert.equal(result.execution, "SELL_RETRY_EXHAUSTED");
  assert.equal(result.retryBlocked, true);
  assert.equal(f.calls.length, 1); // fresh executable mark only; no sell order
});

test("persists a retry schedule after a definitive Jupiter sell failure", async () => {
  const f = setup();
  let recorded = null;
  f.monitor.riskManager.recordExitFailure = async value => {
    recorded = value;
    return { attemptCount: 1, nextAttemptAt: new Date(Date.now() + 300000).toISOString(), exhausted: false };
  };
  const error = new Error("pre-submission validation failure");
  error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
  error.definitive = true;
  error.executionSubmitted = false;
  error.signature = "provider-artifact-not-submitted";
  f.monitor.executor.executeOrder = async () => { throw error; };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SELL_PRE_SUBMISSION_FAILED");
  assert.deepEqual(f.state.signatures, []);
  assert.equal(recorded.mint, MINT);
  assert.equal(recorded.requestId, "sell-request-1");
  assert.equal(recorded.expectedTokenAmount, f.position.tokenAmount);
  assert.equal(result.retryAttemptCount, 1);
});


test("full-position exits request the entire recorded token balance", async () => {
  const f = setup({ quoteValue: "26000000" });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "TAKE_PROFIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.calls[1].amount, f.position.tokenAmount);
  assert.equal(f.state.closed.length, 1);
});

test("full-position exits verify no residual token dust remains", async () => {
  const f = setup({ quoteValue: "26000000" });
  let reads = 0;
  f.monitor.tokenBalanceProvider = async () => {
    reads += 1;
    return { raw: reads === 1 ? "1000000" : "1", decimals: 6, readOnly: true };
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED_RESIDUAL_BALANCE_REQUIRES_RECONCILIATION");
  assert.equal(result.remainingTokenAmount, "1");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.state.closed.length, 0);
});

test("keeps the exit reservation when post-sale wallet balance cannot be read", async () => {
  const f = setup({ quoteValue: "26000000" });
  let balanceReads = 0;
  f.monitor.tokenBalanceProvider = async () => {
    balanceReads++;
    if (balanceReads === 1) return { raw: f.position.tokenAmount, decimals: 6 };
    throw new Error("RPC unavailable");
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED_RESIDUAL_BALANCE_REQUIRES_RECONCILIATION");
  assert.equal(result.reason, "POST_SELL_WALLET_BALANCE_UNAVAILABLE");
  assert.equal(result.remainingTokenAmount, null);
  assert.equal(result.reconciliationRequired, true);
  assert.equal(f.state.pending.length, 1);
  assert.equal(f.state.cleared.length, 0);
  assert.equal(f.state.closed.length, 0);
});

test("position monitor reports profit velocity from consecutive executable quote marks", async () => {
  const f = setup({ quoteValue: "21000000" });
  f.position.lastExecutableSellValueUsd = 20;
  f.position.lastExecutableSellQuoteAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.profitVelocity.status, "GAINING");
  assert.ok(result.profitVelocity.dollarsPerHour > 0);
  assert.equal(result.profitVelocity.evidence, "CONSECUTIVE_EXECUTABLE_SWAP_V2_MARKS");
  assert.equal(result.capitalRotationReview, "KEEP_MONITORING");
});

test("stagnant-loss exit is explicitly surfaced as a capital-rotation review", async () => {
  const base = Date.now() - 2 * 60 * 60 * 1000;
  const f = setup({
    quoteValue: "19000000",
    openedAt: new Date(base).toISOString(),
    timeExitReferenceValueUsd: 19,
    timeExitReferenceAt: new Date(base).toISOString()
  });
  const result = await f.monitor.checkPosition(f.position, Date.now());
  assert.equal(result.signal, "STAGNANT_LOSS_EXIT");
  assert.equal(result.capitalRotationReview, "ROTATE_CAPITAL_AFTER_CONFIRMED_EXIT");
});


test("exits a losing position early when consecutive executable marks confirm momentum deterioration", async () => {
  const f = setup({ quoteValue: "18400000", earlyLossExitPercent: 10 });
  f.position.lastExecutableSellValueUsd = 19.5;
  f.position.lastExecutableSellQuoteAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.profitVelocity.status, "LOSING");
  assert.equal(f.state.closed[0].proceedsUsd, 16.8);
  assert.equal(result.signal, "MOMENTUM_DRAWDOWN_EXIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(f.state.closed.length, 1);
});

test("does not trigger early momentum drawdown exit without consecutive executable mark history", async () => {
  const f = setup({ quoteValue: "18400000", earlyLossExitPercent: 10 });
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.profitVelocity.status, "INSUFFICIENT_MARK_HISTORY");
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(f.state.closed.length, 0);
});

test("sells into strength when one-minute momentum rolls over while position remains profitable", async () => {
  const f = setup({ quoteValue: "24000000" });
  f.monitor.marketMomentumProvider = async mint => {
    assert.equal(mint, MINT);
    return [
      { open: 1.1, close: 1.08, buys: 2, sells: 5 },
      { open: 1.08, close: 1.05, buys: 1, sells: 6 }
    ];
  };
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "MOMENTUM_ROLLOVER_EXIT");
  assert.equal(result.execution, "SWAP_V2_SELL_CONFIRMED");
  assert.equal(result.momentumRollover.triggered, true);
  assert.equal(result.momentumRollover.lowerCloseSequence, true);
  assert.equal(f.state.closed.length, 1);
});


test("momentum-confirmed exceptional runner is not auto-closed at the fixed take-profit target", async () => {
  const f = setup({ quoteValue: "26000000" });
  f.monitor.marketMomentumProvider = async () => [
    { open: 1.00, close: 1.01, buys: 10, sells: 2 },
    { open: 1.01, close: 1.02, buys: 10, sells: 2 },
    { open: 1.02, close: 1.03, buys: 10, sells: 2 },
    { open: 1.03, close: 1.04, buys: 10, sells: 2 },
    { open: 1.04, close: 1.05, buys: 10, sells: 2 },
    { open: 1.05, close: 1.06, buys: 10, sells: 2 }
  ];
  f.position.openedAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
  const result = await f.monitor.checkPosition(f.position);
  assert.equal(result.signal, "HOLD");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(f.state.closed.length, 0);
});
