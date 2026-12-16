"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOtocoPlan } = require("../jupiter-trigger-otoco");
const { buildOtocoPreview, reconcileOtocoHistory } = require("../jupiter-trigger-reconcile");

const wallet = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const mint = "So11111111111111111111111111111111111111112";

function plan() {
  return buildOtocoPlan({
    walletAddress: wallet, tokenMint: mint, usdcAmountRaw: "20000000",
    triggerPriceUsd: 2, expiresAt: Date.now() + 86400000,
    estimatedOrderValueUsd: 20,
    slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 100
  });
}

test("preview shows exact OTOCO parameters and proves it created no transaction", () => {
  const preview = buildOtocoPreview(plan());
  assert.equal(preview.mode, "READ_ONLY_PREVIEW");
  assert.equal(preview.liveExecution, false);
  assert.equal(preview.wallet, wallet);
  assert.equal(preview.tokenMint, mint);
  assert.equal(preview.estimatedOrderValueUsd, 20);
  assert.equal(preview.entryTriggerPriceUsd, 2);
  assert.equal(preview.stopLossTriggerPriceUsd, 1.7);
  assert.equal(preview.takeProfitTriggerPriceUsd, 2.6);
  assert.equal(preview.transactionCreated, false);
  assert.equal(preview.transactionSigned, false);
  assert.equal(preview.fundsMoved, false);
  assert.equal(preview.orderSubmitted, false);
});

test("preview rejects a live or malformed plan", () => {
  assert.throws(() => buildOtocoPreview({ ...plan(), liveExecution: true }), /UNSAFE_OR_INVALID_PLAN/);
  assert.throws(() => buildOtocoPreview({ mode: "OTOCO_PLAN_ONLY", liveExecution: false }), /OTOCO_PLAN_FIELDS_INVALID/);
});

test("reconciliation distinguishes a filled parent from verified child protection", () => {
  const result = reconcileOtocoHistory({
    walletAddress: wallet,
    tokenMint: mint,
    history: { orders: [{
      id: "parent-1", userPubkey: wallet, orderType: "otoco",
      outputMint: mint, orderState: "filled", rawState: "fill_success",
      outputAmount: "12345", updatedAt: 123,
      events: [{ type: "fill", state: "success", orderContext: "buy_below" }]
    }] }
  });
  assert.equal(result.matchingOrderCount, 1);
  assert.equal(result.orders[0].parentStatus, "PARENT_FILLED");
  assert.equal(result.orders[0].entryFillEventObserved, true);
  assert.equal(result.orders[0].exitProtection, "NOT_VERIFIED_FROM_PARENT_HISTORY");
  assert.equal(result.orders[0].positionState, "ENTRY_FILLED_EXIT_STATUS_UNVERIFIED");
  assert.equal(result.noTransactionsSubmitted, true);
});

test("reconciliation does not confuse a child exit fill with the parent entry fill", () => {
  const result = reconcileOtocoHistory({
    walletAddress: wallet,
    tokenMint: mint,
    history: { orders: [{
      id: "parent-tp", userPubkey: wallet, orderType: "otoco",
      outputMint: mint, orderState: "filled", rawState: "fill_success",
      events: [{ type: "fill", state: "success", orderContext: "take_profit" }]
    }] }
  });
  const order = result.orders[0];
  assert.equal(order.entryFillEventObserved, false);
  assert.equal(order.takeProfitFillObserved, true);
  assert.equal(order.stopLossFillObserved, false);
  assert.equal(order.exitFillStatus, "TAKE_PROFIT_FILL_OBSERVED");
  assert.equal(order.exitProtection, "NOT_VERIFIED_FROM_PARENT_HISTORY");
  assert.equal(order.positionState, "EXIT_FILL_OBSERVED");
});

test("reconciliation identifies stop-loss fill events without claiming active protection", () => {
  const result = reconcileOtocoHistory({
    walletAddress: wallet,
    tokenMint: mint,
    history: { orders: [{
      id: "parent-sl", userPubkey: wallet, orderType: "otoco",
      outputMint: mint, orderState: "filled", rawState: "fill_success",
      events: [{ type: "fill", state: "success", orderContext: "stop_loss" }]
    }] }
  });
  const order = result.orders[0];
  assert.equal(order.entryFillEventObserved, false);
  assert.equal(order.takeProfitFillObserved, false);
  assert.equal(order.stopLossFillObserved, true);
  assert.equal(order.exitFillStatus, "STOP_LOSS_FILL_OBSERVED");
  assert.equal(order.exitProtection, "NOT_VERIFIED_FROM_PARENT_HISTORY");
  assert.equal(order.positionState, "EXIT_FILL_OBSERVED");
});

test("reconciliation only marks buy contexts as entry fills", () => {
  const result = reconcileOtocoHistory({
    walletAddress: wallet,
    tokenMint: mint,
    history: { orders: [{
      id: "parent-buy", userPubkey: wallet, orderType: "otoco",
      outputMint: mint, orderState: "filled", rawState: "fill_success",
      events: [{ type: "fill", state: "success", orderContext: "buy_below" }]
    }] }
  });
  assert.equal(result.orders[0].entryFillEventObserved, true);
  assert.equal(result.orders[0].exitFillStatus, "NO_EXIT_FILL_OBSERVED");
  assert.equal(result.orders[0].exitProtection, "NOT_VERIFIED_FROM_PARENT_HISTORY");
  assert.equal(result.orders[0].positionState, "ENTRY_FILLED_EXIT_STATUS_UNVERIFIED");
});

test("reconciliation ignores unrelated wallet and token orders", () => {
  const result = reconcileOtocoHistory({
    walletAddress: wallet, tokenMint: mint,
    history: { orders: [
      { userPubkey: "other", orderType: "otoco", outputMint: mint },
      { userPubkey: wallet, orderType: "single", outputMint: mint },
      { userPubkey: wallet, orderType: "otoco", outputMint: "other-mint" }
    ] }
  });
  assert.equal(result.matchingOrderCount, 0);
});
