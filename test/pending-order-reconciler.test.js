"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { reconcilePendingOrders } = require("../pending-order-reconciler");

function manager(entries) {
  const state = entries.map(entry => ({ ...entry }));
  const opened = [];
  const released = [];
  return {
    state, opened, released,
    async getPendingEntries() { return state.map(entry => ({ ...entry })); },
    async releasePendingEntry(input) {
      released.push(input);
      const i = state.findIndex(entry => entry.intentId === input.intentId);
      if (i < 0) throw new Error("PENDING_ENTRY_NOT_FOUND");
      state.splice(i, 1);
    },
    async recordOpen(input) {
      opened.push(input);
      const i = state.findIndex(entry => entry.intentId === input.intentId);
      if (i < 0) throw new Error("PENDING_ENTRY_NOT_FOUND");
      state.splice(i, 1);
    }
  };
}
const reserved = { intentId: "i-res", mint: "mint-res", costUsd: 20, status: "RESERVED", createdAt: "2026-12-16T00:00:00.000Z" };
const unknown = { intentId: "i-unk", mint: "mint-unk", costUsd: 20, status: "SUBMISSION_UNKNOWN", createdAt: "2026-12-16T00:00:00.000Z" };
const submitted = { intentId: "i-sub", mint: "mint-sub", costUsd: 20, status: "SUBMITTED", orderId: "sig-1", createdAt: "2026-12-16T00:00:00.000Z" };
const failedRefundEvidence = {
  type: "FINALIZED_FAILED_TRANSACTION_NO_FILL",
  commitment: "finalized",
  signature: "sig-1",
  walletSignerVerified: true,
  transactionFailed: true,
  matchingFillCount: 0
};

test("releases only RESERVED entries because executor submission was not yet permitted", async () => {
  const rm = manager([reserved]);
  const result = await reconcilePendingOrders({ riskManager: rm });
  assert.equal(result.resolved, 1);
  assert.equal(result.entryGateBlocked, false);
  assert.deepEqual(rm.released[0], { intentId: "i-res", reconciliationStatus: "CONFIRMED_NO_ORDER" });
  assert.equal(rm.state.length, 0);
});

test("keeps unknown and submitted orders held when no authoritative provider adapter exists", async () => {
  const rm = manager([unknown, submitted]);
  const result = await reconcilePendingOrders({ riskManager: rm });
  assert.equal(result.unresolved, 2);
  assert.equal(result.entryGateBlocked, true);
  assert.equal(rm.released.length, 0);
  assert.equal(rm.opened.length, 0);
});

test("releases a signature-less unknown entry only with complete expired confirmed-history proof", async () => {
  const rm = manager([unknown]);
  const evidence = {
    type: "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 20 * 60 * 1000,
    graceMs: 15 * 60 * 1000,
    signaturesInspected: 40,
    successfulTransactionsInspected: 0
  };
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({ status: "CONFIRMED_NO_SUBMISSION", evidence })
  });
  assert.equal(result.results[0].status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.entryGateBlocked, false);
  assert.equal(rm.released[0].reconciliationStatus, "CONFIRMED_NO_SUBMISSION");
  assert.deepEqual(rm.released[0].reconciliationEvidence, evidence);
  assert.equal(rm.state.length, 0);
});

test("rejects incomplete or premature no-submission evidence", async () => {
  const base = {
    type: "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 20 * 60 * 1000,
    graceMs: 15 * 60 * 1000,
    signaturesInspected: 0,
    successfulTransactionsInspected: 0
  };
  const bad = [
    { ...base, historyComplete: false },
    { ...base, transactionBodiesComplete: false },
    { ...base, commitment: "finalized" },
    { ...base, matchingFillCount: 1 },
    { ...base, intentAgeMs: 5 * 60 * 1000 },
    { ...base, graceMs: 5 * 60 * 1000 }
  ];
  for (const evidence of bad) {
    const rm = manager([unknown]);
    const result = await reconcilePendingOrders({
      riskManager: rm,
      lookupOrder: async () => ({ status: "CONFIRMED_NO_SUBMISSION", evidence })
    });
    assert.equal(result.entryGateBlocked, true);
    assert.equal(result.results[0].reason, "NO_SUBMISSION_EVIDENCE_INCOMPLETE");
    assert.equal(rm.released.length, 0);
  }
});

test("provider-confirmed active order remains held", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({ riskManager: rm, lookupOrder: async () => ({ status: "OPEN" }) });
  assert.equal(result.results[0].status, "ACTIVE");
  assert.equal(result.entryGateBlocked, true);
  assert.equal(rm.released.length, 0);
});

test("provider-confirmed fill reconstructs a position from actual fill details", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FILLED",
      fill: { mint: submitted.mint, orderId: "sig-1", costUsd: 19.5, tokenAmount: "12345", entryPrice: 0.00158 }
    })
  });
  assert.equal(result.results[0].status, "FILLED_RECONCILED");
  assert.equal(rm.opened[0].tokenAmount, "12345");
  assert.equal(rm.opened[0].costUsd, 19.5);
  assert.equal(rm.state.length, 0);
});

test("does not relabel a fill for another mint as the reserved token position", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FILLED",
      fill: { mint: "different-mint", orderId: "sig-1", costUsd: 19.5, tokenAmount: "12345", entryPrice: 0.00158 }
    })
  });
  assert.equal(result.entryGateBlocked, true);
  assert.equal(result.results[0].reason, "CONFIRMED_FILL_MINT_MISMATCH");
  assert.equal(rm.opened.length, 0);
  assert.equal(rm.state.length, 1);
});

test("does not consume a pending reservation with a fill for a different persisted order ID", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FILLED",
      fill: { mint: submitted.mint, orderId: "different-signature", costUsd: 19.5, tokenAmount: "12345", entryPrice: 0.00158 }
    })
  });
  assert.equal(result.entryGateBlocked, true);
  assert.deepEqual(result.results[0], {
    intentId: submitted.intentId,
    status: "UNRESOLVED",
    reason: "CONFIRMED_FILL_ORDER_ID_MISMATCH"
  });
  assert.equal(rm.opened.length, 0);
  assert.equal(rm.state.length, 1);
});

test("rejects incomplete, nonfinite, zero and over-budget fill evidence", async () => {
  for (const fill of [
    { orderId: "sig-1", costUsd: 21, tokenAmount: "123", entryPrice: 1 },
    { orderId: "sig-1", costUsd: 10, tokenAmount: "0", entryPrice: 1 },
    { orderId: "sig-1", costUsd: NaN, tokenAmount: "123", entryPrice: 1 },
    { orderId: "sig-1", costUsd: 10, tokenAmount: "123", entryPrice: 0 }
  ]) {
    const rm = manager([submitted]);
    const result = await reconcilePendingOrders({ riskManager: rm, lookupOrder: async () => ({ status: "FILLED", fill }) });
    assert.equal(result.entryGateBlocked, true);
    assert.equal(result.results[0].status, "UNRESOLVED");
    assert.equal(rm.opened.length, 0);
  }
});

test("releases a submitted order only with matching final refund proof", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FAILED_NO_FILL", orderId: "sig-1", refundConfirmed: true, final: true,
      reconciliationEvidence: failedRefundEvidence
    })
  });
  assert.equal(result.results[0].status, "CONFIRMED_TERMINAL_REFUND");
  assert.equal(rm.released[0].reconciliationStatus, "CONFIRMED_TERMINAL_REFUND");
});

test("does not release on unfinalized refund, wrong signature or unproven not-found", async () => {
  for (const outcome of [
    { status: "CANCELLED_REFUNDED", orderId: "sig-1", refundConfirmed: true, final: false },
    { status: "CANCELLED_REFUNDED", orderId: "other", refundConfirmed: true, final: true },
    { status: "NOT_FOUND" }
  ]) {
    const rm = manager([submitted]);
    const result = await reconcilePendingOrders({ riskManager: rm, lookupOrder: async () => outcome });
    assert.equal(result.entryGateBlocked, true);
    assert.equal(rm.released.length, 0);
  }
});

test("provider errors, malformed responses and persistence failures remain unresolved", async () => {
  const first = manager([submitted]);
  const failedLookup = await reconcilePendingOrders({ riskManager: first, lookupOrder: async () => { throw new Error("rpc down"); } });
  assert.match(failedLookup.results[0].reason, /rpc down/);
  const second = manager([submitted]);
  const malformed = await reconcilePendingOrders({ riskManager: second, lookupOrder: async () => null });
  assert.equal(malformed.results[0].reason, "PROVIDER_RESPONSE_INVALID");
  const third = manager([submitted]);
  third.recordOpen = async () => { throw new Error("disk full"); };
  const failedWrite = await reconcilePendingOrders({
    riskManager: third,
    lookupOrder: async () => ({ status: "FILLED", fill: { mint: submitted.mint, orderId: "sig-1", costUsd: 19, tokenAmount: "2", entryPrice: 1 } })
  });
  assert.match(failedWrite.results[0].reason, /disk full/);
  assert.equal(failedWrite.entryGateBlocked, true);
});

test("validates manager and clock inputs", async () => {
  await assert.rejects(reconcilePendingOrders({ riskManager: {} }), /PERSISTENT_RISK_LEDGER/);
  await assert.rejects(reconcilePendingOrders({ riskManager: manager([]), now: NaN }), /CLOCK_INVALID/);
  const rm = manager([]);
  rm.getPendingEntries = async () => null;
  await assert.rejects(reconcilePendingOrders({ riskManager: rm }), /SNAPSHOT_INVALID/);
});


test("malformed entries and unsupported statuses are reported without mutation", async () => {
  const rm = manager([null, {}, { intentId: "", status: "RESERVED" }, { intentId: "future", status: "FUTURE" }]);
  const result = await reconcilePendingOrders({ riskManager: rm });
  assert.equal(result.checked, 4);
  assert.equal(result.unresolved, 4);
  assert.deepEqual(result.results.map(item => item.reason), [
    "PENDING_ENTRY_ID_INVALID",
    "PENDING_ENTRY_ID_INVALID",
    "PENDING_ENTRY_ID_INVALID",
    "PENDING_ENTRY_STATUS_UNSUPPORTED"
  ]);
  assert.equal(rm.released.length, 0);
});

test("reservation release failures remain blocked and sanitize missing error messages", async () => {
  const rm = manager([reserved]);
  rm.releasePendingEntry = async () => { throw undefined; };
  const result = await reconcilePendingOrders({ riskManager: rm });
  assert.equal(result.entryGateBlocked, true);
  assert.equal(result.results[0].reason, "RECONCILIATION_FAILED");
});

test("lookup receives a frozen entry with the configured wallet fallback", async () => {
  const rm = manager([unknown]);
  let received;
  const result = await reconcilePendingOrders({
    riskManager: rm,
    walletAddress: "wallet-from-config",
    lookupOrder: async entry => {
      received = entry;
      assert.equal(Object.isFrozen(entry), true);
      return { status: "OPEN" };
    }
  });
  assert.equal(received.walletAddress, "wallet-from-config");
  assert.equal(result.results[0].status, "ACTIVE");
});

test("rejects array provider responses and unrecognized provider statuses", async () => {
  for (const response of [[], { status: "MAYBE" }]) {
    const rm = manager([unknown]);
    const result = await reconcilePendingOrders({ riskManager: rm, lookupOrder: async () => response });
    assert.equal(result.entryGateBlocked, true);
    assert.equal(result.results[0].status, "UNRESOLVED");
  }
});

test("does not attach a fill to a persisted signature when provider omits the fill order ID", async () => {
  const rm = manager([submitted]);
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FILLED",
      fill: { mint: submitted.mint, costUsd: 19, tokenAmount: "2", entryPrice: 9.5 }
    })
  });
  assert.equal(result.entryGateBlocked, true);
  assert.equal(result.results[0].reason, "CONFIRMED_FILL_ORDER_ID_MISSING");
  assert.equal(rm.opened.length, 0);
  assert.equal(rm.state.length, 1);
});

test("terminal refund release persistence failures remain unresolved", async () => {
  const rm = manager([submitted]);
  rm.releasePendingEntry = async () => { throw new Error("ledger unavailable"); };
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({
      status: "FAILED_NO_FILL", orderId: "sig-1", refundConfirmed: true, final: true,
      reconciliationEvidence: failedRefundEvidence
    })
  });
  assert.equal(result.entryGateBlocked, true);
  assert.match(result.results[0].reason, /ledger unavailable/);
  assert.equal(rm.state.length, 1);
});


test("releases a signed pending entry only after its blockhash expires and complete history proves no fill", async () => {
  const signed = { ...unknown, orderId: "signature-1", lastValidBlockHeight: 500 };
  const rm = manager([signed]);
  const evidence = {
    type: "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 120000,
    signaturesInspected: 0,
    successfulTransactionsInspected: 0,
    signature: "signature-1",
    signatureStatus: "NOT_FOUND",
    lastValidBlockHeight: 500,
    observedBlockHeight: 501
  };
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({ status: "CONFIRMED_NO_SUBMISSION", evidence })
  });
  assert.equal(result.results[0].status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.entryGateBlocked, false);
  assert.equal(rm.released[0].reconciliationEvidence, evidence);
});


test("accepts blockhash-expiry proof for a sponsored pending entry with no returned signature", async () => {
  const sponsored = { ...unknown, lastValidBlockHeight: 700 };
  const rm = manager([sponsored]);
  const evidence = {
    type: "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 80000,
    signaturesInspected: 0,
    successfulTransactionsInspected: 0,
    lastValidBlockHeight: 700,
    observedBlockHeight: 701
  };
  const result = await reconcilePendingOrders({
    riskManager: rm,
    lookupOrder: async () => ({ status: "CONFIRMED_NO_SUBMISSION", evidence })
  });
  assert.equal(result.results[0].status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.entryGateBlocked, false);
});
