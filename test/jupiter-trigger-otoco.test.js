"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { USDC_MINT, buildOtocoPlan, pricesAtTrigger } = require("../jupiter-trigger-otoco");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const TOKEN = "So11111111111111111111111111111111111111112";

test("computes 15% stop and 30% take-profit from the parent trigger price", () => {
  const p = pricesAtTrigger({ triggerPriceUsd: 2 });
  assert.equal(p.slPriceUsd, 1.7);
  assert.equal(p.tpPriceUsd, 2.6);
});

test("builds OTOCO with USDC parent entry and token-denominated child OCO", () => {
  const plan = buildOtocoPlan({
    walletAddress: WALLET, tokenMint: TOKEN, usdcAmountRaw: "20000000",
    triggerPriceUsd: 2, expiresAt: Date.now() + 86400000,
    estimatedOrderValueUsd: 20,
    slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 100
  });
  assert.equal(plan.mode, "OTOCO_PLAN_ONLY");
  assert.equal(plan.liveExecution, false);
  assert.equal(plan.deposit.inputMint, USDC_MINT);
  assert.equal(plan.deposit.outputMint, TOKEN);
  assert.equal(plan.deposit.orderType, "price");
  assert.equal(plan.deposit.orderSubType, "otoco");
  assert.equal(plan.order.orderType, "otoco");
  assert.equal(plan.order.inputMint, USDC_MINT);
  assert.equal(plan.order.outputMint, TOKEN);
  assert.equal(plan.order.inputAmount, "20000000");
  assert.equal(plan.order.triggerMint, TOKEN);
  assert.equal(plan.order.triggerCondition, "below");
  assert.equal(plan.order.triggerPriceUsd, 2);
  assert.equal(plan.order.slPriceUsd, 1.7);
  assert.equal(plan.order.slippageBps, 100);
  assert.equal(plan.order.tpSlippageBps, 100);
  assert.equal(plan.order.slSlippageBps, 100);
  assert.equal(plan.order.tpPriceUsd, 2.6);
  assert.equal(plan.requiresExplicitApproval, true);
  assert.equal(plan.slippageConfigurationRequired, true);
  assert.equal("depositRequestId" in plan.order, false);
  assert.equal("depositSignedTx" in plan.order, false);
});

test("rejects a trade above the fixed $20 limit", () => {
  assert.throws(() => buildOtocoPlan({
    walletAddress: WALLET, tokenMint: TOKEN, usdcAmountRaw: "20000001",
    triggerPriceUsd: 2, expiresAt: Date.now() + 86400000,
    estimatedOrderValueUsd: 20.01,
    slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 100
  }), /20_USD_CAP/);
});

test("rejects less than Jupiter's $10 minimum and invalid expiry", () => {
  assert.throws(() => buildOtocoPlan({
    walletAddress: WALLET, tokenMint: TOKEN, usdcAmountRaw: "9000000",
    triggerPriceUsd: 2, expiresAt: Date.now() + 86400000,
    estimatedOrderValueUsd: 9,
    slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 100
  }), /MINIMUM_10_USD/);
  assert.throws(() => buildOtocoPlan({
    walletAddress: WALLET, tokenMint: TOKEN, usdcAmountRaw: "20000000",
    triggerPriceUsd: 2, expiresAt: Date.now() - 1,
    estimatedOrderValueUsd: 20,
    slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 100
  }), /FUTURE_TIMESTAMP/);
});

test("requires explicit bounded slippage for parent, TP, and SL", () => {
  const base = {
    walletAddress: WALLET, tokenMint: TOKEN, usdcAmountRaw: "20000000",
    triggerPriceUsd: 2, expiresAt: Date.now() + 86400000,
    estimatedOrderValueUsd: 20
  };
  assert.throws(() => buildOtocoPlan(base), /PARENT_SLIPPAGE_BPS/);
  assert.throws(() => buildOtocoPlan({ ...base, slippageBps: 100, tpSlippageBps: 100, slSlippageBps: 10001 }), /SL_SLIPPAGE_BPS/);
});
