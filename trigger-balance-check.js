"use strict";

const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");
const { ReadOnlyBalanceChecker } = require("./read-only-balance-checker");

async function main() {
  const client = new JupiterTriggerReadOnlyClient();
  await client.authenticate();
  const vault = await client.getVault();
  if (!vault || !vault.vaultPubkey) throw new Error("TRIGGER_VAULT_NOT_REGISTERED");

  const checker = new ReadOnlyBalanceChecker();
  const snapshot = await checker.getWalletAndVaultBalances({
    walletAddress: client.walletAddress,
    expectedWallet: process.env.EXPECTED_WALLET || client.walletAddress,
    vault
  });

  console.log("Read-only wallet/vault balance verification: passed");
  console.log("Wallet SOL:", snapshot.wallet.sol);
  console.log("Wallet USDC:", snapshot.wallet.usdc);
  console.log("Vault SOL:", snapshot.vault.sol);
  console.log("Vault USDC:", snapshot.vault.usdc);
  console.log("Combined USDC:", snapshot.combined.usdc);
  console.log("No transaction created, signed, or submitted. No funds moved.");
}

main().catch(error => {
  console.error("READ-ONLY BALANCE CHECK FAILED:", error.message);
  process.exitCode = 1;
});
