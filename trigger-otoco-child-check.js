"use strict";

const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");
const { reconcileOtocoChildren } = require("./jupiter-trigger-reconcile");

async function main() {
  const client = new JupiterTriggerReadOnlyClient();
  await client.authenticate();

  const active = await client.getAllOrderHistory({
    state: "active", pageSize: 100, maxPages: 10
  });
  // The free Jupiter API tier is rate-limited; leave a gap between history queries.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const past = await client.getAllOrderHistory({
    state: "past", pageSize: 100, maxPages: 10
  });
  if (active.complete !== true || past.complete !== true) {
    throw new Error("ORDER_HISTORY_NOT_COMPLETE");
  }

  const allOrders = [...active.orders, ...past.orders];
  const parents = allOrders.filter(order =>
    order && order.userPubkey === client.walletAddress && order.orderType === "otoco"
  );

  console.log("Jupiter Trigger read-only OTOCO child review");
  console.log("Wallet identity: verified");
  console.log("Active history records:", active.orders.length);
  console.log("Past history records:", past.orders.length);
  console.log("OTOCO parent records:", parents.length);

  let possible = 0;
  for (const parent of parents) {
    const result = reconcileOtocoChildren({
      parentOrder: parent,
      history: { orders: allOrders },
      walletAddress: client.walletAddress
    });
    possible += result.candidateCount;
    console.log(
      "Parent state:", parent.orderState || "unknown",
      "| possible OCO candidates:", result.candidateCount,
      "| protection:", result.childProtectionStatus
    );
  }

  console.log("Possible unlinked OCO candidates:", possible);
  console.log("Verified parent-child relationships: 0 (not exposed by documented history schema)");
  console.log("No transactions created, signed, submitted, cancelled, or withdrawn.");
}

main().catch(error => {
  console.error("OTOCO CHILD REVIEW FAILED:", error.message);
  process.exitCode = 1;
});
