"use strict";

/*
 * Predator X — read-only OTOCO preview and history reconciliation.
 * This module never signs, deposits, submits, cancels, or withdraws.
 */

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "_REQUIRED");
  return value;
}

function buildOtocoPreview(plan) {
  if (!plan || plan.mode !== "OTOCO_PLAN_ONLY" || plan.liveExecution !== false) {
    throw new Error("UNSAFE_OR_INVALID_PLAN");
  }
  if (!plan.deposit || !plan.order || plan.deposit.orderSubType !== "otoco" ||
      plan.order.orderType !== "otoco") {
    throw new Error("OTOCO_PLAN_FIELDS_INVALID");
  }
  const wallet = requiredString(plan.order.userPubkey, "WALLET");
  const tokenMint = requiredString(plan.tokenMint, "TOKEN_MINT");
  const amount = requiredString(plan.usdcAmountRaw, "USDC_AMOUNT");
  const prices = plan.prices || {};
  for (const key of ["referenceEntryPriceUsd", "slPriceUsd", "tpPriceUsd"]) {
    if (!Number.isFinite(prices[key]) || prices[key] <= 0) {
      throw new Error("PLAN_PRICE_INVALID_" + key.toUpperCase());
    }
  }
  if (plan.order.inputAmount !== amount || plan.order.outputMint !== tokenMint ||
      plan.deposit.userAddress !== wallet || plan.deposit.outputMint !== tokenMint) {
    throw new Error("PLAN_FIELDS_MISMATCH");
  }
  return Object.freeze({
    mode: "READ_ONLY_PREVIEW",
    liveExecution: false,
    wallet,
    tokenMint,
    inputMint: plan.order.inputMint,
    usdcAmountRaw: amount,
    estimatedOrderValueUsd: plan.estimatedOrderValueUsd,
    entryTriggerPriceUsd: prices.referenceEntryPriceUsd,
    stopLossTriggerPriceUsd: prices.slPriceUsd,
    takeProfitTriggerPriceUsd: prices.tpPriceUsd,
    slippageBps: Object.freeze({
      parent: plan.order.slippageBps,
      takeProfit: plan.order.tpSlippageBps,
      stopLoss: plan.order.slSlippageBps
    }),
    expiresAt: plan.order.expiresAt,
    custody: plan.custody,
    approvalRequired: true,
    transactionCreated: false,
    transactionSigned: false,
    fundsMoved: false,
    orderSubmitted: false
  });
}

function reconcileOtocoChildren({ parentOrder, history, walletAddress }) {
  const wallet = requiredString(walletAddress, "WALLET");
  if (!parentOrder || parentOrder.userPubkey !== wallet ||
      parentOrder.orderType !== "otoco") {
    throw new Error("OTOCO_PARENT_IDENTITY_INVALID");
  }
  if (!history || !Array.isArray(history.orders)) {
    throw new Error("ORDER_HISTORY_RESPONSE_INVALID");
  }

  const parentFilled = parentOrder.orderState === "filled" ||
    parentOrder.rawState === "fill_success";
  if (!parentFilled) {
    return Object.freeze({
      mode: "READ_ONLY_CHILD_RECONCILIATION",
      parentOrderId: typeof parentOrder.id === "string" ? parentOrder.id : null,
      parentFilled: false,
      candidateCount: 0,
      candidates: Object.freeze([]),
      childProtectionStatus: "NOT_ACTIVE_PARENT_NOT_FILLED",
      relationVerified: false
    });
  }

  // Match on the actual output amount as well as wallet, vault, mint direction,
  // and chronology. This sharply reduces false positives, but Jupiter history
  // still exposes no explicit parent-to-child identifier.
  if (typeof parentOrder.privyWalletPubkey !== "string" ||
      !parentOrder.privyWalletPubkey.trim()) {
    return Object.freeze({
      mode: "READ_ONLY_CHILD_RECONCILIATION",
      parentOrderId: typeof parentOrder.id === "string" ? parentOrder.id : null,
      parentFilled: true,
      candidateCount: 0,
      candidates: Object.freeze([]),
      childProtectionStatus: "PARENT_VAULT_IDENTITY_UNAVAILABLE",
      relationVerified: false
    });
  }
  const parentOutputAmount = String(parentOrder.outputAmount || "");
  if (!/^[0-9]+$/.test(parentOutputAmount) || BigInt(parentOutputAmount) <= 0n) {
    return Object.freeze({
      mode: "READ_ONLY_CHILD_RECONCILIATION",
      parentOrderId: typeof parentOrder.id === "string" ? parentOrder.id : null,
      parentFilled: true,
      candidateCount: 0,
      candidates: Object.freeze([]),
      childProtectionStatus: "PARENT_OUTPUT_AMOUNT_UNAVAILABLE",
      relationVerified: false
    });
  }
  const fillEvents = Array.isArray(parentOrder.events)
    ? parentOrder.events.filter(event => event && event.type === "fill" && event.state === "success")
    : [];
  const fillTimestamp = fillEvents.reduce((latest, event) =>
    Number.isFinite(event.timestamp) ? Math.max(latest, event.timestamp) : latest, 0);
  const earliestChildTimestamp = fillTimestamp || parentOrder.updatedAt;
  const candidates = history.orders.filter(order => {
    if (!order || order.userPubkey !== wallet || order.orderType !== "oco") return false;
    if (order.inputMint !== parentOrder.outputMint ||
        order.outputMint !== parentOrder.inputMint) return false;
    if (typeof order.privyWalletPubkey !== "string" ||
        order.privyWalletPubkey !== parentOrder.privyWalletPubkey) return false;
    if (String(order.initialInputAmount || "") !== parentOutputAmount) return false;
    if (Number.isFinite(earliestChildTimestamp) && Number.isFinite(order.createdAt) &&
        order.createdAt < earliestChildTimestamp) return false;
    return true;
  }).map(order => Object.freeze({
    id: typeof order.id === "string" ? order.id : null,
    orderState: typeof order.orderState === "string" ? order.orderState : "unknown",
    rawState: typeof order.rawState === "string" ? order.rawState : "unknown",
    createdAt: Number.isFinite(order.createdAt) ? order.createdAt : null,
    updatedAt: Number.isFinite(order.updatedAt) ? order.updatedAt : null,
    matchedInputAmount: String(order.initialInputAmount),
    parentOutputAmount,
    relationship: "UNLINKED_CANDIDATE_NOT_PROVEN_CHILD"
  }));

  return Object.freeze({
    mode: "READ_ONLY_CHILD_RECONCILIATION",
    parentOrderId: typeof parentOrder.id === "string" ? parentOrder.id : null,
    parentFilled: true,
    candidateCount: candidates.length,
    candidates: Object.freeze(candidates),
    childProtectionStatus: candidates.some(candidate => candidate.orderState === "open")
      ? "POSSIBLE_ACTIVE_OCO_FOUND_RELATION_UNVERIFIED"
      : candidates.length
        ? "POSSIBLE_CHILD_RECORDS_FOUND_STATE_UNVERIFIED"
        : "NO_POTENTIAL_CHILD_RECORD_FOUND",
    relationVerified: false,
    note: "Jupiter's documented price-order history does not expose a parent-to-child identifier. Matching wallet, mint direction, vault, and timestamps can identify candidates only; it cannot prove these OCO records belong to this OTOCO parent or that both exit legs are currently active."
  });
}

function reconcileOtocoHistory({ history, walletAddress, tokenMint }) {
  const wallet = requiredString(walletAddress, "WALLET");
  const mint = requiredString(tokenMint, "TOKEN_MINT");
  if (!history || !Array.isArray(history.orders)) {
    throw new Error("ORDER_HISTORY_RESPONSE_INVALID");
  }
  const matching = history.orders.filter(order =>
    order && order.userPubkey === wallet &&
    order.orderType === "otoco" &&
    order.outputMint === mint
  );
  const orders = matching.map(order => {
    const state = String(order.orderState || "unknown");
    let parentStatus = "UNKNOWN";
    if (state === "pending") parentStatus = "PENDING_DEPOSIT";
    else if (state === "open") parentStatus = "WAITING_FOR_ENTRY";
    else if (state === "executing") parentStatus = "EXECUTING";
    else if (state === "filled") parentStatus = "PARENT_FILLED";
    else if (state === "pending_withdraw") parentStatus = "WITHDRAWAL_ACTION_REQUIRED";
    else if (state === "cancelled") parentStatus = "CANCELLED";
    else if (state === "expired") parentStatus = "EXPIRED";
    else if (state === "failed") parentStatus = "FAILED";

    const fillEvents = Array.isArray(order.events)
      ? order.events.filter(event => event && event.type === "fill" && event.state === "success")
      : [];
    const contexts = fillEvents
      .map(event => typeof event.orderContext === "string" ? event.orderContext : "")
      .filter(Boolean);
    const entryFillEventObserved = contexts.some(context =>
      context === "buy_below" || context === "buy_above"
    );
    const takeProfitFillObserved = contexts.includes("take_profit");
    const stopLossFillObserved = contexts.includes("stop_loss");
    const exitFillStatus = takeProfitFillObserved && stopLossFillObserved
      ? "CONFLICTING_TP_AND_SL_FILL_EVENTS"
      : takeProfitFillObserved
        ? "TAKE_PROFIT_FILL_OBSERVED"
        : stopLossFillObserved
          ? "STOP_LOSS_FILL_OBSERVED"
          : "NO_EXIT_FILL_OBSERVED";

    return Object.freeze({
      id: typeof order.id === "string" ? order.id : null,
      parentStatus,
      rawState: typeof order.rawState === "string" ? order.rawState : "unknown",
      entryFillEventObserved,
      takeProfitFillObserved,
      stopLossFillObserved,
      exitFillStatus,
      outputAmount: order.outputAmount == null ? null : String(order.outputAmount),
      updatedAt: order.updatedAt == null ? null : order.updatedAt,
      positionState: takeProfitFillObserved || stopLossFillObserved
        ? "EXIT_FILL_OBSERVED"
        : entryFillEventObserved && parentStatus === "PARENT_FILLED"
          ? "ENTRY_FILLED_EXIT_STATUS_UNVERIFIED"
          : "ENTRY_NOT_CONFIRMED",
      exitProtection: "NOT_VERIFIED_FROM_PARENT_HISTORY",
      note: "A successful child fill event is evidence of an exit fill, not evidence that the position remains protected. Parent history alone cannot prove both child OCO legs are currently active."
    });
  });
  return Object.freeze({
    mode: "READ_ONLY_RECONCILIATION",
    liveExecution: false,
    wallet,
    tokenMint: mint,
    matchingOrderCount: orders.length,
    orders: Object.freeze(orders),
    noTransactionsSubmitted: true
  });
}

module.exports = { buildOtocoPreview, reconcileOtocoHistory, reconcileOtocoChildren };
