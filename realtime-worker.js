"use strict";

const { createSolanaRealtimeFeed } = require("./solana-realtime-feed");
const { createRealtimeMarketEngine } = require("./realtime-market-engine");

function startRealtimeWorker({
  feedFactory = createSolanaRealtimeFeed,
  engine = createRealtimeMarketEngine(),
  onSignal = async signal => console.log("PREDATOR X REALTIME PAPER SIGNAL:", JSON.stringify(signal)),
  onStatus = status => console.log("PREDATOR X REALTIME FEED:", JSON.stringify(status)),
  solUsdProvider
} = {}) {
  if (!engine || typeof engine.ingestTrade !== "function" || typeof onSignal !== "function") {
    throw new Error("REALTIME_WORKER_DEPENDENCY_INVALID");
  }
  const feed = feedFactory({
    ...(solUsdProvider ? { solUsdProvider } : {}),
    onStatus,
    onTrade: async event => {
      const result = engine.ingestTrade(event);
      if (result.accepted && result.signal?.eligible) {
        await onSignal({ ...result.signal, mint: event.mint, symbol: event.symbol || "UNKNOWN",
          sourceSignature: event.signature, observedAt: event.timestamp,
          execution: "NOT_EXECUTED", mode: "PAPER_SIGNAL_ONLY",
          requiredNextSteps: ["TOKEN_SAFETY_AUDIT", "PORTFOLIO_RISK_CHECK", "JUPITER_BUY_AND_SELL_QUOTE_PREFLIGHT"] });
      }
    },
    onPoolActivity: async event => onStatus({ ...event, note: "Pool activity is a discovery hint, not proof of a tradable pool." })
  });
  return { start: () => feed.start(), stop: () => feed.stop(), status: () => feed.status(), engine };
}

if (require.main === module) {
  try {
    const worker = startRealtimeWorker();
    worker.start();
    process.on("SIGINT", () => { worker.stop(); process.exit(0); });
    process.on("SIGTERM", () => { worker.stop(); process.exit(0); });
  } catch (error) {
    console.error("PREDATOR X REALTIME WORKER ERROR:", error.message);
    process.exitCode = 1;
  }
}

module.exports = { startRealtimeWorker };
