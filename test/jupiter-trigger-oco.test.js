"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  USDC_MINT,
  calculateOcoPrices,
  buildOcoPlan
} = require("../jupiter-trigger-oco");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const TOKEN = "So11111111111111111111111111111111111111112";

test("calculates default 15% stop and 30% take-profit levels", () => {
  const prices = calculateOcoPrices({ entryPriceUsd: 2 });
  assert.equal(prices.slPriceUsd, 1.7);
  assert.equal(prices.tpPriceUsd, 2.6);
});

test("builds matching OCO deposit and order payloads without execution", () => {
  const plan = buildOcoPlan({
    walletAddress: WALLET,
    tokenMint: TOKEN,
    tokenAmount: "2500000",
    entryPriceUsd: 2,
    expiresAt: Date.now() + 86400000,
    estimatedPositionValueUsd: 20
  });

  assert.equal(plan.mode, "OCO_PLAN_ONLY");
  assert.equal(plan.liveExecution, false);
  assert.equal(plan.custody, "JUPITER_PRIVY_VAULT");
  assert.equal(plan.deposit.orderType, "price");
  assert.equal(plan.deposit.orderSubType, "oco");
  assert.equal(plan.order.orderType, "oco");
  assert.equal(plan.order.inputAmount, "2500000");
  assert.equal(plan.order.inputMint, TOKEN);
  assert.equal(plan.order.outputMint, USDC_MINT);
  assert.equal(plan.order.slPriceUsd, 1.7);
  assert.equal(plan.order.tpPriceUsd, 2.6);
  assert.equal(plan.order.triggerMint, TOKEN);
  assert.equal(plan.order.userPubkey, WALLET);
  assert.equal(plan.order.expiresAt > Date.now(), true);
  assert.equal("depositRequestId" in plan.order, false);
  assert.equal("depositSignedTx" in plan.order, false);
  assert.equal(plan.deposit.orderSubType, "oco");
  assert.equal(plan.requiresExplicitApproval, true);
});

test("rejects positions below Jupiter's documented $10 minimum", () => {
  assert.throws(() => buildOcoPlan({
    walletAddress: WALLET,
    tokenMint: TOKEN,
    tokenAmount: "100",
    entryPriceUsd: 2,
    expiresAt: Date.now() + 86400000,
    estimatedPositionValueUsd: 9.99
  }), /MINIMUM_10_USD/);
});

test("rejects invalid stop-loss and expired orders", () => {
  assert.throws(() => calculateOcoPrices({
    entryPriceUsd: 2,
    stopLossPercent: 100
  }), /BELOW_100/);

  assert.throws(() => buildOcoPlan({
    walletAddress: WALLET,
    tokenMint: TOKEN,
    tokenAmount: "100",
    entryPriceUsd: 2,
    expiresAt: Date.now() - 1,
    estimatedPositionValueUsd: 20
  }), /FUTURE_TIMESTAMP/);
});
