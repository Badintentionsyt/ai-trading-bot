"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOtocoPlan } = require("../jupiter-trigger-otoco");
const { buildOtocoPreview, reconcileOtocoHistory, reconcileOtocoChildren } = require("../jupiter-trigger-reconcile");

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


test("child reconciliation reports a possible OCO candidate but never claims the link is verified", () => {
  const parent = {
    id: "parent-otoco", userPubkey: wallet, privyWalletPubkey: "vault-1",
    orderType: "otoco", orderState: "filled", rawState: "fill_success",
    inputMint: "USDC_MINT", outputMint: mint, outputAmount: "12345", updatedAt: 200
  };
  const result = reconcileOtocoChildren({
    parentOrder: parent,
    walletAddress: wallet,
    history: { orders: [
      {
        id: "possible-child", userPubkey: wallet, privyWalletPubkey: "vault-1",
        orderType: "oco", orderState: "open", rawState: "open",
        inputMint: mint, outputMint: "USDC_MINT", initialInputAmount: "12345", createdAt: 201, updatedAt: 202
      },
      {
        id: "wrong-vault", userPubkey: wallet, privyWalletPubkey: "other-vault",
        orderType: "oco", orderState: "open",
        inputMint: mint, outputMint: "USDC_MINT", initialInputAmount: "12345", createdAt: 201
      },
      {
        id: "too-early", userPubkey: wallet, privyWalletPubkey: "vault-1",
        orderType: "oco", orderState: "open",
        inputMint: mint, outputMint: "USDC_MINT", initialInputAmount: "12345", createdAt: 100
      },
      {
        id: "wrong-direction", userPubkey: wallet, privyWalletPubkey: "vault-1",
        orderType: "oco", orderState: "open",
        inputMint: "USDC_MINT", outputMint: mint, initialInputAmount: "12345", createdAt: 201
      }
    ] }
  });
  assert.equal(result.candidateCount, 1);
  assert.equal(result.candidates[0].id, "possible-child");
  assert.equal(result.candidates[0].relationship, "UNLINKED_CANDIDATE_NOT_PROVEN_CHILD");
  assert.equal(result.childProtectionStatus, "POSSIBLE_ACTIVE_OCO_FOUND_RELATION_UNVERIFIED");
  assert.equal(result.relationVerified, false);
});

test("child reconciliation refuses to claim active protection when parent is not filled", () => {
  const result = reconcileOtocoChildren({
    parentOrder: {
      id: "waiting-parent", userPubkey: wallet, orderType: "otoco",
      orderState: "open", inputMint: "USDC_MINT", outputMint: mint
    },
    walletAddress: wallet,
    history: { orders: [{
      id: "candidate", userPubkey: wallet, orderType: "oco",
      orderState: "open", inputMint: mint, outputMint: "USDC_MINT"
    }] }
  });
  assert.equal(result.parentFilled, false);
  assert.equal(result.candidateCount, 0);
  assert.equal(result.childProtectionStatus, "NOT_ACTIVE_PARENT_NOT_FILLED");
  assert.equal(result.relationVerified, false);
});

test("child reconciliation does not treat missing timestamps or vault ids as proof", () => {
  const result = reconcileOtocoChildren({
    parentOrder: {
      id: "parent-no-time", userPubkey: wallet, privyWalletPubkey: "vault-1",
      orderType: "otoco", orderState: "filled",
      inputMint: "USDC_MINT", outputMint: mint, outputAmount: "12345"
    },
    walletAddress: wallet,
    history: { orders: [{
      id: "unlinked", userPubkey: wallet, privyWalletPubkey: "vault-1",
      orderType: "oco", orderState: "open",
      inputMint: mint, outputMint: "USDC_MINT", initialInputAmount: "12345"
    }] }
  });
  assert.equal(result.candidateCount, 1);
  assert.equal(result.relationVerified, false);
  assert.equal(result.childProtectionStatus, "POSSIBLE_ACTIVE_OCO_FOUND_RELATION_UNVERIFIED");
});

test("child reconciliation rejects a parent from a different wallet", () => {
  assert.throws(() => reconcileOtocoChildren({
    parentOrder: {
      id: "foreign-parent", userPubkey: "other-wallet", orderType: "otoco",
      orderState: "filled", inputMint: "USDC_MINT", outputMint: mint
    },
    walletAddress: wallet,
    history: { orders: [] }
  }), /OTOCO_PARENT_IDENTITY_INVALID/);
});


test("child reconciliation refuses candidates when the parent vault identity is missing", () => {
  const result = reconcileOtocoChildren({
    parentOrder: {
      id: "parent-no-vault", userPubkey: wallet, orderType: "otoco",
      orderState: "filled", inputMint: "USDC_MINT", outputMint: mint
    },
    walletAddress: wallet,
    history: { orders: [{
      id: "candidate", userPubkey: wallet, privyWalletPubkey: "vault-1",
      orderType: "oco", orderState: "open",
      inputMint: mint, outputMint: "USDC_MINT"
    }] }
  });
  assert.equal(result.candidateCount, 0);
  assert.equal(result.childProtectionStatus, "PARENT_VAULT_IDENTITY_UNAVAILABLE");
  assert.equal(result.relationVerified, false);
});

test("child reconciliation rejects same-vault OCO records with the wrong output amount", () => {
  const result = reconcileOtocoChildren({
    parentOrder: {
      id: "parent-amount", userPubkey: wallet, privyWalletPubkey: "vault-1",
      orderType: "otoco", orderState: "filled", rawState: "fill_success",
      inputMint: "USDC_MINT", outputMint: mint, outputAmount: "12345", updatedAt: 200
    },
    walletAddress: wallet,
    history: { orders: [{
      id: "wrong-amount", userPubkey: wallet, privyWalletPubkey: "vault-1",
      orderType: "oco", orderState: "open", inputMint: mint,
      outputMint: "USDC_MINT", initialInputAmount: "12344", createdAt: 201
    }] }
  });
  assert.equal(result.candidateCount, 0);
  assert.equal(result.childProtectionStatus, "NO_POTENTIAL_CHILD_RECORD_FOUND");
  assert.equal(result.relationVerified, false);
});
