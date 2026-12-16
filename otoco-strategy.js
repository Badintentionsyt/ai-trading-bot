"use strict";

const { buildOtocoPlan, MAX_TRADE_USD } = require("./jupiter-trigger-otoco");
const { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require("./jupiter-token-safety");

const USDC_DECIMALS = 6;
const DEFAULT_EXPIRY_HOURS = 24;

function readIntegerSetting(env, name) {
  const raw = env[name];
  if (raw == null || raw === "") throw new Error(name + "_REQUIRED");
  if (!/^\d+$/.test(String(raw))) throw new Error(name + "_MUST_BE_INTEGER");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 500) {
    throw new Error(name + "_MUST_BE_1_TO_500_BPS");
  }
  return value;
}

function buildCandidateOtocoPlan({
  token,
  walletAddress,
  env = process.env,
  now = Date.now(),
  tokenProgram = SPL_TOKEN_PROGRAM_ID
}) {
  if (!token || typeof token !== "object") throw new Error("TOKEN_REQUIRED");
  if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(tokenProgram)) {
    throw new Error("TOKEN_PROGRAM_UNSUPPORTED_FOR_OTOCO");
  }
  const marketPrice = Number(token.price);
  if (!Number.isFinite(marketPrice) || marketPrice <= 0) {
    throw new Error("TOKEN_MARKET_PRICE_INVALID");
  }

  const pullback = Number(env.PREDATOR_X_ENTRY_PULLBACK_PERCENT);
  if (!Number.isFinite(pullback) || pullback <= 0 || pullback > 20) {
    throw new Error("PREDATOR_X_ENTRY_PULLBACK_PERCENT_MUST_BE_0_TO_20");
  }

  const parentSlippageBps = readIntegerSetting(env, "PREDATOR_X_PARENT_SLIPPAGE_BPS");
  const takeProfitSlippageBps = readIntegerSetting(env, "PREDATOR_X_TP_SLIPPAGE_BPS");
  const stopLossSlippageBps = readIntegerSetting(env, "PREDATOR_X_SL_SLIPPAGE_BPS");

  const expiryHours = env.PREDATOR_X_OTOCO_EXPIRY_HOURS == null ||
    env.PREDATOR_X_OTOCO_EXPIRY_HOURS === ""
    ? DEFAULT_EXPIRY_HOURS
    : Number(env.PREDATOR_X_OTOCO_EXPIRY_HOURS);
  if (!Number.isInteger(expiryHours) || expiryHours < 1 || expiryHours > 72) {
    throw new Error("PREDATOR_X_OTOCO_EXPIRY_HOURS_MUST_BE_1_TO_72");
  }

  const triggerPriceUsd = Number((marketPrice * (1 - pullback / 100)).toPrecision(12));
  const usdcAmountRaw = String(MAX_TRADE_USD * (10 ** USDC_DECIMALS));
  const plan = buildOtocoPlan({
    walletAddress,
    tokenMint: token.address,
    usdcAmountRaw,
    triggerPriceUsd,
    expiresAt: now + expiryHours * 60 * 60 * 1000,
    slippageBps: parentSlippageBps,
    tpSlippageBps: takeProfitSlippageBps,
    slSlippageBps: stopLossSlippageBps
  });
  return Object.freeze({ ...plan, tokenProgram });
}

module.exports = { buildCandidateOtocoPlan, DEFAULT_EXPIRY_HOURS, USDC_DECIMALS };
