"use strict";

const { TradeCoordinator } = require("./trade-coordinator");
const { JupiterTokenSafetyChecker } = require("./jupiter-token-safety");

const DEFAULT_MAX_CANDIDATES = 5;
const DEFAULT_MAX_ATTEMPTS = 15;
const JUPITER_MIN_INTERVAL_MS = 1100;

function createRateLimitedExecutor(executor, {
  minIntervalMs = JUPITER_MIN_INTERVAL_MS,
  waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now()
} = {}) {
  if (!executor || typeof executor.getOrder !== "function") {
    throw new Error("JUPITER_QUOTE_EXECUTOR_REQUIRED");
  }
  let lastRequestAt = null;
  let queue = Promise.resolve();

  return {
    async getOrder(request) {
      const operation = queue.then(async () => {
        if (lastRequestAt !== null) {
          const remaining = minIntervalMs - (now() - lastRequestAt);
          if (remaining > 0) await waitImpl(remaining);
        }
        lastRequestAt = now();
        return executor.getOrder(request);
      });
      queue = operation.then(() => undefined, () => undefined);
      return operation;
    }
  };
}

async function runCandidatePreflight({
  candidates,
  riskManager,
  executor,
  mintSafetyChecker = new JupiterTokenSafetyChecker(),
  solUsdPriceProvider,
  walletAddress = process.env.EXPECTED_WALLET,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  minIntervalMs = JUPITER_MIN_INTERVAL_MS,
  waitImpl
}) {
  if (!Array.isArray(candidates)) throw new Error("CANDIDATES_ARRAY_REQUIRED");
  const eligible = candidates.filter(token => token && token.eligible === true && token.address);
  if (!eligible.length) {
    return { mode: "QUOTE_ONLY_PREFLIGHT", checked: 0, results: [], skipped: 0 };
  }
  if (!riskManager || typeof riskManager.canOpen !== "function") {
    throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
  }
  if (typeof solUsdPriceProvider !== "function") {
    throw new Error("SOL_USD_PRICE_PROVIDER_REQUIRED");
  }
  if (typeof walletAddress !== "string" || !walletAddress.trim()) {
    throw new Error("EXPECTED_WALLET_REQUIRED_FOR_PREFLIGHT");
  }
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 5) {
    throw new Error("MAX_PREFLIGHT_CANDIDATES_MUST_BE_1_TO_5");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < maxCandidates || maxAttempts > 25) {
    throw new Error("MAX_PREFLIGHT_ATTEMPTS_MUST_BE_MAX_CANDIDATES_TO_25");
  }

  const price = Number(await solUsdPriceProvider());
  if (!Number.isFinite(price) || price <= 0) throw new Error("SOL_USD_PRICE_INVALID");

  const selected = eligible.slice(0, maxAttempts);
  if (typeof mintSafetyChecker.checkMints === "function") {
    try {
      await mintSafetyChecker.checkMints(selected.map(token => token.address));
    } catch (error) {
      return {
        mode: "QUOTE_ONLY_PREFLIGHT",
        checked: selected.length,
        skipped: Math.max(0, eligible.length - selected.length),
        results: selected.map(token => ({
          mint: token.address,
          symbol: token.symbol || "UNKNOWN",
          mode: "REJECTED",
          execution: "NOT_EXECUTED",
          reason: String(error.message || "TOKEN_AUDIT_UNAVAILABLE").slice(0, 160)
        })),
        warning: "Token audit batch failed; no candidate was quoted or executed."
      };
    }
  }

  const pacedExecutor = createRateLimitedExecutor(executor, {
    minIntervalMs,
    ...(waitImpl ? { waitImpl } : {})
  });
  const coordinator = new TradeCoordinator({
    executor: pacedExecutor,
    riskManager,
    mintSafetyChecker,
    walletAddress
  });

  const results = [];
  for (const token of selected) {
    try {
      const plan = await coordinator.prepareEntry({ token, solUsdPrice: price });
      const roundTripLossPercent = (1 - Number(plan.estimatedSolBack) / Number(plan.inputLamports)) * 100;
      results.push({
        mint: plan.mint,
        symbol: token.symbol || "UNKNOWN",
        score: Number.isFinite(token.score) ? token.score : null,
        mode: plan.mode,
        liveExecution: false,
        tradeSizeUsd: plan.tradeSizeUsd,
        estimatedInputUsd: plan.estimatedInputUsd,
        estimatedTokenOut: plan.estimatedTokenOut,
        estimatedSolBack: plan.estimatedSolBack,
        roundTripLossPercent: Number(roundTripLossPercent.toFixed(2)),
        mintSafety: "PASSED_PREFLIGHT_ONLY",
        execution: "NOT_EXECUTED"
      });
    } catch (error) {
      results.push({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        score: Number.isFinite(token.score) ? token.score : null,
        mode: "REJECTED",
        execution: "NOT_EXECUTED",
        reason: String(error.message || "PREFLIGHT_FAILED").slice(0, 160)
      });
    }
    if (results.filter(result => result.mode === "QUOTE_ONLY").length >= maxCandidates) break;
  }

  return {
    mode: "QUOTE_ONLY_PREFLIGHT",
    checked: results.length,
    skipped: Math.max(0, eligible.length - results.length),
    solUsdPrice: price,
    results,
    warning: "Quotes are read-only and expire. No deposit, signing, order creation, buy, or sell occurs. A reverse quote does not guarantee a future exit."
  };
}

module.exports = {
  runCandidatePreflight,
  createRateLimitedExecutor,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MAX_ATTEMPTS,
  JUPITER_MIN_INTERVAL_MS
};
