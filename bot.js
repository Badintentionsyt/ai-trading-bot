"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const { scanTokens, SETTINGS: SCANNER_SETTINGS } = require("./scanner");
const { RiskManager, CONFIG: RISK_CONFIG } = require("./risk-manager");
const { JupiterExecutor } = require("./jupiter-executor");
const { PositionMonitor, fetchSolUsdPrice } = require("./position-monitor");
const { JupiterTokenSafetyChecker } = require("./jupiter-token-safety");
const { runCandidatePreflight, createRateLimitedExecutor } = require("./candidate-preflight");
const { JupiterTriggerReadOnlyClient } = require("./jupiter-trigger-client");
const { reconcileSubmittedOtocoEntries } = require("./jupiter-otoco-lifecycle");

const CONFIG = Object.freeze({
  name: "Predator X",
  network: "solana",
  bankrollUSD: 100,
  tradeSizeUSD: 20,
  maxOpenPositions: 5,
  stopLossPercent: 15,
  takeProfitPercent: 30,
  maxDailyLossUSD: 50,
  minLiquidity: 10000,
  minVolume24h: 25000,
  minTransactions24h: 50,
  autoBuy: false,
  autoSell: false,
  liveTradingEnabled: false
});

function validateConfig() {
  if (CONFIG.bankrollUSD <= 0 || CONFIG.tradeSizeUSD <= 0) {
    throw new Error("Invalid bankroll or trade size.");
  }
  if (CONFIG.tradeSizeUSD > CONFIG.bankrollUSD) {
    throw new Error("Trade size exceeds bankroll.");
  }
  if (CONFIG.stopLossPercent <= 0 || CONFIG.takeProfitPercent <= 0) {
    throw new Error("Invalid exit thresholds.");
  }
  if (
    CONFIG.minLiquidity !== SCANNER_SETTINGS.minLiquidity ||
    CONFIG.minVolume24h !== SCANNER_SETTINGS.minVolume24h ||
    CONFIG.minTransactions24h !== SCANNER_SETTINGS.minTransactions24h
  ) {
    throw new Error("Bot and scanner eligibility thresholds do not match.");
  }
  if (
    CONFIG.tradeSizeUSD !== RISK_CONFIG.tradeSizeUsd ||
    CONFIG.maxOpenPositions !== RISK_CONFIG.maxOpenPositions ||
    CONFIG.maxDailyLossUSD !== RISK_CONFIG.maxDailyLossUsd
  ) {
    throw new Error("Bot and persistent risk-manager limits do not match.");
  }
  if (CONFIG.liveTradingEnabled || CONFIG.autoBuy || CONFIG.autoSell) {
    throw new Error("LIVE_EXECUTION_NOT_WIRED: trading must remain disabled.");
  }
  return true;
}

async function runScanner({ scanner = scanTokens, riskManager } = {}) {
  if (!riskManager || typeof riskManager.canOpen !== "function") {
    throw new Error("Persistent risk manager is required.");
  }

  console.log("\n================================");
  console.log("PREDATOR X: SCANNING / READ-ONLY PREFLIGHT");
  console.log("================================\n");

  const tokens = await scanner();
  const approved = [];
  const rejected = [];

  for (const token of tokens) {
    if (!token || token.eligible !== true || !token.address) {
      rejected.push({
        symbol: token?.symbol || "UNKNOWN",
        reason: (token?.rejectionReasons || ["SCANNER_REJECTED"]).join(", ")
      });
      continue;
    }

    const risk = await riskManager.canOpen({
      mint: token.address,
      costUsd: CONFIG.tradeSizeUSD
    });

    if (!risk || risk.ok !== true) {
      rejected.push({
        symbol: token.symbol || "UNKNOWN",
        reason: risk?.reason || "PERSISTENT_RISK_REJECTED"
      });
      continue;
    }

    approved.push({
      ...token,
      suggestedPositionSize: CONFIG.tradeSizeUSD,
      executionStatus: "NOT_EXECUTED"
    });
  }

  const state = typeof riskManager.snapshot === "function"
    ? riskManager.snapshot()
    : null;

  console.log("Tokens scanned:", tokens.length);
  console.log("Risk-approved candidates:", approved.length);
  console.log("Rejected:", rejected.length);
  if (state) {
    console.log("Persistent open positions:", state.openPositions);
    console.log("Persistent exposure USD:", state.exposureUsd);
    console.log("Daily loss USD:", state.dailyLossUsd);
    console.log("Trading halted:", state.tradingHalted);
  }
  console.log("LIVE BUY/SELL: DISABLED — NO TRANSACTIONS SUBMITTED");
  console.log("\nAPPROVED CANDIDATES:");
  console.log(JSON.stringify(approved, null, 2));
  console.log("\nREJECTIONS:");
  console.log(JSON.stringify(rejected, null, 2));

  return { approved, rejected, state };
}

function buildRunReport({ scan, preflight, positionMonitoring, state, timestamp = new Date().toISOString() }) {
  const results = Array.isArray(preflight?.results) ? preflight.results : [];
  return {
    version: 1,
    timestamp,
    mode: "READ_ONLY_QUOTE_PREFLIGHT",
    liveExecution: false,
    riskLimits: {
      tradeSizeUsd: CONFIG.tradeSizeUSD,
      maxOpenPositions: CONFIG.maxOpenPositions,
      maxDailyLossUsd: CONFIG.maxDailyLossUSD,
      stopLossPercent: CONFIG.stopLossPercent,
      takeProfitPercent: CONFIG.takeProfitPercent
    },
    scan: {
      approved: scan.approved.length,
      rejected: scan.rejected.length,
      scanned: scan.approved.length + scan.rejected.length
    },
    preflight: {
      mode: preflight?.mode || "NOT_RUN",
      checked: Number.isInteger(preflight?.checked) ? preflight.checked : results.length,
      skipped: Number.isInteger(preflight?.skipped) ? preflight.skipped : 0,
      results: results.map(result => ({
        mint: result.mint || null,
        symbol: result.symbol || "UNKNOWN",
        mode: result.mode || "UNKNOWN",
        reason: result.reason || null,
        estimatedTokenOut: result.estimatedTokenOut || null,
        estimatedUsdcBack: Number.isFinite(result.estimatedUsdcBack) ? result.estimatedUsdcBack : null,
        roundTripLossPercent: Number.isFinite(result.roundTripLossPercent) ? result.roundTripLossPercent : null,
        otocoPlanStatus: result.otocoPlan?.status || null,
        otocoPlanReason: result.otocoPlan?.reason || null,
        execution: result.execution || "NOT_EXECUTED"
      }))
    },
    positions: positionMonitoring || { checked: 0, results: [], warning: "POSITION_MONITOR_NOT_RUN" },
    risk: state || null,
    safety: {
      transactionsSubmitted: false,
      depositsMade: false,
      liveTradingEnabled: false
    }
  };
}

async function writeRunReport(report, reportPath = path.join(process.cwd(), "data", "latest-run-report.json")) {
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  const temporaryPath = reportPath + ".tmp";
  await fs.writeFile(temporaryPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  await fs.rename(temporaryPath, reportPath);
  return reportPath;
}

async function reconcilePendingTriggerEntries({ riskManager, triggerClient, waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (typeof riskManager.getPendingEntries !== "function") {
    return { skipped: true, reason: "PENDING_ENTRY_LEDGER_UNAVAILABLE" };
  }
  const pending = await riskManager.getPendingEntries();
  if (!pending.length) return { skipped: true, reason: "NO_PENDING_ENTRIES" };

  const client = triggerClient || new JupiterTriggerReadOnlyClient();
  await client.authenticate();
  const active = await client.getAllOrderHistory({ state: "active", pageSize: 100, maxPages: 10 });
  await waitImpl(1100);
  const past = await client.getAllOrderHistory({ state: "past", pageSize: 100, maxPages: 10 });
  const history = {
    orders: [...active.orders, ...past.orders],
    complete: active.complete === true && past.complete === true
  };
  return reconcileSubmittedOtocoEntries({
    history,
    walletAddress: client.walletAddress,
    riskManager
  });
}

async function startBot({
  scanner = scanTokens,
  riskManager = new RiskManager(),
  executor = new JupiterExecutor(),
  solUsdPriceProvider = fetchSolUsdPrice,
  mintSafetyChecker = new JupiterTokenSafetyChecker(),
  candidatePreflight = runCandidatePreflight,
  triggerClient,
  triggerHistoryWaitImpl,
  reportPath = path.join(process.cwd(), "data", "latest-run-report.json")
} = {}) {
  validateConfig();
  let state = await riskManager.init();
  const triggerReconciliation = await reconcilePendingTriggerEntries({
    riskManager,
    triggerClient,
    ...(triggerHistoryWaitImpl ? { waitImpl: triggerHistoryWaitImpl } : {})
  });
  console.log("JUPITER OTOCO ENTRY RECONCILIATION:", JSON.stringify(triggerReconciliation, null, 2));
  state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
  let positionMonitoring = null;
  if (typeof riskManager.getPositions === "function") {
    const walletAddress = process.env.EXPECTED_WALLET;
    if (!walletAddress) throw new Error("EXPECTED_WALLET_REQUIRED_FOR_POSITION_MONITOR");
    const monitor = new PositionMonitor({
      riskManager,
      executor: createRateLimitedExecutor(executor),
      walletAddress,
      solUsdPriceProvider,
      stopLossPercent: CONFIG.stopLossPercent,
      takeProfitPercent: CONFIG.takeProfitPercent
    });
    positionMonitoring = await monitor.monitorAll();
    state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
    console.log("POSITION MONITOR:", JSON.stringify(positionMonitoring, null, 2));
  }

  console.log("\n================================");
  console.log("PREDATOR X INITIALIZED");
  console.log("Network: Solana");
  console.log("Bankroll reference: $" + CONFIG.bankrollUSD);
  console.log("Trade size limit: $" + CONFIG.tradeSizeUSD);
  console.log("Maximum positions: " + CONFIG.maxOpenPositions);
  console.log("Stop loss target: " + CONFIG.stopLossPercent + "%");
  console.log("Take profit target: " + CONFIG.takeProfitPercent + "%");
  console.log("Daily loss shutdown: $" + CONFIG.maxDailyLossUSD);
  console.log("Persistent open positions: " + state.openPositions);
  console.log("Mode: READ-ONLY SCAN / RISK PREFLIGHT");
  console.log("Auto buy: OFF | Auto sell: OFF | Live: OFF");
  console.log("================================\n");

  const scan = await runScanner({ scanner, riskManager });
  const preflight = await candidatePreflight({
    candidates: scan.approved,
    riskManager,
    executor,
    mintSafetyChecker,
    solUsdPriceProvider,
    walletAddress: process.env.EXPECTED_WALLET
  });
  console.log("QUOTE-ONLY CANDIDATE PREFLIGHT:", JSON.stringify(preflight, null, 2));
  const report = buildRunReport({ scan, preflight, positionMonitoring, state });
  await writeRunReport(report, reportPath);
  console.log("READ-ONLY RUN REPORT SAVED:", reportPath);
  return { ...scan, triggerReconciliation, positionMonitoring, preflight, report };
}

if (require.main === module) {
  startBot().catch(error => {
    console.error("\nPREDATOR X ERROR:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  CONFIG,
  validateConfig,
  runScanner,
  buildRunReport,
  writeRunReport,
  reconcilePendingTriggerEntries,
  startBot
};
