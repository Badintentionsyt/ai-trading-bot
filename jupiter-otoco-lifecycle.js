"use strict";

const { USDC_MINT } = require("./jupiter-trigger-otoco");
const { reconcileOtocoChildren } = require("./jupiter-trigger-reconcile");

const ACTIVE_STATES = new Set(["pending", "open", "executing", "pending_withdraw"]);
const ENTRY_CONTEXTS = new Set(["buy_above", "buy_below"]);

function positiveRaw(value) {
  const text = String(value ?? "");
  return /^[0-9]+$/.test(text) && BigInt(text) > 0n ? text : null;
}

function findSuccessfulEntryFill(order) {
  const events = Array.isArray(order?.events) ? order.events : [];
  return events.find(event =>
    event?.type === "fill" &&
    event?.state === "success" &&
    ENTRY_CONTEXTS.has(event.orderContext)
  ) || null;
}

/**
 * Reconciles submitted OTOCO parents against a complete Trigger V2 history
 * snapshot. Only a confirmed parent fill with a documented buy context can
 * become a ledger position. Ambiguous, partial, and terminal-but-unrefunded
 * orders remain reserved; this function never submits or cancels orders.
 */
async function reconcileSubmittedOtocoEntries({
  history,
  walletAddress,
  riskManager
}) {
  if (!history || !Array.isArray(history.orders) || history.complete !== true) {
    throw new Error("COMPLETE_TRIGGER_HISTORY_REQUIRED");
  }
  if (typeof walletAddress !== "string" || !walletAddress.trim()) {
    throw new Error("WALLET_ADDRESS_REQUIRED");
  }
  if (!riskManager ||
      typeof riskManager.getPendingEntries !== "function" ||
      typeof riskManager.recordOpen !== "function") {
    throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
  }

  const pending = await riskManager.getPendingEntries();
  const byId = new Map(history.orders
    .filter(order => order && typeof order.id === "string")
    .map(order => [order.id, order]));
  const results = [];

  for (const reservation of pending) {
    if (!["SUBMITTED", "SUBMISSION_UNKNOWN"].includes(reservation.status) || !reservation.orderId) {
      results.push({ intentId: reservation.intentId, status: "WAITING_FOR_ORDER_ID" });
      continue;
    }

    const order = byId.get(reservation.orderId);
    if (!order) {
      results.push({ intentId: reservation.intentId, orderId: reservation.orderId, status: "ORDER_NOT_YET_VISIBLE" });
      continue;
    }
    if (order.userPubkey !== walletAddress ||
        order.orderType !== "otoco" ||
        order.inputMint !== USDC_MINT ||
        order.outputMint !== reservation.mint) {
      results.push({ intentId: reservation.intentId, orderId: order.id, status: "ORDER_IDENTITY_MISMATCH_HOLD" });
      continue;
    }

    if (ACTIVE_STATES.has(order.orderState)) {
      results.push({ intentId: reservation.intentId, orderId: order.id, status: "ENTRY_STILL_ACTIVE" });
      continue;
    }

    if (["expired", "cancelled"].includes(order.orderState)) {
      const refund = (Array.isArray(order.events) ? order.events : []).find(event =>
        event?.type === "withdrawal" &&
        event?.state === "success" &&
        event?.mint === USDC_MINT &&
        positiveRaw(event.amount)
      );
      const refundAmount = positiveRaw(refund?.amount);
      const expectedAmount = BigInt(Math.round(reservation.costUsd * 1_000_000));
      if (refundAmount && BigInt(refundAmount) >= expectedAmount - 10_000n &&
          typeof riskManager.releasePendingEntry === "function") {
        await riskManager.releasePendingEntry({
          intentId: reservation.intentId,
          reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
          orderId: order.id
        });
        results.push({
          intentId: reservation.intentId,
          orderId: order.id,
          status: "RESERVATION_RELEASED_AFTER_CONFIRMED_REFUND",
          refundedUsdc: Number(BigInt(refundAmount)) / 1_000_000
        });
        continue;
      }
      results.push({
        intentId: reservation.intentId,
        orderId: order.id,
        status: "TERMINAL_ORDER_REFUND_NOT_CONFIRMED_HOLD"
      });
      continue;
    }

    const fill = findSuccessfulEntryFill(order);
    if (order.orderState !== "filled" || !fill) {
      results.push({
        intentId: reservation.intentId,
        orderId: order.id,
        status: "TERMINAL_OR_AMBIGUOUS_ORDER_HOLD",
        orderState: order.orderState || "unknown"
      });
      continue;
    }

    const tokenAmount = positiveRaw(order.outputAmount);
    const inputUsed = positiveRaw(order.inputUsed || fill.amount);
    if (!tokenAmount || !inputUsed) {
      results.push({ intentId: reservation.intentId, orderId: order.id, status: "FILL_AMOUNTS_UNVERIFIED" });
      continue;
    }

    const costUsd = Number(BigInt(inputUsed)) / 1_000_000;
    if (!Number.isFinite(costUsd) ||
        Math.abs(costUsd - reservation.costUsd) > 0.01 ||
        costUsd <= 0) {
      results.push({ intentId: reservation.intentId, orderId: order.id, status: "FILLED_COST_MISMATCH_HOLD" });
      continue;
    }

    await riskManager.recordOpen({
      mint: reservation.mint,
      symbol: reservation.symbol || "UNKNOWN",
      costUsd,
      tokenAmount,
      // Price is expressed per smallest token unit; monitoring uses raw units
      // and USD value quotes, so this field is informational only.
      entryPrice: costUsd / Number(BigInt(tokenAmount)),
      orderId: order.id,
      intentId: reservation.intentId
    });
    results.push({
      intentId: reservation.intentId,
      orderId: order.id,
      status: "POSITION_RECORDED",
      costUsd,
      tokenAmount
    });
  }

  return Object.freeze({
    mode: "READ_ONLY_HISTORY_TO_LEDGER_RECONCILIATION",
    liveExecution: false,
    checked: pending.length,
    results: Object.freeze(results),
    noTransactionsSubmitted: true
  });
}

module.exports = {
  reconcileSubmittedOtocoEntries,
  findSuccessfulEntryFill,
  positiveRaw,
  ACTIVE_STATES,
  ENTRY_CONTEXTS
};
