"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { chooseExitSignal, classifySellOutcome, buildSellOperationsReport } = require("../sell-exit-operations");

test("prioritizes urgent exits over take profit when several triggers coincide", () => {
  assert.equal(chooseExitSignal({ takeProfit: true, maxHold: true }), "MAX_HOLD_TIME");
  assert.equal(chooseExitSignal({ takeProfit: true, stopLoss: true, liquidityShock: true }), "LIQUIDITY_SHOCK");
  assert.equal(chooseExitSignal({ forceExitAll: true, liquidityShock: true }), "MANUAL_EXIT_ALL");
  assert.equal(chooseExitSignal({}), "HOLD");
});

test("classifies confirmed, definitive, and ambiguous sell outcomes differently", () => {
  assert.equal(classifySellOutcome({ execution: "SWAP_V2_SELL_CONFIRMED" }).state, "CONFIRMED");
  assert.equal(classifySellOutcome({ execution: "SELL_CONFIRMED_FAILED" }).retry, "NEXT_MONITOR_CYCLE");
  assert.equal(classifySellOutcome({ execution: "SELL_OUTCOME_UNKNOWN_HOLD" }).retry, "BLOCKED_PENDING_RECONCILIATION");
});

test("builds watchdog report and reconciles exact USDC delta from confirmed raw proceeds", () => {
  const report = buildSellOperationsReport({
    results: [
      { mint: "mint-a", symbol: "A", signal: "STOP_LOSS", execution: "SWAP_V2_SELL_CONFIRMED", proceedsRaw: "12000000", proceedsUsd: 12, signature: "sig" },
      { mint: "mint-b", symbol: "B", signal: "TAKE_PROFIT_PARTIAL", execution: "SWAP_V2_PARTIAL_SELL_CONFIRMED", proceedsRaw: "5000000", proceedsUsd: 5 },
      { mint: "mint-c", symbol: "C", signal: "STOP_LOSS", execution: "SELL_CONFIRMED_FAILED" },
      { mint: "mint-d", symbol: "D", signal: "STOP_LOSS", execution: "SELL_OUTCOME_UNKNOWN_HOLD" },
      { mint: "mint-e", symbol: "E", signal: "MARK_UNAVAILABLE", execution: "NOT_EXECUTED" }
    ],
    usdcBeforeRaw: "100000000",
    usdcAfterRaw: "117000000"
  });
  assert.equal(report.status, "ATTENTION_REQUIRED");
  assert.equal(report.confirmedFullSells, 1);
  assert.equal(report.confirmedPartialSells, 1);
  assert.equal(report.definitiveFailures, 1);
  assert.equal(report.ambiguousLocked, 1);
  assert.equal(report.markUnavailable, 1);
  assert.equal(report.confirmedProceedsRaw, "17000000");
  assert.equal(report.usdcReconciliation.status, "MATCH");
});

test("watchdog flags retained sell reservations and blocked quote exits", () => {
  const report = buildSellOperationsReport({
    results: [
      { mint: "residual", signal: "STOP_LOSS",
        execution: "SWAP_V2_SELL_CONFIRMED_RESIDUAL_BALANCE_REQUIRES_RECONCILIATION",
        reconciliationRequired: true },
      { mint: "floor", signal: "STOP_LOSS",
        execution: "SELL_QUOTE_VALUE_BELOW_EXECUTION_FLOOR",
        attention: true, reconciliationRequired: true },
      { mint: "retry", signal: "STOP_LOSS",
        execution: "SELL_PRE_SUBMISSION_FAILED", retryAt: "2026-12-18T12:00:00.000Z" }
    ]
  });
  assert.equal(report.status, "ATTENTION_REQUIRED");
  assert.equal(report.ambiguousLocked, 2);
  assert.equal(report.retryBackoff, 1);
  assert.equal(report.results[0].retry, "BLOCKED_PENDING_RECONCILIATION");
  assert.equal(report.results[1].attention, true);
});

test("does not invent a USDC reconciliation result when snapshots are missing", () => {
  const report = buildSellOperationsReport({ results: [] });
  assert.equal(report.usdcReconciliation.status, "UNAVAILABLE");
  assert.equal(report.confirmedProceedsRaw, "0");
});

test("flags an exit trigger that was not executed", () => {
  const report = buildSellOperationsReport({
    results: [{ mint: "mint", signal: "TAKE_PROFIT", execution: "NOT_EXECUTED" }]
  });
  assert.equal(report.missedOrBlockedExits, 1);
  assert.equal(report.status, "ATTENTION_REQUIRED");
});


test("flags partial-sale wallet mismatches and exhausted retries for operator review", () => {
  const report = buildSellOperationsReport({
    results: [
      { mint: "partial", signal: "TAKE_PROFIT_PARTIAL", execution: "SWAP_V2_PARTIAL_SELL_CONFIRMED",
        proceedsRaw: "5000000", partialSaleVerification: { status: "WALLET_MISMATCH" } },
      { mint: "retry", signal: "EXIT_RETRY_EXHAUSTED", execution: "SELL_RETRY_EXHAUSTED" }
    ],
    usdcBeforeRaw: "1000000",
    usdcAfterRaw: "6000000"
  });
  assert.equal(report.status, "ATTENTION_REQUIRED");
  assert.equal(report.retryExhausted, 1);
  assert.equal(report.confirmedPartialSells, 1);
});
