"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { scanTokens, isValidSolanaAddress } = require("../scanner");
const { JupiterTokenSafetyChecker } = require("../jupiter-token-safety");

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main() {
  const mint = String(process.env.SIGNAL_MINT || "").trim();
  if (!isValidSolanaAddress(mint)) throw new Error("SIGNAL_MINT_INVALID");

  console.log("MANUAL SIGNAL INTAKE — READ ONLY");
  console.log("Mint:", mint);
  console.log("No wallet, signer, swap executor, or transaction submission is loaded.");

  const tokens = await scanTokens({
    discover: async () => [{
      address: mint,
      discoverySources: ["MANUAL_SIGNAL_INBOX"]
    }]
  });

  const token = tokens.find(item => item && item.address === mint) || null;
  const safetyChecker = new JupiterTokenSafetyChecker();
  let safety = null;
  let safetyError = null;
  try {
    const results = await safetyChecker.checkMints([mint]);
    safety = results[mint] || null;
  } catch (error) {
    safetyError = String(error?.message || error).slice(0, 240);
  }

  const scannerEligible = token?.eligible === true;
  const safetyPassed = safety?.safeForPreflight === true;
  const approvedForNextStage = scannerEligible && safetyPassed;
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "READ_ONLY_MANUAL_SIGNAL_INTAKE",
    mint,
    tokenFoundInMarketData: Boolean(token),
    token: token ? {
      name: token.name || null,
      symbol: token.symbol || "UNKNOWN",
      priceUsd: Number.isFinite(token.price) ? token.price : null,
      liquidityUsd: Number.isFinite(token.liquidity) ? token.liquidity : null,
      volume24hUsd: Number.isFinite(token.volume24h) ? token.volume24h : null,
      score: Number.isFinite(token.score) ? token.score : null,
      eligible: scannerEligible,
      rejectionReasons: Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [],
      earlyEntry: token.earlyEntry || null,
      discoverySources: token.discoverySources || []
    } : null,
    tokenSafety: safety,
    tokenSafetyError: safetyError,
    decision: approvedForNextStage ? "PASS_READ_ONLY_ONLY" : "REJECT_OR_INCOMPLETE",
    blockers: [
      ...(!token ? ["TOKEN_NOT_FOUND_IN_MARKET_DATA"] : []),
      ...(token && !scannerEligible ? (token.rejectionReasons || ["SCANNER_REJECTED"]) : []),
      ...(!safetyPassed ? [safetyError || safety?.rejectionReason || "TOKEN_SAFETY_NOT_CONFIRMED"] : [])
    ],
    execution: {
      submitted: false,
      transactionSignature: null,
      reason: "MANUAL_SIGNAL_INTAKE_NEVER_SUBMITS_TRADES"
    }
  };

  const outputPath = path.join(process.cwd(), "manual-signal-report.json");
  await fs.writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log("SIGNAL_REPORT:", JSON.stringify(report, null, 2));

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = [
      "# Manual signal intake (read-only)",
      "",
      "- Mint: `" + mint + "`",
      "- Token found: **" + (report.tokenFoundInMarketData ? "yes" : "no") + "**",
      "- Scanner eligible: **" + (scannerEligible ? "yes" : "no") + "**",
      "- Token safety: **" + (safetyPassed ? "passed" : "not confirmed") + "**",
      "- Decision: **" + report.decision + "**",
      "- Transaction submitted: **no**",
      "",
      "## Blockers",
      ...(report.blockers.length ? report.blockers.map(item => "- `" + String(item).replace(/\n/g, " ") + "`") : ["- None"]),
      "",
      "Full JSON report is attached as a workflow artifact."
    ];
    await fs.appendFile(summaryPath, lines.join("\n") + "\n");
  }
  console.log("REPORT_PATH:", outputPath);
}

main().catch(error => fail(String(error?.stack || error)));
