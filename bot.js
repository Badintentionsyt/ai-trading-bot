
const { scanTokens } = require("./scanner");
const {
  CONFIG: RISK_CONFIG,
  checkTokenRisk,
  calculatePositionSize
} = require("./risk");

const CONFIG = {
  name: "Meme Hunter AI",
  network: "solana",
  bankrollUSD: 100,
  tradeSizeUSD: 20,
  maxOpenPositions: 5,
  stopLossPercent: 15,
  takeProfitPercent: 30,
  maxDailyLossUSD: 20,
  autoBuy: true,
  autoSell: true,
  reinvestProfits: true,
  liveTradingEnabled: false
};

const openPositions = [];

function validateConfig() {
  if (
    CONFIG.bankrollUSD !== RISK_CONFIG.bankroll ||
    CONFIG.tradeSizeUSD !== RISK_CONFIG.tradeAmount ||
    CONFIG.maxOpenPositions !== RISK_CONFIG.maxPositions
  ) {
    throw new Error("Bot and risk settings do not match.");
  }

  return true;
}

function getAvailableCapital() {
  const invested = openPositions.reduce(
    (total, position) => total + position.costUSD,
    0
  );

  return Math.max(0, CONFIG.bankrollUSD - invested);
}

async function runScanner() {
  console.log("Starting Meme Hunter AI scanner...");

  const tokens = await scanTokens();
  const approved = [];
  const rejected = [];

  for (const token of tokens) {
    const result = checkTokenRisk(token);

    if (result.approved) {
      approved.push({
        ...token,
        suggestedPositionSize: calculatePositionSize(
          openPositions.length
        )
      });
    } else {
      rejected.push({
        symbol: token.symbol,
        reason: result.reason
      });
    }
  }

  console.log("Approved opportunities:", approved);
  console.log("Rejected tokens:", rejected);
  console.log("Available capital:", getAvailableCapital());

  return { approved, rejected };
}

async function startBot() {
  validateConfig();

  console.log("Meme Hunter AI initialized.");
  console.log("Network: Solana");
  console.log("Bankroll: $100");
  console.log("Trade size: $20");
  console.log("Live trading: DISABLED");

  return runScanner();
}

if (require.main === module) {
  startBot().catch(error => {
    console.error("Bot startup failed:", error);
    process.exitCode = 1;
  });
}

module.exports = {
  CONFIG,
  validateConfig,
  getAvailableCapital,
  runScanner,
  startBot
};
