"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { USDC_MINT } = require("../jupiter-trigger-otoco");
const { reconcileSubmittedOtocoEntries } = require("../jupiter-otoco-lifecycle");

const wallet = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const mint = "TokenMintExample111111111111111111111111111111";

function manager() {
  const pending = [{
    intentId: "intent-1",
    mint,
    symbol: "TEST",
    costUsd: 20,
    status: "SUBMITTED",
    orderId: "order-1"
  }];
  const opened = [];
  return {
    pending,
    opened,
    async getPendingEntries() { return pending.map(item => ({ ...item })); },
    async recordOpen(position) {
      opened.push(position);
      const index = pending.findIndex(item => item.intentId === position.intentId);
      if (index >= 0) pending.splice(index, 1);
    }
  };
}

function parent(overrides = {}) {
  return {
    id: "order-1",
    userPubkey: wallet,
    orderType: "otoco",
    orderState: "filled",
    inputMint: USDC_MINT,
    outputMint: mint,
    outputAmount: "500000000",
    inputUsed: "20000000",
    events: [{
      type: "fill",
      state: "success",
      orderContext: "buy_below",
      outputAmount: "500000000"
    }],
    ...overrides
  };
}

test("records a position only after a confirmed OTOCO parent buy fill", async () => {
  const risk = manager();
  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [parent()] },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "POSITION_RECORDED");
  assert.equal(risk.opened.length, 1);
  assert.equal(risk.opened[0].costUsd, 20);
  assert.equal(risk.opened[0].tokenAmount, "500000000");
  assert.equal(risk.opened[0].orderId, "order-1");
  assert.equal(risk.pending.length, 0);
  assert.equal(result.noTransactionsSubmitted, true);
});

test("keeps an open parent reserved without recording a position", async () => {
  const risk = manager();
  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [parent({ orderState: "open", events: [] })] },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "ENTRY_STILL_ACTIVE");
  assert.equal(risk.opened.length, 0);
  assert.equal(risk.pending.length, 1);
});

test("does not mistake an exit fill context for an entry fill", async () => {
  const risk = manager();
  const result = await reconcileSubmittedOtocoEntries({
    history: {
      complete: true,
      orders: [parent({ events: [{ type: "fill", state: "success", orderContext: "take_profit" }] })]
    },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "TERMINAL_OR_AMBIGUOUS_ORDER_HOLD");
  assert.equal(risk.opened.length, 0);
  assert.equal(risk.pending.length, 1);
});

test("holds a fill whose actual USDC cost differs from the reservation", async () => {
  const risk = manager();
  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [parent({ inputUsed: "19000000" })] },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "FILLED_COST_MISMATCH_HOLD");
  assert.equal(risk.opened.length, 0);
  assert.equal(risk.pending.length, 1);
});

test("requires a complete history snapshot and matching wallet identity", async () => {
  const risk = manager();
  await assert.rejects(() => reconcileSubmittedOtocoEntries({
    history: { complete: false, orders: [] },
    walletAddress: wallet,
    riskManager: risk
  }), /COMPLETE_TRIGGER_HISTORY_REQUIRED/);

  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [parent({ userPubkey: "wrong-wallet" })] },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "ORDER_IDENTITY_MISMATCH_HOLD");
  assert.equal(risk.opened.length, 0);
});
