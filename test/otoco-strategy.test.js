"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCandidateOtocoPlan } = require("../otoco-strategy");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const ENV = {
  PREDATOR_X_ENTRY_PULLBACK_PERCENT: "2",
  PREDATOR_X_PARENT_SLIPPAGE_BPS: "100",
  PREDATOR_X_TP_SLIPPAGE_BPS: "150",
  PREDATOR_X_SL_SLIPPAGE_BPS: "200"
};

test("builds a plan-only OTOCO entry with explicit pullback and slippage settings", () => {
  const now = Date.now();
  const plan = buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: ENV,
    now
  });
  assert.equal(plan.mode, "OTOCO_PLAN_ONLY");
  assert.equal(plan.liveExecution, false);
  assert.equal(plan.usdcAmountRaw, "20000000");
  assert.equal(plan.order.triggerCondition, "below");
  assert.equal(plan.order.triggerPriceUsd, 0.098);
  assert.equal(plan.order.slippageBps, 100);
  assert.equal(plan.order.tpSlippageBps, 150);
  assert.equal(plan.order.slSlippageBps, 200);
  assert.equal(plan.order.expiresAt, now + 24 * 60 * 60 * 1000);
});

test("refuses to build an OTOCO plan when strategy or slippage settings are missing", () => {
  assert.throws(() => buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: {}
  }), /PREDATOR_X_ENTRY_PULLBACK_PERCENT/);

  assert.throws(() => buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: { ...ENV, PREDATOR_X_SL_SLIPPAGE_BPS: undefined }
  }), /PREDATOR_X_SL_SLIPPAGE_BPS_REQUIRED/);
});

test("rejects invalid pullback, slippage, and expiry settings", () => {
  assert.throws(() => buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: { ...ENV, PREDATOR_X_ENTRY_PULLBACK_PERCENT: "21" }
  }), /PREDATOR_X_ENTRY_PULLBACK_PERCENT/);

  assert.throws(() => buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: { ...ENV, PREDATOR_X_TP_SLIPPAGE_BPS: "10001" }
  }), /TP_SLIPPAGE_BPS/);

  assert.throws(() => buildCandidateOtocoPlan({
    token: { address: MINT, price: 0.1 },
    walletAddress: WALLET,
    env: { ...ENV, PREDATOR_X_OTOCO_EXPIRY_HOURS: "73" }
  }), /EXPIRY_HOURS/);
});
