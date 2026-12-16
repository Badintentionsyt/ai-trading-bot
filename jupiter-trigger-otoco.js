"use strict";

/*
 * Predator X — Jupiter Trigger V2 OTOCO planning only.
 *
 * Funds USDC into the Privy vault. Jupiter's parent trigger buys the token
 * when its USD price crosses below the configured entry level; only after
 * that fill does Jupiter activate the TP/SL OCO on the acquired token.
 *
 * This module never authenticates, signs, deposits, creates, cancels, or
 * submits an order. It only validates and returns request payloads.
 */

const { PublicKey } = require("@solana/web3.js");

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEFAULT_STOP_LOSS_PERCENT = 15;
const DEFAULT_TAKE_PROFIT_PERCENT = 30;
const MIN_ORDER_USD = 10;
const MAX_TRADE_USD = 20;

function validMint(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "_REQUIRED");
  try { return new PublicKey(value).toBase58(); }
  catch { throw new Error(name + "_INVALID"); }
}

function positive(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(name + "_INVALID");
  return n;
}

function pricesAtTrigger({ triggerPriceUsd, stopLossPercent = DEFAULT_STOP_LOSS_PERCENT,
  takeProfitPercent = DEFAULT_TAKE_PROFIT_PERCENT }) {
  const entry = positive(triggerPriceUsd, "TRIGGER_PRICE");
  const stop = positive(stopLossPercent, "STOP_LOSS_PERCENT");
  const take = positive(takeProfitPercent, "TAKE_PROFIT_PERCENT");
  if (stop >= 100) throw new Error("STOP_LOSS_PERCENT_MUST_BE_BELOW_100");
  return Object.freeze({
    referenceEntryPriceUsd: entry,
    slPriceUsd: Number((entry * (1 - stop / 100)).toPrecision(12)),
    tpPriceUsd: Number((entry * (1 + take / 100)).toPrecision(12)),
    stopLossPercent: stop,
    takeProfitPercent: take
  });
}

function validateSlippage(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 10000) {
    throw new Error(name + "_MUST_BE_INTEGER_0_TO_10000");
  }
  return value;
}

function buildOtocoPlan({
  walletAddress,
  tokenMint,
  usdcAmountRaw,
  triggerPriceUsd,
  stopLossPercent = DEFAULT_STOP_LOSS_PERCENT,
  takeProfitPercent = DEFAULT_TAKE_PROFIT_PERCENT,
  expiresAt,
  estimatedOrderValueUsd,
  slippageBps,
  tpSlippageBps,
  slSlippageBps
}) {
  const wallet = validMint(walletAddress, "WALLET");
  const mint = validMint(tokenMint, "TOKEN_MINT");
  if (mint === USDC_MINT) throw new Error("TOKEN_MINT_MUST_DIFFER_FROM_USDC");

  const raw = String(usdcAmountRaw);
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) throw new Error("USDC_AMOUNT_INVALID");

  // Derive the actual USDC notional from the raw six-decimal amount; never
  // trust a separately supplied USD estimate to enforce the hard trade cap.
  const value = Number(BigInt(raw)) / 1_000_000;
  if (value < MIN_ORDER_USD) throw new Error("JUPITER_TRIGGER_MINIMUM_10_USD");
  if (value > MAX_TRADE_USD) throw new Error("TRADE_EXCEEDS_20_USD_CAP");
  if (estimatedOrderValueUsd != null) {
    const estimate = positive(estimatedOrderValueUsd, "ORDER_VALUE");
    if (Math.abs(estimate - value) > 0.01) throw new Error("ORDER_VALUE_ESTIMATE_MISMATCH");
  }
  const expiry = Number(expiresAt);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) {
    throw new Error("EXPIRY_MUST_BE_A_FUTURE_TIMESTAMP");
  }

  const slippage = validateSlippage(slippageBps, "PARENT_SLIPPAGE_BPS");
  const tpSlippage = validateSlippage(tpSlippageBps, "TP_SLIPPAGE_BPS");
  const slSlippage = validateSlippage(slSlippageBps, "SL_SLIPPAGE_BPS");
  const prices = pricesAtTrigger({ triggerPriceUsd, stopLossPercent, takeProfitPercent });
  const deposit = Object.freeze({
    inputMint: USDC_MINT,
    outputMint: mint,
    userAddress: wallet,
    amount: raw,
    orderType: "price",
    orderSubType: "otoco"
  });
  const order = Object.freeze({
    orderType: "otoco",
    userPubkey: wallet,
    inputMint: USDC_MINT,
    outputMint: mint,
    inputAmount: raw,
    triggerMint: mint,
    triggerCondition: "below",
    triggerPriceUsd: prices.referenceEntryPriceUsd,
    tpPriceUsd: prices.tpPriceUsd,
    slPriceUsd: prices.slPriceUsd,
    slippageBps: slippage,
    tpSlippageBps: tpSlippage,
    slSlippageBps: slSlippage,
    expiresAt: expiry
  });

  return Object.freeze({
    mode: "OTOCO_PLAN_ONLY",
    liveExecution: false,
    custody: "JUPITER_PRIVY_VAULT",
    api: "JUPITER_TRIGGER_V2",
    depositEndpoint: "/trigger/v2/deposit/craft",
    createOrderEndpoint: "/trigger/v2/orders/price",
    tokenMint: mint,
    usdcAmountRaw: raw,
    estimatedOrderValueUsd: value,
    prices,
    deposit,
    order,
    requiresExplicitApproval: true,
    slippageConfigurationRequired: true,
    warning: "Planning only. Entry is conditional, not an immediate market buy. TP/SL levels are anchored to the trigger price, not guaranteed actual fill price. No wallet authentication, signing, deposit, or order submission occurs."
  });
}

module.exports = { USDC_MINT, DEFAULT_STOP_LOSS_PERCENT,
  DEFAULT_TAKE_PROFIT_PERCENT, MIN_ORDER_USD, MAX_TRADE_USD,
  pricesAtTrigger, validateSlippage, buildOtocoPlan };
