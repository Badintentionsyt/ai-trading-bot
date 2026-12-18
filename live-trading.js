"use strict";

const { randomUUID } = require("node:crypto");
const { safeErrorCode } = require("./runtime-hardening");
const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");
const { JupiterTriggerOtocoExecutor, LIVE_CONFIRMATION, hashOtocoPlan } = require("./jupiter-trigger-otoco-executor");
const { buildCandidateOtocoPlan } = require("./otoco-strategy");

async function executeLiveOtocoCandidates({
  candidates,
  preflight,
  riskManager,
  mintSafetyChecker,
  walletAddress,
  triggerClient,
  triggerExecutor,
  connection,
  env = process.env,
  now = Date.now(),
  intentIdFactory = randomUUID,
  maxOrdersPerRun = 5
}) {
  if (env.PREDATOR_X_LIVE_TRADING_ENABLED !== "true") {
    return {
      mode: "LIVE_EXECUTION_DISABLED",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true
    };
  }
  if (env.PREDATOR_X_LIVE_CONFIRMATION !== LIVE_CONFIRMATION) {
    throw new Error("LIVE_AUTOMATION_CONFIRMATION_REQUIRED");
  }
  if (!Array.isArray(candidates) || !preflight || !Array.isArray(preflight.results)) {
    throw new Error("LIVE_CANDIDATE_PREFLIGHT_REQUIRED");
  }
  if (!riskManager ||
      typeof riskManager.reservePendingEntry !== "function" ||
      typeof riskManager.markPendingEntrySubmitted !== "function" ||
      typeof riskManager.markPendingEntryUnknown !== "function" ||
      typeof riskManager.releasePendingEntry !== "function") {
    throw new Error("PERSISTENT_PENDING_ENTRY_LEDGER_REQUIRED");
  }
  if (!mintSafetyChecker || typeof mintSafetyChecker.checkMint !== "function") {
    throw new Error("TOKEN_SAFETY_CHECKER_REQUIRED");
  }
  if (typeof walletAddress !== "string" || !walletAddress.trim()) {
    throw new Error("EXPECTED_WALLET_REQUIRED");
  }

  if (!Number.isInteger(maxOrdersPerRun) || maxOrdersPerRun < 1 || maxOrdersPerRun > 5) {
    throw new Error("MAX_LIVE_ORDERS_PER_RUN_MUST_BE_1_TO_5");
  }
  // Rebuild a first-wins map from currently eligible candidates only.
  // Duplicate or stale scanner rows must never let a later ineligible row
  // replace the candidate that actually passed read-only preflight.
  const candidateByMint = new Map();
  for (const token of candidates) {
    if (!token || token.eligible !== true ||
        typeof token.address !== "string" || !token.address.trim()) continue;
    const mint = token.address.trim();
    if (!candidateByMint.has(mint)) candidateByMint.set(mint, token);
  }
  const seenPreflightMints = new Set();
  const eligibleResults = preflight.results.filter(result => {
    if (!result || result.mode !== "QUOTE_ONLY" || result.liveExecution !== false ||
        result.otocoPlan?.status !== "PLAN_ONLY_READY" ||
        typeof result.mint !== "string" || !candidateByMint.has(result.mint) ||
        seenPreflightMints.has(result.mint)) return false;
    seenPreflightMints.add(result.mint);
    return true;
  }).slice(0, maxOrdersPerRun);
  if (!eligibleResults.length) {
    return {
      mode: "JUPITER_TRIGGER_V2_OTOCO_AUTOMATION",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true,
      reason: "NO_APPROVED_OTOCO_CANDIDATES"
    };
  }

  if (!triggerClient && !env.BS58_PRIVATE_KEY) {
    return {
      mode: "LIVE_EXECUTION_BLOCKED_MISSING_SIGNING_SECRET",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true,
      reason: "BS58_PRIVATE_KEY_NOT_PASSED_TO_LIVE_WORKFLOW_STEP"
    };
  }

  const client = triggerClient || new JupiterTriggerReadOnlyClient({ expectedWallet: walletAddress, minRequestIntervalMs: 1100 });
  if (client.walletAddress !== walletAddress) throw new Error("TRIGGER_CLIENT_WALLET_MISMATCH");
  await client.authenticate();
  const otocoExecutor = triggerExecutor || new JupiterTriggerOtocoExecutor({
    client,
    connection,
    env
  });

  const results = [];
  for (const checked of eligibleResults) {
    const token = candidateByMint.get(checked.mint);
    const intentId = "predator-x-" + intentIdFactory();
    let reserved = false;
    let submissionAttempted = false;
    try {
      const reservation = await riskManager.reservePendingEntry({
        mint: token.address,
        symbol: token.symbol || "UNKNOWN",
        costUsd: 20,
        intentId
      });
      reserved = true;
      if (reservation.status !== "RESERVED" || reservation.idempotent) {
        results.push({ mint: token.address, status: "EXISTING_RESERVATION_HOLD" });
        continue;
      }

      const safety = await mintSafetyChecker.checkMint(token.address);
      if (!safety || safety.safeForPreflight !== true) {
        throw new Error("TOKEN_SAFETY_RECHECK_FAILED");
      }
      const plan = buildCandidateOtocoPlan({
        token,
        walletAddress,
        env,
        now,
        tokenProgram: safety.tokenProgram
      });
      if (hashOtocoPlan(plan) !== checked.otocoPlan.planHash) {
        throw new Error("OTOCO_PLAN_CHANGED_AFTER_PREFLIGHT");
      }

      const prepared = await otocoExecutor.prepare(plan);
      submissionAttempted = true;
      const submitted = await otocoExecutor.submitPrepared(prepared.handle, {
        approvalHash: prepared.approvalHash,
        confirmation: env.PREDATOR_X_LIVE_CONFIRMATION
      });

      if (submitted.status === "SUBMITTED" && submitted.orderId) {
        await riskManager.markPendingEntrySubmitted(intentId, submitted.orderId);
        results.push({
          mint: token.address,
          symbol: token.symbol || "UNKNOWN",
          status: "OTOCO_ORDER_SUBMITTED",
          orderId: submitted.orderId,
          depositConfirmed: submitted.depositConfirmed === true,
          tradeSizeUsd: 20
        });
      } else if (submitted.status === "SUBMISSION_UNKNOWN") {
        await riskManager.markPendingEntryUnknown(intentId, submitted.orderId || null);
        results.push({
          mint: token.address,
          status: "SUBMISSION_UNKNOWN_RESERVED_NO_RETRY",
          orderId: submitted.orderId || null
        });
      } else {
        await riskManager.releasePendingEntry({
          intentId,
          reconciliationStatus: "CONFIRMED_NO_ORDER"
        });
        reserved = false;
        results.push({
          mint: token.address,
          status: "NOT_SUBMITTED",
          reason: submitted.reason || "EXECUTOR_DID_NOT_SUBMIT"
        });
      }
    } catch (error) {
      if (reserved) {
        if (submissionAttempted) {
          try { await riskManager.markPendingEntryUnknown(intentId); } catch {}
        } else {
          try {
            await riskManager.releasePendingEntry({
              intentId,
              reconciliationStatus: "CONFIRMED_NO_ORDER"
            });
          } catch {}
        }
      }
      results.push({
        mint: token.address,
        status: submissionAttempted ? "SUBMISSION_STATE_UNKNOWN_HOLD" : "PREPARE_FAILED_NO_ORDER",
        reason: safeErrorCode(error, "LIVE_EXECUTION_FAILED", 500)
      });
    }
  }

  return Object.freeze({
    mode: "JUPITER_TRIGGER_V2_OTOCO_AUTOMATION",
    submitted: results.filter(result => result.status === "OTOCO_ORDER_SUBMITTED").length,
    results: Object.freeze(results),
    warning: "An OTOCO order is a conditional entry, not an immediate market buy. Jupiter activates its TP/SL OCO after the parent fills. Orders with ambiguous submission outcomes remain reserved and are never retried automatically."
  });
}

module.exports = { executeLiveOtocoCandidates };
