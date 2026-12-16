"use strict";

/*
 * Predator X — Jupiter Trigger V2 OCO planning only.
 *
 * Builds and validates the unsigned deposit/order payloads for a paired
 * take-profit / stop-loss exit. This module does NOT authenticate, sign,
 * deposit, create, cancel, or submit an order.
 */

const { PublicKey } = require("@solana/web3.js");

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEFAULT_STOP_LOSS_PERCENT = 15;
const DEFAULT_TAKE_PROFIT_PERCENT = 30;
const MIN_ORDER_USD = 10;

function validateMint(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(name + "_REQUIRED");
  }
  try {
    return new PublicKey(value).toBase58();
  } catch {
    throw new Error(name + "_INVALID");
  }
}

function validatePositiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(name + "_INVALID");
  return n;
}

function validateRawAmount(value) {
  const amount = String(value);
  if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) {
    throw new Error("TOKEN_AMOUNT_INVALID");
  }
  return amount;
}

function calculateOcoPrices({
  entryPriceUsd,
  stopLossPercent = DEFAULT_STOP_LOSS_PERCENT,
  takeProfitPercent = DEFAULT_TAKE_PROFIT_PERCENT
}) {
  const entry = validatePositiveNumber(entryPriceUsd, "ENTRY_PRICE");
  const stop = validatePositiveNumber(stopLossPercent, "STOP_LOSS_PERCENT");
  const take = validatePositiveNumber(takeProfitPercent, "TAKE_PROFIT_PERCENT");
  if (stop >= 100) throw new Error("STOP_LOSS_PERCENT_MUST_BE_BELOW_100");
  if (take <= 0) throw new Error("TAKE_PROFIT_PERCENT_MUST_BE_POSITIVE");

  const slPriceUsd = entry * (1 - stop / 100);
  const tpPriceUsd = entry * (1 + take / 100);
  if (!(tpPriceUsd > slPriceUsd && slPriceUsd > 0)) {
    throw new Error("OCO_PRICE_LEVELS_INVALID");
  }
  return {
    entryPriceUsd: entry,
    slPriceUsd: Number(slPriceUsd.toPrecision(12)),
    tpPriceUsd: Number(tpPriceUsd.toPrecision(12)),
    stopLossPercent: stop,
    takeProfitPercent: take
  };
}

function buildOcoPlan({
  walletAddress,
  tokenMint,
  tokenAmount,
  entryPriceUsd,
  stopLossPercent = DEFAULT_STOP_LOSS_PERCENT,
  takeProfitPercent = DEFAULT_TAKE_PROFIT_PERCENT,
  expiresAt,
  estimatedPositionValueUsd
}) {
  const wallet = validateMint(walletAddress, "WALLET");
  const mint = validateMint(tokenMint, "TOKEN_MINT");
  if (mint === USDC_MINT) throw new Error("TOKEN_MINT_MUST_DIFFER_FROM_USDC");
  const amount = validateRawAmount(tokenAmount);
  const expiry = Number(expiresAt);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) {
    throw new Error("EXPIRY_MUST_BE_A_FUTURE_TIMESTAMP");
  }
  const value = validatePositiveNumber(estimatedPositionValueUsd, "POSITION_VALUE");
  if (value < MIN_ORDER_USD) throw new Error("JUPITER_TRIGGER_MINIMUM_10_USD");

  const prices = calculateOcoPrices({
    entryPriceUsd,
    stopLossPercent,
    takeProfitPercent
  });

  // These fields mirror Jupiter Trigger API V2's documented deposit-craft body.
  const deposit = Object.freeze({
    inputMint: mint,
    outputMint: USDC_MINT,
    userAddress: wallet,
    amount,
    orderType: "price",
    orderSubType: "oco"
  });

  // This is the create-order body shape. depositRequestId and
  // depositSignedTx are intentionally absent until a real deposit-craft
  // response exists and a user explicitly approves signing/submission.
  const order = Object.freeze({
    orderType: "oco",
    userPubkey: wallet,
    inputMint: mint,
    outputMint: USDC_MINT,
    inputAmount: amount,
    triggerMint: mint,
    tpPriceUsd: prices.tpPriceUsd,
    slPriceUsd: prices.slPriceUsd,
    expiresAt: expiry
  });

  return Object.freeze({
    mode: "OCO_PLAN_ONLY",
    liveExecution: false,
    custody: "JUPITER_PRIVY_VAULT",\n    api: "JUPITER_TRIGGER_V2",\n    depositEndpoint: "/trigger/v2/deposit/craft",\n    createOrderEndpoint: "/trigger/v2/orders/price",
    tokenMint: mint,
    tokenAmount: amount,
    estimatedPositionValueUsd: value,
    prices,
    deposit,
    order,
    requiresExplicitApproval: true,
    warning: "Planning only. No wallet authentication, transaction signing, deposit, or order submission occurs."
  });
}

module.exports = {
  USDC_MINT,
  DEFAULT_STOP_LOSS_PERCENT,
  DEFAULT_TAKE_PROFIT_PERCENT,
  MIN_ORDER_USD,
  calculateOcoPrices,
  buildOcoPlan
};
