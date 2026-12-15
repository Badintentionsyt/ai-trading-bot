
const CONFIG = {
  name: "Meme Hunter AI",
  network: "solana",

  bankrollUSD: 100,
  tradeSizeUSD: 20,
  maxOpenPositions: 5,

  stopLossPercent: 15,
  takeProfitPercent: 30,

  autoBuy: true,
  autoSell: true,
  reinvestProfits: true,

  maxDailyLossUSD: 20,

  // Live execution stays disabled until wallet security,
  // transaction checks, and swap execution are implemented.
  liveTradingEnabled: false,
};

function validateConfig(config) {
  if (config.bankrollUSD !== 100) {
    throw new Error("Bankroll limit must remain $100.");
  }

  if (config.tradeSizeUSD !== 20) {
    throw new Error("Trade size must remain $20.");
  }

  if (config.maxOpenPositions !== 5) {
    throw new Error("Maximum positions must remain 5.");
  }

  if (
    config.tradeSizeUSD * config.maxOpenPositions >
    config.bankrollUSD
  ) {
    throw new Error("Position limits exceed bankroll.");
  }

  if (
    config.stopLossPercent <= 0 ||
    config.takeProfitPercent <= 0
  ) {
    throw new Error("Invalid exit settings.");
  }

  return true;
}

function getAvailableCapital(openPositions) {
  const invested = openPositions.reduce(
    (total, position) => total + position.costUSD,
    0
  );

  return Math.max(0, CONFIG.bankrollUSD - invested);
}

function canOpenPosition(openPositions) {
  return (
    openPositions.length < CONFIG.maxOpenPositions &&
    getAvailableCapital(openPositions) >= CONFIG.tradeSizeUSD
  );
}

validateConfig(CONFIG);

console.log("Meme Hunter AI initialized.");
console.log("Strategy: Aggressive");
console.log("Bankroll: $100");
console.log("Trade size: $20");
console.log("Maximum positions: 5");
console.log("Live execution: Not enabled yet");
