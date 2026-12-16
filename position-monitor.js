"use strict";

const { SOL_MINT } = require("./trade-coordinator");

const LAMPORTS_PER_SOL = 1_000_000_000;

async function fetchSolUsdPrice({ fetchImpl = global.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("SOL_PRICE_FETCH_UNAVAILABLE");
  }
  const response = await fetchImpl(
    "https://api.dexscreener.com/latest/dex/tokens/" + SOL_MINT,
    { signal: AbortSignal.timeout(10000) }
  );
  if (!response.ok) throw new Error("SOL_PRICE_HTTP_" + response.status);
  const data = await response.json();
  const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
  const candidates = pairs.filter(pair =>
    pair.chainId === "solana" &&
    pair.baseToken?.address === SOL_MINT &&
    Number.isFinite(Number(pair.priceUsd)) &&
    Number(pair.priceUsd) > 0 &&
    Number(pair.liquidity?.usd) > 0
  );
  candidates.sort((a, b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
  if (!candidates.length) throw new Error("SOL_USD_PRICE_NOT_FOUND");
  return Number(candidates[0].priceUsd);
}

function positiveFinite(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(name + "_INVALID");
  }
  return parsed;
}

class PositionMonitor {
  constructor({
    riskManager,
    executor,
    walletAddress,
    solUsdPriceProvider,
    stopLossPercent = 15,
    takeProfitPercent = 30
  }) {
    if (!riskManager || typeof riskManager.getPositions !== "function" ||
        typeof riskManager.updateMark !== "function") {
      throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
    }
    if (!executor || typeof executor.getOrder !== "function") {
      throw new Error("JUPITER_QUOTE_EXECUTOR_REQUIRED");
    }
    if (typeof solUsdPriceProvider !== "function") {
      throw new Error("SOL_USD_PRICE_PROVIDER_REQUIRED");
    }
    this.riskManager = riskManager;
    this.executor = executor;
    this.walletAddress = walletAddress;
    this.solUsdPriceProvider = solUsdPriceProvider;
    this.stopLossPercent = positiveFinite(stopLossPercent, "STOP_LOSS_PERCENT");
    this.takeProfitPercent = positiveFinite(takeProfitPercent, "TAKE_PROFIT_PERCENT");
    if (this.stopLossPercent >= 100) throw new Error("STOP_LOSS_PERCENT_INVALID");
  }

  async checkPosition(position, solUsdPrice) {
    const tokenAmount = String(position.tokenAmount || "");
    if (!/^\d+$/.test(tokenAmount) || BigInt(tokenAmount) <= 0n) {
      throw new Error("POSITION_TOKEN_AMOUNT_INVALID");
    }

    const quote = await this.executor.getOrder({
      inputMint: position.mint,
      outputMint: SOL_MINT,
      amount: tokenAmount,
      taker: this.walletAddress
    });

    if (String(quote.response.inAmount) !== tokenAmount) {
      throw new Error("POSITION_MARK_INPUT_MISMATCH");
    }
    const outLamports = String(quote.response.outAmount || "");
    if (!/^\d+$/.test(outLamports) || BigInt(outLamports) <= 0n) {
      throw new Error("POSITION_MARK_QUOTE_INVALID");
    }

    const valueUsd = (Number(BigInt(outLamports)) / LAMPORTS_PER_SOL) * solUsdPrice;
    if (!Number.isFinite(valueUsd) || valueUsd < 0) {
      throw new Error("POSITION_MARK_VALUE_INVALID");
    }

    const state = await this.riskManager.updateMark(position.mint, valueUsd);
    const pnlPercent = ((valueUsd - position.costUsd) / position.costUsd) * 100;
    let signal = "HOLD";
    if (pnlPercent <= -this.stopLossPercent) signal = "STOP_LOSS";
    else if (pnlPercent >= this.takeProfitPercent) signal = "TAKE_PROFIT";

    return {
      mint: position.mint,
      symbol: position.symbol,
      costUsd: position.costUsd,
      estimatedValueUsd: Number(valueUsd.toFixed(4)),
      estimatedPnlUsd: Number((valueUsd - position.costUsd).toFixed(4)),
      estimatedPnlPercent: Number(pnlPercent.toFixed(2)),
      signal,
      execution: "NOT_EXECUTED",
      riskState: state
    };
  }

  async monitorAll() {
    const positions = await this.riskManager.getPositions();
    if (!positions.length) {
      return { checked: 0, results: [], warning: "NO_OPEN_POSITIONS" };
    }

    const solUsdPrice = positiveFinite(
      await this.solUsdPriceProvider(),
      "SOL_USD_PRICE"
    );

    const results = [];
    for (const position of positions) {
      try {
        results.push(await this.checkPosition(position, solUsdPrice));
      } catch (error) {
        results.push({
          mint: position.mint,
          symbol: position.symbol,
          signal: "MARK_UNAVAILABLE",
          execution: "NOT_EXECUTED",
          error: error.message
        });
      }
    }

    return {
      checked: positions.length,
      solUsdPrice,
      results,
      warning: "This monitor is advisory and never submits a sale. Automatic exits depend on Jupiter activating the OTOCO child OCO after the parent buy fills; the history reconciler can only infer child linkage from a unique wallet/vault/mint/amount/time match because Jupiter exposes no direct parent-child ID. Never treat a quote signal as an executed exit."
    };
  }
}

module.exports = { PositionMonitor, LAMPORTS_PER_SOL, fetchSolUsdPrice };
