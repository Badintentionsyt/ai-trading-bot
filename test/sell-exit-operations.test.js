"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { chooseExitSignal, reconcilePendingSell, classifySellOutcome, buildSellOperationsReport } = require("../sell-exit-operations");


test("ambiguous sell reconciliation requires a persisted signature and finalized failure proof", async () => {
  const base = {
    connection: {
      async getBlockHeight(commitment) {
        assert.equal(commitment, "finalized");
        return 501;
      },
      async getSignatureStatuses(signatures, options) {
        assert.deepEqual(signatures, ["sell-signature"]);
        assert.deepEqual(options, { searchTransactionHistory: true });
        return { value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] };
      }
    },
    async readTokenBalance(owner, mint) {
      assert.equal(owner, "wallet");
      assert.equal(mint, "mint");
      return { raw: "1000" };
    },
    walletAddress: "wallet",
    position: { mint: "mint", tokenAmount: "1000" },
    exitPending: { signature: "sell-signature", lastValidBlockHeight: 500 }
  };

  const missingSignature = await reconcilePendingSell({
    ...base, exitPending: { lastValidBlockHeight: 500 }
  });
  assert.equal(missingSignature.status, "SIGNATURE_EVIDENCE_REQUIRED");

  const confirmedFailure = await reconcilePendingSell(base);
  assert.equal(confirmedFailure.status, "CONFIRMED_EXPIRED_NO_FILL");
  assert.equal(confirmedFailure.finalizedFailure, true);
  assert.equal(confirmedFailure.walletTokenAmount, "1000");
});

test("sell reconciliation never retries missing, unfinalized, successful, or malformed signatures", async () => {
  const make = status => ({
    connection: {
      async getBlockHeight() { return 501; },
      async getSignatureStatuses() { return { value: [status] }; }
    },
    async readTokenBalance() { throw new Error("balance must not be read"); },
    walletAddress: "wallet",
    position: { mint: "mint", tokenAmount: "1000" },
    exitPending: { signature: "sell-signature", lastValidBlockHeight: 500 }
  });
  const common = await reconcilePendingSell({
    ...make(null),
    connection: {
      async getBlockHeight() { return 501; },
      async getSignatureStatuses() { return { value: [null] }; }
    }
  });
  assert.equal(common.status, "SIGNATURE_NOT_FOUND_REQUIRES_MANUAL_RECONCILIATION");
  assert.equal((await reconcilePendingSell(make({ confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }))).status,
    "SIGNATURE_NOT_FINALIZED");
  assert.equal((await reconcilePendingSell(make({ confirmationStatus: "finalized", err: null }))).status,
    "SIGNATURE_FINALIZED_SUCCESS_REQUIRES_BALANCE_RECONCILIATION");
  assert.equal((await reconcilePendingSell(make({ confirmationStatus: "finalized" }))).status,
    "SIGNATURE_STATUS_MALFORMED");
  assert.equal((await reconcilePendingSell(make({
    confirmationStatus: "finalized", err: "provider-supplied-error-string"
  }))).status, "SIGNATURE_STATUS_MALFORMED");
  assert.equal((await reconcilePendingSell(make({
    confirmationStatus: "finalized", err: { UnknownTransactionError: true }
  }))).status, "SIGNATURE_STATUS_MALFORMED");
  assert.equal((await reconcilePendingSell(make({
    confirmationStatus: "finalized", err: { InstructionError: "not-an-instruction-error" }
  }))).status, "SIGNATURE_STATUS_MALFORMED");
  assert.equal((await reconcilePendingSell(make({
    confirmationStatus: "finalized", err: { InstructionError: [-1, "Custom"] }
  }))).status, "SIGNATURE_STATUS_MALFORMED");
  assert.equal((await reconcilePendingSell(make({
    confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"], BlockhashNotFound: null }
  }))).status, "SIGNATURE_STATUS_MALFORMED");
});

test("finalized failed sell signature still requires the exact unchanged wallet token balance", async () => {
  const result = await reconcilePendingSell({
    connection: {
      async getBlockHeight() { return 501; },
      async getSignatureStatuses() {
        return { value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] };
      }
    },
    async readTokenBalance() { return { raw: "999" }; },
    walletAddress: "wallet",
    position: { mint: "mint", tokenAmount: "1000" },
    exitPending: { signature: "sell-signature", lastValidBlockHeight: 500 }
  });
  assert.equal(result.status, "WALLET_BALANCE_CHANGED");
});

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

test("sell retry policy documents finalized signature proof instead of blockheight-only expiry", () => {
  const report = buildSellOperationsReport({ results: [] });
  assert.match(report.retryPolicy, /persisted signature/i);
  assert.match(report.retryPolicy, /finalized failure status/i);
  assert.match(report.retryPolicy, /unchanged wallet balance/i);
});

test("sell reconciliation waits while the persisted blockhash can still be valid", async () => {
  let statusLookups = 0;
  const result = await reconcilePendingSell({
    connection: {
      async getBlockHeight() { return 500; },
      async getSignatureStatuses() { statusLookups += 1; return { value: [null] }; }
    },
    async readTokenBalance() { throw new Error("balance must not be read"); },
    walletAddress: "wallet",
    position: { mint: "mint", tokenAmount: "1000" },
    exitPending: { signature: "sell-signature", lastValidBlockHeight: 500 }
  });
  assert.equal(result.status, "STILL_VALID_OR_UNFINALIZED");
  assert.equal(statusLookups, 0);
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
