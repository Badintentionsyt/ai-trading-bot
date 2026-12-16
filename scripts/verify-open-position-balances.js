"use strict";

// Read-only verification that every persisted open position matches the
// configured Phantom wallet's on-chain SPL / Token-2022 balance.
const fs = require("node:fs/promises");
const path = require("node:path");
const { ReadOnlyBalanceChecker } = require("../read-only-balance-checker");

async function main() {
  const wallet = process.env.EXPECTED_WALLET;
  if (!wallet) throw new Error("EXPECTED_WALLET_REQUIRED");
  const statePath = process.env.RISK_STATE_PATH || path.join(process.cwd(), "data", "risk-state.json");
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));
  const positions = Object.values(state.openPositions || {});
  if (!positions.length) {
    console.log("POSITION_BALANCE_VERIFICATION:", JSON.stringify({
      wallet, checked: 0, status: "NO_OPEN_POSITIONS", readOnly: true,
      transactionCreated: false, transactionSigned: false, transactionSubmitted: false,
      ledgerModified: false
    }, null, 2));
    return;
  }
  const checker = new ReadOnlyBalanceChecker();
  const results = [];
  for (const position of positions) {
    const balance = await checker.getTokenBalance(wallet, position.mint);
    const expectedRaw = String(position.tokenAmount);
    const actualRaw = String(balance.raw);
    results.push({
      mint: position.mint,
      symbol: position.symbol || null,
      expectedRaw,
      actualRaw,
      decimals: balance.decimals,
      matches: expectedRaw === actualRaw
    });
  }
  const mismatches = results.filter(item => !item.matches);
  const report = {
    wallet,
    checked: results.length,
    matched: results.length - mismatches.length,
    mismatches: mismatches.length,
    results,
    status: mismatches.length ? "POSITION_BALANCE_MISMATCH" : "ALL_POSITIONS_MATCH",
    readOnly: true,
    transactionCreated: false,
    transactionSigned: false,
    transactionSubmitted: false,
    ledgerModified: false
  };
  console.log("POSITION_BALANCE_VERIFICATION:", JSON.stringify(report, null, 2));
  if (mismatches.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error("POSITION_BALANCE_VERIFICATION_FAILED:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
