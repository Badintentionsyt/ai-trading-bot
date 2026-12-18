"use strict";

const { SOL_MINT } = require("./trade-coordinator");
const { safeErrorCode } = require("./runtime-hardening");

const LAMPORTS_PER_SOL = 1_000_000_000;

async function fetchSolUsdPrice({
  fetchImpl = global.fetch,
  requestTimeoutMs = 10_000,
  minimumLiquidityUsd = 1_000,
  maxPairs = 5_000,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("SOL_PRICE_FETCH_UNAVAILABLE");
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 60_000 ||
      !Number.isFinite(minimumLiquidityUsd) || minimumLiquidityUsd < 0 ||
      !Number.isInteger(maxPairs) || maxPairs < 1 || maxPairs > 10_000 ||
      typeof setTimeoutImpl !== "function" || typeof clearTimeoutImpl !== "function") {
    throw new Error("SOL_PRICE_OPTIONS_INVALID");
  }
  const controller = new AbortController();
  const timeout = setTimeoutImpl(() => controller.abort(), requestTimeoutMs);
  try {
    const response = await fetchImpl(
      "https://api.dexscreener.com/latest/dex/tokens/" + SOL_MINT,
      { signal: controller.signal, headers: { accept: "application/json" } }
    );
    if (!response || typeof response.ok !== "boolean" ||
        (response.status !== undefined && !Number.isInteger(response.status))) {
      throw new Error("SOL_PRICE_RESPONSE_INVALID");
    }
    if (!response.ok) throw new Error("SOL_PRICE_HTTP_" + response.status);
    if (typeof response.json !== "function") throw new Error("SOL_PRICE_BODY_INVALID");
    const data = await response.json();
    if (!Array.isArray(data?.pairs) || data.pairs.length > maxPairs) {
      throw new Error("SOL_PRICE_PAYLOAD_INVALID");
    }
    const candidates = data.pairs.filter(pair => {
      const price = Number(pair?.priceUsd);
      const liquidity = Number(pair?.liquidity?.usd);
      return pair?.chainId === "solana" &&
        pair?.baseToken?.address === SOL_MINT &&
        Number.isFinite(price) && price > 0 &&
        Number.isFinite(liquidity) && liquidity >= minimumLiquidityUsd;
    });
    candidates.sort((a, b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
    if (!candidates.length) throw new Error("SOL_USD_PRICE_NOT_FOUND");
    return Number(candidates[0].priceUsd);
  } catch (error) {
    throw new Error(safeErrorCode(error, "SOL_PRICE_PROVIDER_FAILED"));
  } finally {
    clearTimeoutImpl(timeout);
  }
}

"use strict";

const { SOL_MINT } = require("./trade-coordinator");
const { safeErrorCode } = require("./runtime-hardening");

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

    if (typeof position.mint !== "string" || !position.mint.trim() ||
        !Number.isFinite(position.costUsd) || position.costUsd <= 0) {
      throw new Error("POSITION_MARK_POSITION_INVALID");
    }
    if (typeof this.walletAddress !== "string" || !this.walletAddress.trim()) {
      throw new Error("POSITION_MARK_WALLET_REQUIRED");
    }
    const request = {
      inputMint: position.mint,
      outputMint: SOL_MINT,
      amount: tokenAmount,
      taker: this.walletAddress
    };
    const quote = await this.executor.getOrder(request);
    if (!quote || !quote.request || !quote.response) {
      throw new Error("POSITION_MARK_QUOTE_ENVELOPE_INVALID");
    }
    if (quote.request.inputMint !== request.inputMint ||
        quote.request.outputMint !== request.outputMint ||
        String(quote.request.amount) !== tokenAmount ||
        quote.request.taker !== this.walletAddress) {
      throw new Error("POSITION_MARK_REQUEST_MISMATCH");
    }
    if (quote.response.inputMint !== request.inputMint ||
        quote.response.outputMint !== request.outputMint ||
        String(quote.response.inAmount) !== tokenAmount) {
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
