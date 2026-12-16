"use strict";

const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");

async function main() {
  const client = new JupiterTriggerReadOnlyClient();
  const auth = await client.authenticate();
  console.log("Jupiter Trigger authentication: passed");
  console.log("Wallet identity match: passed");

  let vault;
  try {
    vault = await client.getVault();
  } catch (error) {
    if (/HTTP_404/.test(error.message)) {
      console.log("Existing Privy vault: not registered");
      console.log("No vault was created. No funds were moved.");
      return;
    }
    throw error;
  }

  if (!vault || !vault.vaultPubkey) {
    throw new Error("TRIGGER_VAULT_RESPONSE_INVALID");
  }

  const history = await client.getActiveOrders({ limit: 100 });
  const count = Array.isArray(history.orders) ? history.orders.length : 0;
  console.log("Existing Privy vault: found");
  console.log("Active Trigger orders:", count);
  console.log("Vault address and order details withheld from logs.");
  console.log("Read-only check complete. No vault registration, deposit, signing, or order submission occurred.");
}

main().catch(error => {
  console.error("JUPITER TRIGGER READ-ONLY CHECK FAILED:", error.message);
  process.exitCode = 1;
});
