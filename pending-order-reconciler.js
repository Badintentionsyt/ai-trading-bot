"use strict";

// Reconciliation is deliberately adapter-driven: only a provider integration
// that can prove an outcome may release exposure or create a position.
async function reconcilePendingOrders({ riskManager, lookupOrder, walletAddress, now = Date.now() } = {}) {
  if (!riskManager || typeof riskManager.getPendingEntries !== "function" ||
      typeof riskManager.releasePendingEntry !== "function" ||
      typeof riskManager.recordOpen !== "function") {
    throw new Error("PENDING_ORDER_RECONCILIATION_REQUIRES_PERSISTENT_RISK_LEDGER");
  }
  if (!Number.isFinite(now)) throw new Error("RECONCILIATION_CLOCK_INVALID");

  const entries = await riskManager.getPendingEntries();
  if (!Array.isArray(entries)) throw new Error("PENDING_ENTRY_SNAPSHOT_INVALID");
  const results = [];

  for (const entry of entries) {
    if (!entry || typeof entry.intentId !== "string" || !entry.intentId) {
      results.push({ status: "UNRESOLVED", reason: "PENDING_ENTRY_ID_INVALID" });
      continue;
    }

    // RESERVED is persisted before the executor is called. The live path
    // durably changes it to SUBMISSION_UNKNOWN before any network submission.
    // Therefore a surviving RESERVED entry proves no submission was attempted.
    if (entry.status === "RESERVED") {
      try {
        await riskManager.releasePendingEntry({
          intentId: entry.intentId,
          reconciliationStatus: "CONFIRMED_NO_ORDER"
        });
        results.push({ intentId: entry.intentId, status: "CONFIRMED_NO_ORDER", action: "RELEASED_PRE_SUBMISSION_RESERVATION" });
      } catch (error) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: safeReason(error) });
      }
      continue;
    }

    if (!["SUBMISSION_UNKNOWN", "SUBMITTED"].includes(entry.status)) {
      results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "PENDING_ENTRY_STATUS_UNSUPPORTED" });
      continue;
    }
    if (typeof lookupOrder !== "function") {
      results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "AUTHORITATIVE_LOOKUP_UNAVAILABLE" });
      continue;
    }

    let outcome;
    try {
      outcome = await lookupOrder(Object.freeze({ ...entry, walletAddress: entry.walletAddress || walletAddress }));
    } catch (error) {
      results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: safeReason(error) });
      continue;
    }
    if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) {
      results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "PROVIDER_RESPONSE_INVALID" });
      continue;
    }

    if (outcome.status === "OPEN") {
      results.push({ intentId: entry.intentId, status: "ACTIVE", reason: "PROVIDER_CONFIRMS_ORDER_ACTIVE" });
      continue;
    }

    if (outcome.status === "CONFIRMED_NO_SUBMISSION") {
      const evidence = outcome.evidence;
      const completeHistory = evidence?.commitment === "confirmed" &&
        evidence.historyComplete === true &&
        evidence.transactionBodiesComplete === true &&
        evidence.matchingFillCount === 0 &&
        Number.isFinite(evidence.intentAgeMs) && evidence.intentAgeMs >= 0 &&
        Number.isSafeInteger(evidence.signaturesInspected) && evidence.signaturesInspected >= 0 &&
        Number.isSafeInteger(evidence.successfulTransactionsInspected) &&
        evidence.successfulTransactionsInspected >= 0;
      const signatureExpired = Boolean(entry.orderId) &&
        evidence?.type === "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
        evidence.signature === entry.orderId &&
        evidence.signatureStatus === "NOT_FOUND" &&
        Number.isSafeInteger(entry.lastValidBlockHeight) &&
        evidence.lastValidBlockHeight === entry.lastValidBlockHeight &&
        Number.isSafeInteger(evidence.observedBlockHeight) &&
        evidence.observedBlockHeight > entry.lastValidBlockHeight &&
        completeHistory;
      const blockhashExpired = !entry.orderId &&
        evidence?.type === "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
        Number.isSafeInteger(entry.lastValidBlockHeight) &&
        evidence.lastValidBlockHeight === entry.lastValidBlockHeight &&
        Number.isSafeInteger(evidence.observedBlockHeight) &&
        evidence.observedBlockHeight > entry.lastValidBlockHeight &&
        completeHistory;
      const legacyNoSignature = !entry.orderId &&
        evidence?.type === "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
        Number.isFinite(evidence.graceMs) &&
        evidence.graceMs >= 15 * 60 * 1000 &&
        evidence.intentAgeMs >= evidence.graceMs &&
        completeHistory;
      const signedLegacyGrace = Boolean(entry.orderId) &&
        evidence?.type === "SIGNATURE_ABSENT_AFTER_LEGACY_GRACE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
        evidence.signature === entry.orderId &&
        evidence.signatureStatus === "NOT_FOUND" &&
        Number.isFinite(evidence.graceMs) && evidence.graceMs >= 15 * 60 * 1000 &&
        evidence.intentAgeMs >= evidence.graceMs &&
        completeHistory;
      if (!(signatureExpired || blockhashExpired || legacyNoSignature || signedLegacyGrace)) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "NO_SUBMISSION_EVIDENCE_INCOMPLETE" });
        continue;
      }
      try {
        await riskManager.releasePendingEntry({
          intentId: entry.intentId,
          reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
          reconciliationEvidence: evidence
        });
        results.push({
          intentId: entry.intentId,
          status: "CONFIRMED_NO_SUBMISSION",
          reason: signatureExpired ? "EXPIRED_SIGNATURE_AND_COMPLETE_WALLET_HISTORY" :
            blockhashExpired ? "EXPIRED_BLOCKHASH_AND_COMPLETE_WALLET_HISTORY" :
              "COMPLETE_CONFIRMED_WALLET_HISTORY_AFTER_LEGACY_GRACE",
          evidence
        });
      } catch (error) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: safeReason(error) });
      }
      continue;
    }

    if (outcome.status === "FILLED") {
      const fill = outcome.fill;
      // A fill must identify the exact asset reserved by this intent.
      // Never relabel another mint's token amount as the intended position.
      if (fill?.mint !== entry.mint) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "CONFIRMED_FILL_MINT_MISMATCH" });
        continue;
      }
      const reportedOrderId = typeof fill?.orderId === "string" && fill.orderId.trim()
        ? fill.orderId : null;
      // If this intent already has a persisted provider order ID, a fill for
      // any other order must never be allowed to consume its reservation.
      if ((entry.orderId && reportedOrderId !== entry.orderId) || !reportedOrderId) {
        results.push({
          intentId: entry.intentId,
          status: "UNRESOLVED",
          reason: reportedOrderId ? "CONFIRMED_FILL_ORDER_ID_MISMATCH" : "CONFIRMED_FILL_ORDER_ID_MISSING"
        });
        continue;
      }
      // A known signature is the identity of this submitted order. Never
      // attach fill details to it merely because a provider omitted the
      // signature; require the actual fill evidence to carry the exact ID.
      const orderId = reportedOrderId;
      if (!orderId || !Number.isFinite(fill?.costUsd) || fill.costUsd <= 0 ||
          fill.costUsd > entry.costUsd + 0.000001 ||
          typeof fill.tokenAmount !== "string" || !/^\d+$/.test(fill.tokenAmount) ||
          BigInt(fill.tokenAmount) <= 0n ||
          !Number.isFinite(fill.entryPrice) || fill.entryPrice <= 0) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "CONFIRMED_FILL_DETAILS_INCOMPLETE" });
        continue;
      }
      try {
        await riskManager.recordOpen({
          mint: entry.mint,
          symbol: entry.symbol || "UNKNOWN",
          costUsd: fill.costUsd,
          tokenAmount: fill.tokenAmount,
          entryPrice: fill.entryPrice,
          orderId,
          intentId: entry.intentId
        });
        results.push({ intentId: entry.intentId, status: "FILLED_RECONCILED", orderId });
      } catch (error) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: safeReason(error) });
      }
      continue;
    }

    if (outcome.status === "CANCELLED_REFUNDED" || outcome.status === "FAILED_NO_FILL") {
      const evidence = outcome.reconciliationEvidence;
      const finalizedFailureProof = outcome.status === "FAILED_NO_FILL" &&
        evidence?.type === "FINALIZED_FAILED_TRANSACTION_NO_FILL" &&
        evidence.commitment === "finalized" &&
        evidence.signature === entry.orderId &&
        evidence.walletSignerVerified === true &&
        evidence.transactionFailed === true &&
        evidence.matchingFillCount === 0;
      if (!entry.orderId || outcome.orderId !== entry.orderId ||
          outcome.refundConfirmed !== true || outcome.final !== true ||
          !finalizedFailureProof) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: "TERMINAL_REFUND_NOT_PROVEN" });
        continue;
      }
      try {
        await riskManager.releasePendingEntry({
          intentId: entry.intentId,
          reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
          orderId: entry.orderId,
          reconciliationEvidence: evidence
        });
        results.push({ intentId: entry.intentId, status: "CONFIRMED_TERMINAL_REFUND", orderId: entry.orderId });
      } catch (error) {
        results.push({ intentId: entry.intentId, status: "UNRESOLVED", reason: safeReason(error) });
      }
      continue;
    }

    // A provider's "not found" is not proof that a transaction never landed:
    // indexing delay, retention, and RPC disagreement must remain fail-closed.
    results.push({
      intentId: entry.intentId,
      status: "UNRESOLVED",
      reason: outcome.status === "NOT_FOUND" ? "ABSENCE_NOT_FINAL_PROOF" : "PROVIDER_STATUS_UNRECOGNIZED"
    });
  }

  const unresolved = results.filter(item => ["UNRESOLVED", "ACTIVE"].includes(item.status)).length;
  return Object.freeze({
    checked: entries.length,
    resolved: entries.length - unresolved,
    unresolved,
    entryGateBlocked: unresolved > 0,
    results: Object.freeze(results)
  });
}

function safeReason(error) {
  return String(error?.message || "RECONCILIATION_FAILED").slice(0, 180);
}

module.exports = { reconcilePendingOrders };
