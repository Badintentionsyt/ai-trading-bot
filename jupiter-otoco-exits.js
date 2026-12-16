"use strict";

const { USDC_MINT } = require("./jupiter-trigger-otoco");
const { reconcileOtocoChildren } = require("./jupiter-trigger-reconcile");

function positiveRaw(value) {
  const text = String(value ?? "");
  return /^[0-9]+$/.test(text) && BigInt(text) > 0n ? text : null;
}

function findSuccessfulExitFill(order) {
  const events = Array.isArray(order?.events) ? order.events : [];
  return events.find(event =>
    event?.type === "fill" &&
    event?.state === "success" &&
    ["take_profit", "stop_loss"].includes(event.orderContext) &&
    event.outputMint === USDC_MINT &&
    positiveRaw(event.outputAmount)
  ) || null;
}

/**
 * Reconcile OTOCO child exits into the local risk ledger. Jupiter history has
 * no direct parent-child identifier, so close only on one unique child match
 * by wallet, vault, mint direction, exact token amount and chronology.
 */
async function reconcileOpenOtocoExits({ history, walletAddress, riskManager }) {
  if (!history || !Array.isArray(history.orders) || history.complete !== true) {
    throw new Error("COMPLETE_TRIGGER_HISTORY_REQUIRED");
  }
  if (typeof walletAddress !== "string" || !walletAddress.trim()) {
    throw new Error("WALLET_ADDRESS_REQUIRED");
  }
  if (!riskManager ||
      typeof riskManager.getPositions !== "function" ||
      typeof riskManager.recordClose !== "function") {
    throw new Error("PERSISTENT_RISK_MANAGER_REQUIRED");
  }

  const positions = await riskManager.getPositions();
  const byId = new Map(history.orders
    .filter(order => order && typeof order.id === "string")
    .map(order => [order.id, order]));
  const results = [];

  for (const position of positions) {
    const parent = byId.get(position.entryOrderId);
    if (!parent || parent.userPubkey !== walletAddress ||
        parent.orderType !== "otoco" ||
        parent.outputMint !== position.mint ||
        parent.orderState !== "filled" ||
        positiveRaw(parent.outputAmount) !== position.tokenAmount) {
      results.push({ mint: position.mint, status: "PARENT_ENTRY_NOT_VERIFIED" });
      continue;
    }

    const matches = reconcileOtocoChildren({
      parentOrder: parent,
      history,
      walletAddress
    });
    if (matches.candidateCount !== 1) {
      results.push({
        mint: position.mint,
        status: matches.candidateCount > 1
          ? "AMBIGUOUS_CHILD_ORDERS_HOLD"
          : "NO_MATCHING_CHILD_ORDER",
        candidateCount: matches.candidateCount,
        relationshipVerified: false
      });
      continue;
    }

    const child = byId.get(matches.candidates[0].id);
    const fill = findSuccessfulExitFill(child);
    if (!child || child.orderState !== "filled" || !fill) {
      results.push({
        mint: position.mint,
        childOrderId: child?.id || null,
        status: "CHILD_EXIT_NOT_CONFIRMED",
        relationshipVerified: false
      });
      continue;
    }

    const proceedsRaw = positiveRaw(fill.outputAmount);
    if (!proceedsRaw ||
        (child.outputAmount != null && positiveRaw(child.outputAmount) !== proceedsRaw)) {
      results.push({
        mint: position.mint,
        childOrderId: child.id,
        status: "EXIT_PROCEEDS_UNVERIFIED",
        relationshipVerified: false
      });
      continue;
    }

    const proceedsUsd = Number(BigInt(proceedsRaw)) / 1_000_000;
    if (!Number.isFinite(proceedsUsd) || proceedsUsd < 0) {
      results.push({ mint: position.mint, childOrderId: child.id, status: "EXIT_PROCEEDS_INVALID" });
      continue;
    }

    await riskManager.recordClose({
      mint: position.mint,
      proceedsUsd,
      orderId: child.id
    });
    results.push({
      mint: position.mint,
      childOrderId: child.id,
      exit: fill.orderContext,
      proceedsUsd,
      status: "POSITION_CLOSED_FROM_CONFIRMED_CHILD_FILL",
      relationshipVerified: false,
      relationshipBasis: "UNIQUE_MATCH_BY_WALLET_VAULT_MINT_AMOUNT_AND_TIME"
    });
  }

  return Object.freeze({
    mode: "READ_ONLY_HISTORY_TO_LEDGER_EXIT_RECONCILIATION",
    liveExecution: false,
    checked: positions.length,
    results: Object.freeze(results),
    noTransactionsSubmitted: true
  });
}

module.exports = { reconcileOpenOtocoExits, findSuccessfulExitFill, positiveRaw };
