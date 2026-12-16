"use strict";

// Registers only an empty Jupiter Trigger V2 Privy vault.
// No deposit crafting, transaction signing, order creation, or token movement.
const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");

async function main() {
  const client = new JupiterTriggerReadOnlyClient();
  await client.authenticate();
  console.log("Jupiter Trigger authentication: passed");
  console.log("Wallet identity match: passed");

  let vault;
  try {
    vault = await client.getVault();
  } catch (error) {
    if (!/HTTP_404/.test(error.message)) throw error;
    console.log("No existing vault found; requesting empty vault registration.");
    try {
      await client.request("/vault/register");
    } catch (registerError) {
      // A concurrent/previous registration may report 409; verify below.
      if (!/HTTP_409/.test(registerError.message)) throw registerError;
      console.log("Jupiter reports the vault is already registered; verifying it.");
    }
    vault = await client.getVault();
  }

  if (!vault || typeof vault.vaultPubkey !== "string" || !vault.vaultPubkey) {
    throw new Error("TRIGGER_VAULT_REGISTRATION_NOT_VERIFIED");
  }

  console.log("Empty Jupiter Privy vault: registered and verified");
  console.log("Vault address withheld from logs.");
  console.log("No deposit was crafted or signed. No funds moved. No orders or trades were created.");
}

main().catch(error => {
  console.error("JUPITER EMPTY VAULT REGISTRATION FAILED:", error.message);
  process.exitCode = 1;
});
