"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");
const { reconcileOtocoChildren } = require("./jupiter-trigger-reconcile");

function buildOtocoChildReport({ active, past, walletAddress, timestamp = new Date().toISOString() }) {
  if (!active || active.complete !== true || !Array.isArray(active.orders) ||
      !past || past.complete !== true || !Array.isArray(past.orders)) {
    throw new Error("ORDER_HISTORY_NOT_COMPLETE");
  }
  if (typeof walletAddress !== "string" || !walletAddress) {
    throw new Error("WALLET_REQUIRED");
  }
  const allOrders = [...active.orders, ...past.orders];
  const parents = allOrders.filter(order =>
    order && order.userPubkey === walletAddress && order.orderType === "otoco"
  );
  const reviews = parents.map(parent => {
    const result = reconcileOtocoChildren({
      parentOrder: parent,
      history: { orders: allOrders },
      walletAddress
    });
    return {
      orderId: result.parentOrderId,
      parentState: parent.orderState || "unknown",
      rawState: parent.rawState || "unknown",
      parentFilled: result.parentFilled,
      possibleOcoCandidates: result.candidateCount,
      childProtectionStatus: result.childProtectionStatus,
      relationVerified: result.relationVerified
    };
  });
  return {
    version: 1,
    timestamp,
    mode: "READ_ONLY_OTOCO_HISTORY_RECONCILIATION",
    activeHistoryRecords: active.orders.length,
    pastHistoryRecords: past.orders.length,
    otocoParentRecords: reviews.length,
    possibleUnlinkedOcoCandidates: reviews.reduce((sum, item) => sum + item.possibleOcoCandidates, 0),
    verifiedParentChildRelationships: 0,
    orders: reviews,
    safety: {
      transactionsCreated: false,
      transactionsSigned: false,
      depositsMade: false,
      ordersSubmitted: false,
      ordersCancelled: false,
      fundsWithdrawn: false
    },
    limitation: "Jupiter's documented order-history response does not expose a parent-to-child order identifier. Candidate matching is not proof of child protection."
  };
}

async function writeReport(report, reportPath = path.join(process.cwd(), "data", "otoco-history-report.json")) {
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  const temporaryPath = reportPath + ".tmp";
  await fs.writeFile(temporaryPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  await fs.rename(temporaryPath, reportPath);
  return reportPath;
}

async function main({
  client = new JupiterTriggerReadOnlyClient(),
  reportPath = path.join(process.cwd(), "data", "otoco-history-report.json")
} = {}) {
  await client.authenticate();

  const active = await client.getAllOrderHistory({
    state: "active", pageSize: 100, maxPages: 10
  });
  // The free Jupiter API tier is rate-limited; leave a gap between history queries.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const past = await client.getAllOrderHistory({
    state: "past", pageSize: 100, maxPages: 10
  });
  const report = buildOtocoChildReport({
    active, past, walletAddress: client.walletAddress
  });
  await writeReport(report, reportPath);

  console.log("Jupiter Trigger read-only OTOCO history review");
  console.log("Wallet identity: verified");
  console.log("Active history records:", report.activeHistoryRecords);
  console.log("Past history records:", report.pastHistoryRecords);
  console.log("OTOCO parent records:", report.otocoParentRecords);
  for (const order of report.orders) {
    console.log(
      "Parent:", order.orderId,
      "| state:", order.parentState,
      "| possible OCO candidates:", order.possibleOcoCandidates,
      "| protection:", order.childProtectionStatus
    );
  }
  console.log("Possible unlinked OCO candidates:", report.possibleUnlinkedOcoCandidates);
  console.log("Verified parent-child relationships: 0 (not exposed by documented history schema)");
  console.log("Read-only report saved:", reportPath);
  console.log("No transactions created, signed, submitted, cancelled, or withdrawn.");
  return report;
}

if (require.main === module) {
  main().catch(error => {
    console.error("OTOCO CHILD REVIEW FAILED:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildOtocoChildReport, writeReport, main };
