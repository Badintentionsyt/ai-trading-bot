"use strict";

const { randomUUID } = require("node:crypto");
const { safeErrorCode } = require("./runtime-hardening");
const { USDC_MINT, MAX_TRADE_USD } = require("./trading-constants");
const { evaluateExecutionQuote } = require("./entry-intelligence");
const { evaluatePortfolioCorrelation } = require("./trade-intelligence");

const USDC_RAW = String(MAX_TRADE_USD * 1_000_000);

function amountString(value, name) {
  const result = String(value || "");
  if (!/^\d+$/.test(result) || BigInt(result) <= 0n) {
    throw new Error(name + "_INVALID");
  }
  return result;
}
function calculateEntryPrice(inputAmountRaw, outputAmountRaw, outputDecimals) {
  const input = BigInt(amountString(inputAmountRaw, "SWAP_V2_BUY_INPUT"));
  const output = BigInt(amountString(outputAmountRaw, "SWAP_V2_BUY_OUTPUT"));
  if (!Number.isInteger(outputDecimals) || outputDecimals < 0 || outputDecimals > 18) {
    throw new Error("SWAP_V2_TOKEN_DECIMALS_INVALID");
  }
  // Keep raw token quantities exact; Number(rawAmount) loses precision for
  // high-supply SPL tokens and can distort persisted cost basis.
  const scale = 10n ** 30n;
  const numerator = input * (10n ** BigInt(outputDecimals)) * scale;
  const denominator = output * 1_000_000n;
  const scaledPrice = numerator / denominator;
  if (scaledPrice <= 0n) throw new Error("SWAP_V2_ENTRY_PRICE_INVALID");
  const digits = scaledPrice.toString().padStart(31, "0");
  const price = Number(digits.slice(0, -30) + "." + digits.slice(-30));
  if (!Number.isFinite(price) || price <= 0) throw new Error("SWAP_V2_ENTRY_PRICE_INVALID");
  return price;
}



async function getBudgetSafeBuyOrder(executor, { walletAddress, tokenMint }) {
  const budget = BigInt(USDC_RAW);
  let amount = budget;
  let order = null;

  // Jupiter can return a different fee tier on the resized order. Re-quote
  // against the fee on the exact order we intend to sign, never assuming the
  // first quote's fee rate remains valid.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    order = await executor.getOrder({
      inputMint: USDC_MINT, outputMint: tokenMint,
      amount: String(amount), taker: walletAddress
    });
    if (!order || !order.response) throw new Error("SWAP_V2_BUY_ORDER_INVALID");

    const feeMint = order.response.feeMint;
    const rawFeeBps = order.response.feeBps;
    const feeBps = rawFeeBps == null ? 0 : rawFeeBps;
    if (feeMint !== USDC_MINT) {
      if (feeBps > 0 && !feeMint) throw new Error("SWAP_V2_FEE_MINT_UNVERIFIED");
      break;
    }
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) {
      throw new Error("SWAP_V2_INPUT_FEE_RATE_UNVERIFIED");
    }
    const fee = (amount * BigInt(feeBps) + 9999n) / 10000n;
    if (amount + fee <= budget) break;

    const safeAmount = (budget * 10000n) / (10000n + BigInt(feeBps));
    if (safeAmount <= 0n) throw new Error("SWAP_V2_FEE_LEAVES_NO_TRADE_BUDGET");
    if (safeAmount >= amount) throw new Error("SWAP_V2_INPUT_FEE_BUDGET_UNSTABLE");
    amount = safeAmount;
    order = null;
  }

  if (!order) throw new Error("SWAP_V2_INPUT_FEE_BUDGET_UNSTABLE");
  const expectedAmount = String(amount);
  if (order.request?.taker !== walletAddress ||
      order.request?.inputMint !== USDC_MINT ||
      order.request?.outputMint !== tokenMint ||
      String(order.request?.amount) !== expectedAmount ||
      String(order.response?.inAmount) !== expectedAmount ||
      !order.response?.transaction) {
    throw new Error("SWAP_V2_BUY_ORDER_MISMATCH");
  }
  if (order.response.feeMint === USDC_MINT) {
    const feeBps = order.response.feeBps;
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) {
      throw new Error("SWAP_V2_INPUT_FEE_RATE_UNVERIFIED");
    }
    const fee = (amount * BigInt(feeBps) + 9999n) / 10000n;
    if (amount + fee > budget) throw new Error("SWAP_V2_INPUT_FEE_BUDGET_UNSTABLE");
  }
  // Input amount plus any verified USDC-denominated fee stays within $20.
  return order;
}

async function executeLiveSwapCandidates({
  candidates,
  preflight,
  riskManager,
  mintSafetyChecker,
  walletAddress,
  executor,
  env = process.env,
  keypairFactory,
  now = Date.now(),
  intentIdFactory = randomUUID,
  maxOrdersPerRun = 5
}) {
  if (env.PREDATOR_X_LIVE_TRADING_ENABLED !== "true") {
    return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [], noTransactionsSubmitted: true };
  }
  const { LIVE_CONFIRMATION, createKeypairFromEnvironment } = require("./jupiter-executor");
  if (env.PREDATOR_X_LIVE_CONFIRMATION !== LIVE_CONFIRMATION) {
    throw new Error("LIVE_AUTOMATION_CONFIRMATION_REQUIRED");
  }
  if (!Array.isArray(candidates) || !preflight || !Array.isArray(preflight.results)) {
    throw new Error("LIVE_CANDIDATE_PREFLIGHT_REQUIRED");
  }
  if (!riskManager || typeof riskManager.reservePendingEntry !== "function" ||
      typeof riskManager.recordOpen !== "function" ||
      typeof riskManager.markPendingEntryUnknown !== "function" ||
      typeof riskManager.releasePendingEntry !== "function") {
    throw new Error("PERSISTENT_RISK_LEDGER_REQUIRED");
  }
  if (!mintSafetyChecker || typeof mintSafetyChecker.checkMint !== "function") {
    throw new Error("TOKEN_SAFETY_CHECKER_REQUIRED");
  }
  if (!executor || typeof executor.getOrder !== "function" ||
      typeof executor.executeOrder !== "function") {
    throw new Error("JUPITER_SWAP_V2_EXECUTOR_REQUIRED");
  }
  if (typeof walletAddress !== "string" || !walletAddress.trim()) {
    throw new Error("EXPECTED_WALLET_REQUIRED");
  }
  if (!Number.isInteger(maxOrdersPerRun) || maxOrdersPerRun < 1 || maxOrdersPerRun > 5) {
    throw new Error("MAX_LIVE_ORDERS_PER_RUN_MUST_BE_1_TO_5");
  }

  // Only a currently scanner-eligible candidate may reach signing. Bind each
  // preflight result to one unique mint to prevent duplicate execution attempts.
  const candidateByMint = new Map(candidates
    .filter(token => token && token.eligible === true &&
      token.providerPriceCrossCheck?.status !== "SEVERE_DIVERGENCE" &&
      typeof token.address === "string" && token.address.trim())
    .map(token => [token.address, token]));
  const seenPreflightMints = new Set();
  const portfolioPositions = typeof riskManager.getPositions === "function"
    ? await riskManager.getPositions() : [];
  const correlationRejections = [];
  const eligible = preflight.results.filter(result => {
    if (!result || result.mode !== "QUOTE_ONLY" || result.liveExecution !== false ||
        result.mintSafety !== "PASSED_PREFLIGHT_ONLY" ||
        result.entryTiming?.advisoryOnly !== true || result.rugRisk?.advisoryOnly !== true ||
        typeof result.mint !== "string" || !candidateByMint.has(result.mint) ||
        seenPreflightMints.has(result.mint) ||
        !Number.isFinite(result.roundTripLossPercent)) return false;
    const candidate = candidateByMint.get(result.mint);
    const correlation = evaluatePortfolioCorrelation(candidate, portfolioPositions);
    if (correlation.blocked) {
      correlationRejections.push({ mint: result.mint, ...correlation });
      return false;
    }
    if (candidate.providerPriceCrossCheck?.status === "SEVERE_DIVERGENCE") return false;
    seenPreflightMints.add(result.mint);
    return true;
  }).slice(0, maxOrdersPerRun);
  if (!eligible.length) {
    return {
      mode: "JUPITER_SWAP_V2_AUTOMATION",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true,
      reason: "NO_APPROVED_SWAP_V2_CANDIDATES",
      correlationRejections
    };
  }

  const keypair = keypairFactory ? keypairFactory() : createKeypairFromEnvironment(env);
  if (keypair.publicKey.toBase58() !== walletAddress) throw new Error("SWAP_SIGNER_WALLET_MISMATCH");

  const results = [];
  for (const checked of eligible) {
    const token = candidateByMint.get(checked.mint);
    const intentId = "predator-x-swap-" + intentIdFactory();
    let reserved = false;
    let executionAttempted = false;
    let submissionStatePersisted = false;
    let executionSignature = null;
    let executionQuote = null;
    let executionPhase = "RESERVATION";
    let quoteTelemetry = null;
    try {
      const reservation = await riskManager.reservePendingEntry({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        costUsd: MAX_TRADE_USD,
        intentId
      });
      reserved = true;
      if (reservation.status !== "RESERVED" || reservation.idempotent) {
        results.push({ mint: token.address, status: "EXISTING_RESERVATION_HOLD" });
        continue;
      }

      executionPhase = "TOKEN_SAFETY_RECHECK";
      const safety = await mintSafetyChecker.checkMint(token.address, {
        refresh: true,
        allowUnsafe: true
      });
      if (!safety ||
          !Number.isInteger(safety.decimals) || safety.decimals < 0 || safety.decimals > 18) {
        throw new Error("TOKEN_DECIMALS_UNVERIFIED");
      }
      const auditReason = String(safety.rejectionReason || "");
      if (/JUPITER_TOKEN_API_DUPLICATE_MINT_RECORD|UNSUPPORTED_TOKEN_PROGRAM|TOKEN_2022_UNSUPPORTED_EXTENSION|RUGCHECK_MINT_MISMATCH|RUGCHECK_SUMMARY_MINT_MISMATCH/.test(auditReason)) {
        throw new Error(auditReason);
      }
      const tokenSafetyWarning = safety.safeForPreflight === true
        ? null : safeErrorCode(auditReason, "TOKEN_AUDIT_WARNING", 160);

      executionPhase = "QUOTE_REQUEST";
      const order = await getBudgetSafeBuyOrder(executor, {
        walletAddress,
        tokenMint: token.address
      });
      quoteTelemetry = order.telemetry || null;
      executionQuote = evaluateExecutionQuote({ preflight: checked, order });
      if (!executionQuote.safe) throw new Error(executionQuote.reason);

      // Persist the ambiguous state before handing control to the network executor.
      // A process crash after submission can no longer leave a reusable RESERVED entry.
      executionPhase = "PERSIST_SUBMISSION_INTENT";
      await riskManager.markPendingEntryUnknown(intentId, null);
      submissionStatePersisted = true;
      executionAttempted = true;
      executionPhase = "EXECUTE_SUBMITTED";
      const executed = await executor.executeOrder(order, {
        keypair,
        confirmation: env.PREDATOR_X_LIVE_CONFIRMATION,
        requireOnSigned: true,
        onSigned: async ({ signature, lastValidBlockHeight }) => {
          await riskManager.markPendingEntryUnknown(intentId, signature, {
            ...(lastValidBlockHeight !== null ? { lastValidBlockHeight } : {})
          });
          executionSignature = signature;
        }
      });
      if (executionSignature && executed.signature !== executionSignature) {
        throw new Error("SWAP_V2_EXECUTION_SIGNATURE_MISMATCH");
      }
      executionSignature = executed.signature || executionSignature || null;
      executionPhase = "FILL_VALIDATION";
      const tokenAmount = amountString(executed.totalOutputAmount, "SWAP_V2_BUY_OUTPUT");
      const quotedTokenAmount = /^\d+$/.test(String(order.response?.outAmount || "")) &&
        BigInt(String(order.response.outAmount)) > 0n ? String(order.response.outAmount) : null;
      const actualOutputRaw = BigInt(tokenAmount);
      const quotedOutputRaw = quotedTokenAmount === null ? null : BigInt(quotedTokenAmount);
      const executionSlippagePercent = quotedOutputRaw !== null
        ? Number(((quotedOutputRaw - actualOutputRaw) * 10_000n) / quotedOutputRaw) / 100
        : null;
      const actualInputRaw = amountString(executed.totalInputAmount, "SWAP_V2_BUY_INPUT");
      const actualCostUsd = Number(BigInt(actualInputRaw)) / 1_000_000;
      if (!Number.isFinite(actualCostUsd) || actualCostUsd <= 0 ||
          BigInt(actualInputRaw) > BigInt(USDC_RAW)) {
        throw new Error("SWAP_V2_ACTUAL_INPUT_EXCEEDED_20_USD_OR_UNVERIFIED");
      }
      const entryPrice = calculateEntryPrice(actualInputRaw, tokenAmount, safety.decimals);

      executionPhase = "RECORD_CONFIRMED_FILL";
      await riskManager.recordOpen({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        costUsd: actualCostUsd,
        tokenAmount,
        entryPrice,
        orderId: executed.signature,
        intentId,
        learningFeatures: token.learningFeatures || null,
        learningPrediction: token.learningPrediction,
        learningConfidence: token.learningConfidence,
        entryStrategy: token.entryStrategy
      });
      reserved = false;
      results.push({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        status: "SWAP_V2_BUY_CONFIRMED",
        signature: executed.signature,
        tokenAmount,
        quotedTokenAmount,
        executionSlippagePercent: Number.isFinite(executionSlippagePercent)
          ? Number(executionSlippagePercent.toFixed(4)) : null,
        quoteTelemetry,
        executionTelemetry: executed.executionTelemetry || null,
        requestId: executed.requestId || order.response.requestId,
        costUsd: actualCostUsd,
        executionQuote,
        ...(tokenSafetyWarning ? { tokenSafetyWarning } : {}),
        solscanUrl: executed.solscanUrl
      });
    } catch (error) {
      const preSubmissionFailure = executionAttempted &&
        error?.definitive === true &&
        error?.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED" &&
        error?.executionSubmitted === false;
      // A provider's "Failed" response is releasable only when it includes
      // the exact transaction signature for chain-backed terminal reconciliation.
      // Sponsored orders may not expose a client-known signature before /execute.
      const failedExecutionSignature = typeof error?.signature === "string" &&
        error.signature.trim() ? error.signature.trim() : null;
      if (failedExecutionSignature) executionSignature = failedExecutionSignature;
      const definitiveFailure = executionAttempted &&
        error?.definitive === true && error?.code === "JUPITER_EXECUTION_FAILED" &&
        Boolean(failedExecutionSignature);
      let reservationCleanupError = null;
      if (reserved) {
        if (preSubmissionFailure) {
          try {
            await riskManager.releasePendingEntry({
              intentId,
              reconciliationStatus: executionSignature ? "CONFIRMED_TERMINAL_REFUND" : "CONFIRMED_NO_ORDER",
              ...(executionSignature ? { orderId: executionSignature } : {})
            });
            reserved = false;
          } catch (cleanupError) {
            reservationCleanupError = String(cleanupError?.message || "RESERVATION_RELEASE_FAILED").slice(0, 180);
          }
        } else if (executionAttempted) {
          try {
            // The no-signature ambiguous state is already durable. Persist again
            // only when a confirmed signature became available before a later failure.
            if (!submissionStatePersisted || executionSignature) {
              await riskManager.markPendingEntryUnknown(intentId, executionSignature);
            }
          } catch (cleanupError) {
            reservationCleanupError = String(cleanupError?.message || "UNKNOWN_RESERVATION_PERSIST_FAILED").slice(0, 180);
          }
        } else {
          try {
            await riskManager.releasePendingEntry({
              intentId,
              reconciliationStatus: "CONFIRMED_NO_ORDER"
            });
            reserved = false;
          } catch (cleanupError) {
            reservationCleanupError = String(cleanupError?.message || "RESERVATION_RELEASE_FAILED").slice(0, 180);
          }
        }
      }
      results.push({
        mint: token.address,
        status: preSubmissionFailure
          ? (reservationCleanupError ? "BUY_NOT_SUBMITTED_RECONCILIATION_REQUIRED" : "BUY_NOT_SUBMITTED")
          : definitiveFailure
            ? "BUY_FAILED_RECONCILIATION_REQUIRED"
            : executionAttempted ? "BUY_SUBMISSION_UNKNOWN_HOLD" : "BUY_NOT_SUBMITTED",
        phase: executionPhase,
        quoteTelemetry,
        ...(executionQuote ? { executionQuote } : {}),
        executionAttempted,
        retryPolicy: executionAttempted ? "NO_AUTOMATIC_RETRY_AMBIGUOUS_SUBMISSION_REQUIRES_RECONCILIATION" : "NOT_RETRIED",
        reason: safeErrorCode(error, "SWAP_V2_BUY_FAILED", 300),
        ...(reservationCleanupError ? { reservationCleanupError } : {})
      });
    }
  }

  return Object.freeze({
    mode: "JUPITER_SWAP_V2_AUTOMATION",
    submitted: results.filter(result => result.status === "SWAP_V2_BUY_CONFIRMED").length,
    results: Object.freeze(results),
    warning: "Buys use Jupiter Swap V2 /order + /execute. Exits are monitored separately by the bot; a scheduled runner is not a guaranteed stop-loss."
  });
}

module.exports = { executeLiveSwapCandidates, USDC_RAW, amountString, calculateEntryPrice, getBudgetSafeBuyOrder };
