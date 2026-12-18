"use strict";

const { JupiterTokenSafetyChecker } = require("./jupiter-token-safety");
const { safeErrorCode } = require("./runtime-hardening");
const { USDC_MINT, MAX_TRADE_USD } = require("./trading-constants");
const { evaluateEntryTiming, evaluateRugRisk } = require("./entry-intelligence");

const DEFAULT_MAX_CANDIDATES = 5;
const DEFAULT_MAX_ATTEMPTS = 25;
const JUPITER_MIN_INTERVAL_MS = 1100;
const USDC_AMOUNT_RAW = String(MAX_TRADE_USD * 1_000_000);
const MAX_ROUND_TRIP_LOSS_PERCENT = 5;

function createRateLimitedExecutor(executor, {
  minIntervalMs = JUPITER_MIN_INTERVAL_MS,
  waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now()
} = {}) {
  if (!executor || typeof executor.getOrder !== "function") {
    throw new Error("JUPITER_QUOTE_EXECUTOR_REQUIRED");
  }
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60_000 ||
      typeof waitImpl !== "function" || typeof now !== "function") {
    throw new Error("JUPITER_RATE_LIMIT_OPTIONS_INVALID");
  }
  let lastRequestAt = null;
  let queue = Promise.resolve();

  function readClock() {
    const current = now();
    if (!Number.isFinite(current)) throw new Error("JUPITER_RATE_LIMIT_CLOCK_INVALID");
    if (lastRequestAt !== null && current < lastRequestAt) {
      throw new Error("JUPITER_RATE_LIMIT_CLOCK_MOVED_BACKWARDS");
    }
    return current;
  }

  return {
    async getOrder(request) {
      const operation = queue.then(async () => {
        let requestedAt = readClock();
        if (lastRequestAt !== null) {
          const remaining = minIntervalMs - (requestedAt - lastRequestAt);
          if (remaining > 0) {
            await waitImpl(remaining);
            requestedAt = readClock();
            if (requestedAt - lastRequestAt < minIntervalMs) {
              throw new Error("JUPITER_RATE_LIMIT_WAIT_INCOMPLETE");
            }
          }
        }
        lastRequestAt = requestedAt;
        return executor.getOrder(request);
      });
      queue = operation.then(() => undefined, () => undefined);
      return operation;
    },
    async executeOrder(order, options) {
      if (typeof executor.executeOrder !== "function") throw new Error("JUPITER_EXECUTE_UNAVAILABLE");
      return executor.executeOrder(order, options);
    }
  };
}

function validateQuote(quote, { inputMint, outputMint, amount }) {
  if (!quote || !quote.request || !quote.response) throw new Error("JUPITER_QUOTE_INVALID");
  if (quote.request.taker != null || quote.response.transaction != null) {
    throw new Error("PREFLIGHT_MUST_USE_WALLET_FREE_QUOTE");
  }
  if (quote.request.inputMint !== inputMint || quote.request.outputMint !== outputMint ||
      String(quote.request.amount) !== String(amount)) {
    throw new Error("JUPITER_QUOTE_REQUEST_MISMATCH");
  }
  if (quote.response.inputMint !== inputMint || quote.response.outputMint !== outputMint ||
      String(quote.response.inAmount) !== String(amount)) {
    throw new Error("JUPITER_QUOTE_RESPONSE_MISMATCH");
  }
  const output = String(quote.response.outAmount || "");
  if (!/^\d+$/.test(output) || BigInt(output) <= 0n) {
    throw new Error("JUPITER_QUOTE_OUTPUT_INVALID");
  }
  return output;
}

function buildTradeEconomics({
  tradeSizeUsd,
  estimatedExitValueUsd,
  stopLossPercent,
  takeProfitPercent
}) {
  if (![tradeSizeUsd, estimatedExitValueUsd, stopLossPercent, takeProfitPercent]
    .every(Number.isFinite) || tradeSizeUsd <= 0 || estimatedExitValueUsd <= 0 ||
    stopLossPercent <= 0 || stopLossPercent >= 100 || takeProfitPercent <= 0) {
    throw new Error("TRADE_ECONOMICS_INPUT_INVALID");
  }
  const exitRecoveryRatio = estimatedExitValueUsd / tradeSizeUsd;
  const breakEvenPriceMovePercent = ((tradeSizeUsd / estimatedExitValueUsd) - 1) * 100;
  const estimatedStopExitUsd = estimatedExitValueUsd * (1 - stopLossPercent / 100);
  const estimatedTargetExitUsd = estimatedExitValueUsd * (1 + takeProfitPercent / 100);
  const estimatedLossAtHardStopUsd = Math.max(0, tradeSizeUsd - estimatedStopExitUsd);
  const estimatedProfitAtTakeProfitUsd = estimatedTargetExitUsd - tradeSizeUsd;
  const netRewardRiskRatio = estimatedLossAtHardStopUsd > 0
    ? estimatedProfitAtTakeProfitUsd / estimatedLossAtHardStopUsd : null;
  const safe = Number.isFinite(netRewardRiskRatio) && netRewardRiskRatio >= 1;
  const rounded = value => Number(value.toFixed(4));
  return {
    status: "QUOTE_BASED_SCENARIO_ESTIMATE",
    tradeSizeUsd: rounded(tradeSizeUsd),
    estimatedImmediateExitValueUsd: rounded(estimatedExitValueUsd),
    estimatedImmediateRoundTripPnlUsd: rounded(estimatedExitValueUsd - tradeSizeUsd),
    estimatedImmediateRoundTripPnlPercent: rounded((exitRecoveryRatio - 1) * 100),
    breakEvenPriceMovePercent: rounded(breakEvenPriceMovePercent),
    configuredStopLossPercent: stopLossPercent,
    configuredTakeProfitPercent: takeProfitPercent,
    estimatedNetAtHardStopUsd: rounded(estimatedStopExitUsd - tradeSizeUsd),
    estimatedLossAtHardStopUsd: rounded(estimatedLossAtHardStopUsd),
    estimatedNetAtTakeProfitUsd: rounded(estimatedTargetExitUsd - tradeSizeUsd),
    estimatedProfitAtTakeProfitUsd: rounded(estimatedProfitAtTakeProfitUsd),
    netRewardRiskRatio: Number.isFinite(netRewardRiskRatio) ? rounded(netRewardRiskRatio) : null,
    safe,
    assumptions: "Scenario values scale the current executable reverse-quote proceeds by the configured stop/target price move. Current route fees and price impact are reflected in the reverse quote; future fees, liquidity, slippage and price movement can differ."
  };
}

async function quoteSwapCandidate({
  token,
  riskManager,
  executor,
  mintSafetyChecker,
  walletAddress,
  env = process.env,
  now = Date.now(),
  stopLossPercent = 15,
  takeProfitPercent = 30
}) {
  const timing = evaluateEntryTiming(token);
  if (!timing.safe) throw new Error(timing.reasons.join(","));
  const mintSafety = await mintSafetyChecker.checkMint(token.address);
  const rugRisk = evaluateRugRisk(mintSafety);
  if (!rugRisk.safe) throw new Error(rugRisk.reason);
  const risk = await riskManager.canOpen({
    mint: token.address,
    symbol: token.symbol || "UNKNOWN",
    costUsd: MAX_TRADE_USD
  });
  if (!risk || risk.ok !== true) {
    throw new Error(risk?.reason || "RISK_MANAGER_REJECTED");
  }

  const buy = await executor.getOrder({
    inputMint: USDC_MINT,
    outputMint: token.address,
    amount: USDC_AMOUNT_RAW
  });
  const tokenOut = validateQuote(buy, {
    inputMint: USDC_MINT,
    outputMint: token.address,
    amount: USDC_AMOUNT_RAW
  });

  const sell = await executor.getOrder({
    inputMint: token.address,
    outputMint: USDC_MINT,
    amount: tokenOut
  });
  const usdcOut = validateQuote(sell, {
    inputMint: token.address,
    outputMint: USDC_MINT,
    amount: tokenOut
  });

  const minimumUsdcBack =
    (BigInt(USDC_AMOUNT_RAW) * BigInt(100 - MAX_ROUND_TRIP_LOSS_PERCENT)) / 100n;
  if (BigInt(usdcOut) < minimumUsdcBack) {
    throw new Error("ROUND_TRIP_QUOTE_COST_EXCEEDS_5_PERCENT");
  }
  const tradeSizeUsd = Number(BigInt(USDC_AMOUNT_RAW)) / 1_000_000;
  const estimatedUsdcBack = Number(BigInt(usdcOut)) / 1_000_000;
  const roundTripLossPercent =
    ((tradeSizeUsd - estimatedUsdcBack) / tradeSizeUsd) * 100;
  const tradeEconomics = buildTradeEconomics({
    tradeSizeUsd,
    estimatedExitValueUsd: estimatedUsdcBack,
    stopLossPercent,
    takeProfitPercent
  });
  if (!tradeEconomics.safe) {
    throw new Error("TRADE_ECONOMICS_NET_REWARD_RISK_BELOW_1_TO_1");
  }

  return {
    mint: token.address,
    symbol: token.symbol || "UNKNOWN",
    score: Number.isFinite(token.score) ? token.score : null,
    mode: "QUOTE_ONLY",
    liveExecution: false,
    tradeSizeUsd: MAX_TRADE_USD,
    estimatedTokenOut: tokenOut,
    entryTiming: timing,
    rugRisk,
    estimatedUsdcBack,
    roundTripLossPercent: Number(roundTripLossPercent.toFixed(2)),
    tradeEconomics,
    mintSafety: "PASSED_PREFLIGHT_ONLY",
    execution: "NOT_EXECUTED"
  };
}

async function runCandidatePreflight({
  candidates,
  riskManager,
  executor,
  mintSafetyChecker = new JupiterTokenSafetyChecker(),
  walletAddress = process.env.EXPECTED_WALLET,
  env = process.env,
  now = Date.now(),
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  minIntervalMs = JUPITER_MIN_INTERVAL_MS,
  waitImpl,
  stopLossPercent = 15,
  takeProfitPercent = 30
}) {
  if (!Array.isArray(candidates)) throw new Error("CANDIDATES_ARRAY_REQUIRED");
  const eligible = [];
  const seenMints = new Set();
  let duplicateEligibleCount = 0;
  for (const token of candidates) {
    if (!token || token.eligible !== true || !token.address) continue;
    const mintKey = typeof token.address === "string" ? token.address.trim() : String(token.address);
    if (!mintKey) continue;
    if (seenMints.has(mintKey)) {
      duplicateEligibleCount += 1;
      continue;
    }
    seenMints.add(mintKey);
    eligible.push(token);
  }
  if (!eligible.length) {
    return { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, results: [], skipped: 0 };
  }
  if (!riskManager || typeof riskManager.canOpen !== "function") {
    throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
  }
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 5) {
    throw new Error("MAX_PREFLIGHT_CANDIDATES_MUST_BE_1_TO_5");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < maxCandidates || maxAttempts > 25) {
    throw new Error("MAX_PREFLIGHT_ATTEMPTS_MUST_BE_MAX_CANDIDATES_TO_25");
  }

  const selected = eligible.slice(0, maxAttempts);
  if (typeof mintSafetyChecker.checkMints === "function") {
    try {
      await mintSafetyChecker.checkMints(selected.map(token => token.address));
    } catch (error) {
      return {
        mode: "SWAP_V2_QUOTE_PREFLIGHT",
        checked: selected.length,
        skipped: duplicateEligibleCount + Math.max(0, eligible.length - selected.length),
        results: selected.map(token => ({
          mint: token.address,
          symbol: token.symbol || "UNKNOWN",
          mode: "REJECTED",
          execution: "NOT_EXECUTED",
          reason: safeErrorCode(error, "TOKEN_AUDIT_UNAVAILABLE", 160)
        })),
        warning: "Token audit batch failed; no candidate was quoted or executed."
      };
    }
  }

  const pacedExecutor = createRateLimitedExecutor(executor, {
    minIntervalMs,
    ...(waitImpl ? { waitImpl } : {})
  });
  const results = [];
  for (const token of selected) {
    try {
      results.push(await quoteSwapCandidate({
        token,
        riskManager,
        executor: pacedExecutor,
        mintSafetyChecker,
        walletAddress,
        env,
        now,
        stopLossPercent,
        takeProfitPercent
      }));
    } catch (error) {
      results.push({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        score: Number.isFinite(token.score) ? token.score : null,
        mode: "REJECTED",
        execution: "NOT_EXECUTED",
        reason: safeErrorCode(error, "PREFLIGHT_FAILED", 160)
      });
    }
    if (results.filter(result => result.mode === "QUOTE_ONLY").length >= maxCandidates) break;
  }

  return {
    mode: "SWAP_V2_QUOTE_PREFLIGHT",
    checked: results.length,
    skipped: duplicateEligibleCount + Math.max(0, eligible.length - results.length),
    results,
    warning: "Quotes use no wallet taker and do not require funds. They are read-only and expire. No signing, order execution, buy, or sell occurs."
  };
}

module.exports = {
  runCandidatePreflight,
  quoteSwapCandidate,
  buildTradeEconomics,
  validateQuote,
  createRateLimitedExecutor,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MAX_ATTEMPTS,
  JUPITER_MIN_INTERVAL_MS,
  USDC_AMOUNT_RAW,
  MAX_ROUND_TRIP_LOSS_PERCENT
};
