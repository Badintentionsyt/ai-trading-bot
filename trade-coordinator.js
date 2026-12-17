"use strict";

/*
 * Predator X trade coordinator — quote and risk preflight only.
 *
 * This module intentionally does not sign or submit transactions.
 * It prepares a $20 SOL-denominated entry and checks that Jupiter can
 * also quote a reverse route before any live execution is considered.
 */

const { PublicKey } = require("@solana/web3.js");

const SOL_MINT = "So11111111111111111111111111111111111111112";
const LAMPORTS_PER_SOL = 1_000_000_000;
const TRADE_SIZE_USD = 20;
const MAX_ROUND_TRIP_LOSS_PERCENT = 5;

function positiveNumber(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(name + " must be a positive finite number.");
  }
  return parsed;
}

function validateMint(value, name = "token mint") {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(name + " is required.");
  }
  try {
    new PublicKey(value);
  } catch {
    throw new Error(name + " is not a valid Solana public key.");
  }
  if (value === SOL_MINT) throw new Error("Token mint cannot be wrapped SOL.");
  return value;
}

function calculateSolLamports(usdAmount, solUsdPrice) {
  const usd = positiveNumber(usdAmount, "USD amount");
  const price = positiveNumber(solUsdPrice, "SOL/USD price");
  const lamports = Math.floor((usd / price) * LAMPORTS_PER_SOL);
  if (!Number.isSafeInteger(lamports) || lamports <= 0) {
    throw new Error("Calculated SOL amount is outside the supported range.");
  }
  const actualUsd = (lamports / LAMPORTS_PER_SOL) * price;
  if (actualUsd > usd + 1e-9) {
    throw new Error("Calculated SOL input exceeds the USD trade limit.");
  }
  return { lamports: String(lamports), estimatedUsd: actualUsd };
}

class TradeCoordinator {
  constructor({ executor, riskManager, mintSafetyChecker, walletAddress }) {
    if (!executor || typeof executor.getOrder !== "function") {
      throw new Error("A Jupiter quote executor is required.");
    }
    if (!riskManager || typeof riskManager.canOpen !== "function") {
      throw new Error("A persistent risk manager is required.");
    }
    if (!mintSafetyChecker || typeof mintSafetyChecker.checkMint !== "function") {
      throw new Error("An SPL mint safety checker is required.");
    }
    this.executor = executor;
    this.riskManager = riskManager;
    this.mintSafetyChecker = mintSafetyChecker;
    this.walletAddress = new PublicKey(walletAddress).toBase58();
  }

  async prepareEntry({ token, solUsdPrice }) {
    if (!token || token.eligible !== true) {
      throw new Error("TOKEN_NOT_ELIGIBLE");
    }
    const mint = validateMint(token.address);
    const mintSafety = await this.mintSafetyChecker.checkMint(mint);
    if (!mintSafety || mintSafety.safeForPreflight !== true) {
      throw new Error("MINT_SAFETY_CHECK_FAILED");
    }
    const { lamports, estimatedUsd } = calculateSolLamports(
      TRADE_SIZE_USD,
      solUsdPrice
    );

    const risk = await this.riskManager.canOpen({
      mint,
      symbol: token.symbol || "UNKNOWN",
      costUsd: estimatedUsd
    });
    if (!risk || risk.ok !== true) {
      throw new Error("RISK_REJECTED: " + (risk?.reason || "UNKNOWN"));
    }

    const buyOrder = await this.executor.getOrder({
      inputMint: SOL_MINT,
      outputMint: mint,
      amount: lamports,
      taker: this.walletAddress
    });

    const buy = buyOrder.response;
    if (String(buy.inAmount) !== lamports) {
      throw new Error("BUY_QUOTE_INPUT_MISMATCH");
    }
    const tokenOut = String(buy.outAmount || "");
    if (!/^\d+$/.test(tokenOut) || BigInt(tokenOut) <= 0n) {
      throw new Error("BUY_QUOTE_HAS_INVALID_TOKEN_OUTPUT");
    }

    // A reverse quote is only a preflight check, not a sellability guarantee.
    const sellOrder = await this.executor.getOrder({
      inputMint: mint,
      outputMint: SOL_MINT,
      amount: tokenOut,
      taker: this.walletAddress
    });
    if (String(sellOrder.response.inAmount) !== tokenOut) {
      throw new Error("REVERSE_SELL_INPUT_MISMATCH");
    }
    const solOut = String(sellOrder.response.outAmount || "");
    if (!/^\d+$/.test(solOut) || BigInt(solOut) <= 0n) {
      throw new Error("REVERSE_SELL_QUOTE_INVALID");
    }
    const minimumSolBack = (BigInt(lamports) * BigInt(100 - MAX_ROUND_TRIP_LOSS_PERCENT)) / 100n;
    if (BigInt(solOut) < minimumSolBack) {
      throw new Error("ROUND_TRIP_COST_TOO_HIGH");
    }

    return Object.freeze({
      mode: "QUOTE_ONLY",
      liveExecution: false,
      mint,
      wallet: this.walletAddress,
      tradeSizeUsd: TRADE_SIZE_USD,
      solUsdPrice: Number(solUsdPrice),
      estimatedInputUsd: Number(estimatedUsd.toFixed(8)),
      inputLamports: lamports,
      estimatedTokenOut: tokenOut,
      estimatedSolBack: solOut,
      mintSafety,
      buyOrder,
      reverseSellOrder: sellOrder,
      warning: "Quotes expire and a reverse quote does not guarantee a future exit."
    });
  }

  async prepareExit({ mint, tokenAmount }) {
    const validMint = validateMint(mint);
    if (typeof tokenAmount !== "string" || !/^\d+$/.test(tokenAmount) || BigInt(tokenAmount) <= 0n) {
      throw new Error("EXIT_TOKEN_AMOUNT_INVALID");
    }

    const order = await this.executor.getOrder({
      inputMint: validMint,
      outputMint: SOL_MINT,
      amount: tokenAmount,
      taker: this.walletAddress
    });

    return Object.freeze({
      mode: "QUOTE_ONLY",
      liveExecution: false,
      mint: validMint,
      wallet: this.walletAddress,
      tokenAmount,
      estimatedSolOut: String(order.response.outAmount),
      sellOrder: order,
      warning: "This is a quote only; no tokens have been sold."
    });
  }
}

module.exports = {
  TradeCoordinator,
  calculateSolLamports,
  SOL_MINT,
  TRADE_SIZE_USD,
  MAX_ROUND_TRIP_LOSS_PERCENT
};
