"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { USDC_MINT } = require("../jupiter-trigger-otoco");
const { reconcileSubmittedOtocoEntries } = require("../jupiter-otoco-lifecycle");
const { reconcileOpenOtocoExits } = require("../jupiter-otoco-exits");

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


function exitManager(position) {
  const positions = [{ ...position }];
  const closed = [];
  return {
    closed,
    async getPositions() { return positions.map(item => ({ ...item })); },
    async recordClose(args) {
      closed.push(args);
      const index = positions.findIndex(item => item.mint === args.mint);
      if (index >= 0) positions.splice(index, 1);
    }
  };
}

function filledParentForExit() {
  return parent({
    privyWalletPubkey: "vault-1",
    updatedAt: 1000,
    events: [{
      type: "fill",
      state: "success",
      timestamp: 1000,
      orderContext: "buy_below",
      outputMint: mint,
      outputAmount: "500000000"
    }]
  });
}

function filledChildExit(overrides = {}) {
  return {
    id: "child-1",
    userPubkey: wallet,
    privyWalletPubkey: "vault-1",
    orderType: "oco",
    orderState: "filled",
    rawState: "fill_success",
    inputMint: mint,
    outputMint: USDC_MINT,
    initialInputAmount: "500000000",
    outputAmount: "26000000",
    createdAt: 1001,
    events: [{
      type: "fill",
      state: "success",
      timestamp: 2000,
      orderContext: "take_profit",
      outputMint: USDC_MINT,
      outputAmount: "26000000"
    }],
    ...overrides
  };
}

test("records a close only for one uniquely matched OCO child with a successful USDC exit fill", async () => {
  const risk = exitManager({
    mint,
    costUsd: 20,
    tokenAmount: "500000000",
    entryOrderId: "order-1"
  });
  const result = await reconcileOpenOtocoExits({
    history: { complete: true, orders: [filledParentForExit(), filledChildExit()] },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "POSITION_CLOSED_FROM_CONFIRMED_CHILD_FILL");
  assert.equal(result.results[0].exit, "take_profit");
  assert.equal(result.results[0].proceedsUsd, 26);
  assert.equal(risk.closed.length, 1);
  assert.equal(risk.closed[0].orderId, "child-1");
});

test("does not close a position when multiple OCO records could match the parent", async () => {
  const risk = exitManager({
    mint,
    costUsd: 20,
    tokenAmount: "500000000",
    entryOrderId: "order-1"
  });
  const result = await reconcileOpenOtocoExits({
    history: {
      complete: true,
      orders: [filledParentForExit(), filledChildExit(), filledChildExit({ id: "child-2" })]
    },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "AMBIGUOUS_CHILD_ORDERS_HOLD");
  assert.equal(risk.closed.length, 0);
});

test("does not close a position for an unfilled or non-USDC child order", async () => {
  const risk = exitManager({
    mint,
    costUsd: 20,
    tokenAmount: "500000000",
    entryOrderId: "order-1"
  });
  const result = await reconcileOpenOtocoExits({
    history: {
      complete: true,
      orders: [
        filledParentForExit(),
        filledChildExit({
          orderState: "open",
          events: []
        })
      ]
    },
    walletAddress: wallet,
    riskManager: risk
  });
  assert.equal(result.results[0].status, "CHILD_EXIT_NOT_CONFIRMED");
  assert.equal(risk.closed.length, 0);
});

test("requires complete history before reconciling exits", async () => {
  const risk = exitManager({
    mint,
    costUsd: 20,
    tokenAmount: "500000000",
    entryOrderId: "order-1"
  });
  await assert.rejects(() => reconcileOpenOtocoExits({
    history: { complete: false, orders: [] },
    walletAddress: wallet,
    riskManager: risk
  }), /COMPLETE_TRIGGER_HISTORY_REQUIRED/);
});


test("recovers an unknown submission only from one unique matching order created near its reservation", async () => {
  const createdAt = new Date().toISOString();
  const pending = [{
    intentId: "unknown-1",
    mint,
    symbol: "TEST",
    costUsd: 20,
    status: "SUBMISSION_UNKNOWN",
    createdAt
  }];
  const attached = [];
  const opened = [];
  const riskManager = {
    async getPendingEntries() { return pending.map(item => ({ ...item })); },
    async attachPendingEntryOrderId(intentId, orderId) {
      attached.push({ intentId, orderId });
      pending[0].status = "SUBMITTED";
      pending[0].orderId = orderId;
    },
    async recordOpen(position) { opened.push(position); }
  };
  const order = parent({
    createdAt: Date.parse(createdAt) + 1000,
    initialInputAmount: "20000000"
  });
  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [order] },
    walletAddress: wallet,
    riskManager
  });
  assert.equal(attached[0].orderId, "order-1");
  assert.equal(result.results[0].status, "POSITION_RECORDED");
  assert.equal(opened.length, 1);
});

test("releases a submitted pending reservation only after an expired order has a successful USDC refund event", async () => {
  const pending = [{
    intentId: "expired-1",
    mint,
    costUsd: 20,
    status: "SUBMITTED",
    orderId: "order-1",
    createdAt: new Date().toISOString()
  }];
  const released = [];
  const riskManager = {
    async getPendingEntries() { return pending.map(item => ({ ...item })); },
    async recordOpen() {},
    async releasePendingEntry(args) { released.push(args); }
  };
  const expired = parent({
    orderState: "expired",
    events: [{
      type: "withdrawal",
      state: "success",
      mint: USDC_MINT,
      amount: "20000000"
    }]
  });
  const result = await reconcileSubmittedOtocoEntries({
    history: { complete: true, orders: [expired] },
    walletAddress: wallet,
    riskManager
  });
  assert.equal(result.results[0].status, "RESERVATION_RELEASED_AFTER_CONFIRMED_REFUND");
  assert.deepEqual(released[0], {
    intentId: "expired-1",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "order-1"
  });
});
