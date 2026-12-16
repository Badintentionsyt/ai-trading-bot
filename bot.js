
const { scanTokens } = require("./scanner");

// ==========================================
// MEME HUNTER AI - MAIN CONFIGURATION
// ==========================================

const CONFIG = {
  name: "Meme Hunter AI",
  network: "solana",

  bankrollUSD: 100,
  tradeSizeUSD: 20,
  maxOpenPositions: 5,

  stopLossPercent: 15,
  takeProfitPercent: 30,

  maxDailyLossUSD: 50,

  autoBuy: false,
  autoSell: false,
  reinvestProfits: false,

  liveTradingEnabled: false,

  minLiquidity: 10000,
  minVolume24h: 25000,
  minTransactions24h: 50
};

// ==========================================
// POSITION TRACKING
// ==========================================

const openPositions = [];

let dailyLossUSD = 0;

// ==========================================
// CONFIGURATION VALIDATION
// ==========================================

function validateConfig() {
  if (
    CONFIG.bankrollUSD <= 0 ||
    CONFIG.tradeSizeUSD <= 0 ||
    CONFIG.maxOpenPositions <= 0
  ) {
    throw new Error("Invalid bankroll or position settings.");
  }

  if (CONFIG.tradeSizeUSD > CONFIG.bankrollUSD) {
    throw new Error("Trade size exceeds bankroll.");
  }

  if (
    CONFIG.stopLossPercent <= 0 ||
    CONFIG.takeProfitPercent <= 0
  ) {
    throw new Error("Invalid stop-loss or take-profit settings.");
  }

  if (CONFIG.liveTradingEnabled) {
    throw new Error(
      "Live trading is not implemented in this version."
    );
  }

  return true;
}

// ==========================================
// CAPITAL MANAGEMENT
// ==========================================

function getInvestedCapital() {
  return openPositions.reduce(
    (total, position) => total + position.costUSD,
    0
  );
}

function getAvailableCapital() {
  return Math.max(
    0,
    CONFIG.bankrollUSD - getInvestedCapital()
  );
}

// ==========================================
// RISK MANAGEMENT
// ==========================================

function checkTokenRisk(token) {
  if (!token || typeof token !== "object") {
    return {
      approved: false,
      reason: "Invalid token data"
    };
  }

  if (!token.address) {
    return {
      approved: false,
      reason: "Missing token address"
    };
  }

  if (!Number.isFinite(token.price) || token.price <= 0) {
    return {
      approved: false,
      reason: "Invalid token price"
    };
  }

  if (token.liquidity < CONFIG.minLiquidity) {
    return {
      approved: false,
      reason: "Insufficient liquidity"
    };
  }

  if (token.volume24h < CONFIG.minVolume24h) {
    return {
      approved: false,
      reason: "Insufficient 24h volume"
    };
  }

  if (
    token.transactions24h <
    CONFIG.minTransactions24h
  ) {
    return {
      approved: false,
      reason: "Insufficient transactions"
    };
  }

  if (dailyLossUSD >= CONFIG.maxDailyLossUSD) {
    return {
      approved: false,
      reason: "Daily loss limit reached"
    };
  }

  const alreadyOpen = openPositions.some(
    position => position.address === token.address
  );

  if (alreadyOpen) {
    return {
      approved: false,
      reason: "Position already open"
    };
  }

  return {
    approved: true,
    reason: "Passed initial risk checks"
  };
}

// ==========================================
// POSITION SIZING
// ==========================================

function calculatePositionSize(currentPositions) {
  if (currentPositions >= CONFIG.maxOpenPositions) {
    return 0;
  }

  if (dailyLossUSD >= CONFIG.maxDailyLossUSD) {
    return 0;
  }

  return Math.min(
    CONFIG.tradeSizeUSD,
    getAvailableCapital()
  );
}

// ==========================================
// TOKEN SCANNER
// ==========================================

async function runScanner() {
  console.log("\n================================");
  console.log("MEME HUNTER AI: SCANNING");
  console.log("================================\n");

  const tokens = await scanTokens();

  const approved = [];
  const rejected = [];

  for (const token of tokens) {
    const risk = checkTokenRisk(token);

    if (risk.approved) {
      const positionSize = calculatePositionSize(
        openPositions.length
      );

      if (positionSize <= 0) {
        rejected.push({
          symbol: token.symbol,
          reason: "Insufficient available capital or position limit"
        });

        continue;
      }

      approved.push({
        ...token,
        suggestedPositionSize: positionSize
      });

    } else {
      rejected.push({
        symbol: token.symbol || "Unknown",
        reason: risk.reason
      });
    }
  }

  // ========================================
  // SCANNER RESULTS
  // ========================================

  console.log("\n========== RESULTS ==========");

  console.log(
    `Tokens scanned: ${tokens.length}`
  );

  console.log(
    `Approved: ${approved.length}`
  );

  console.log(
    `Rejected: ${rejected.length}`
  );

  console.log(
    `Available capital: $${getAvailableCapital().toFixed(2)}`
  );

  console.log(
    `Daily loss: $${dailyLossUSD.toFixed(2)}`
  );

  console.log("\nAPPROVED OPPORTUNITIES:");

  console.log(
    JSON.stringify(approved, null, 2)
  );

  console.log("\nREJECTED TOKENS:");

  console.log(
    JSON.stringify(rejected, null, 2)
  );

  console.log("\n=============================\n");

  return {
    approved,
    rejected
  };
}

// ==========================================
// BOT STARTUP
// ==========================================

async function startBot() {
  validateConfig();

  console.log("\n================================");
  console.log("MEME HUNTER AI INITIALIZED");
  console.log("================================");

  console.log("Network: Solana");
  console.log(`Bankroll: $${CONFIG.bankrollUSD}`);
  console.log(`Trade size: $${CONFIG.tradeSizeUSD}`);
  console.log(`Maximum positions: ${CONFIG.maxOpenPositions}`);
  console.log(`Stop loss: ${CONFIG.stopLossPercent}%`);
  console.log(`Take profit: ${CONFIG.takeProfitPercent}%`);

  console.log("Trading mode: PAPER / SCANNER ONLY");
  console.log("Live trading: DISABLED");

  console.log("================================\n");

  return await runScanner();
}

// ==========================================
// ERROR HANDLING
// ==========================================

if (require.main === module) {
  startBot().catch(error => {
    console.error("\nBOT ERROR:", error.message);
    process.exitCode = 1;
  });
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  CONFIG,
  openPositions,
  validateConfig,
  getAvailableCapital,
  checkTokenRisk,
  calculatePositionSize,
  runScanner,
  startBot
};
