"use strict";

const { createSolanaRealtimeFeed } = require("./solana-realtime-feed");
const { createRealtimeMarketEngine } = require("./realtime-market-engine");
const { createDexScreenerMarketDataProvider } = require("./realtime-market-data");
const { fetchSolUsdPrice } = require("./position-monitor");
const { createRealtimeMomentumProvider } = require("./realtime-momentum-provider");
const { createRollingMetrics, safeErrorCode } = require("./runtime-hardening");

function startRealtimeWorker({
  feedFactory = createSolanaRealtimeFeed,
  engine = createRealtimeMarketEngine(),
  onSignal = async signal => console.log("PREDATOR X REALTIME PAPER SIGNAL:", JSON.stringify(signal)),
  onStatus = status => console.log("PREDATOR X REALTIME FEED:", JSON.stringify(status)),
  marketDataProvider = createDexScreenerMarketDataProvider(),
  solUsdProvider = () => fetchSolUsdPrice(),
  now = () => Date.now()
} = {}) {
  if (!engine || typeof engine.ingestTrade !== "function" ||
      typeof onSignal !== "function" || typeof onStatus !== "function" ||
      typeof feedFactory !== "function" || typeof marketDataProvider !== "function" ||
      typeof now !== "function") {
    throw new Error("REALTIME_WORKER_DEPENDENCY_INVALID");
  }
  const metrics = createRollingMetrics({ now });
  let started = false;
  let stopped = false;
  let stopPromise = null;
  let feed = null;
  const activeTradeTasks = new Set();

  async function notifyStatus(status) {
    try { await onStatus(status); }
    catch { metrics.increment("status_callback_failures"); }
  }

  async function handleTrade(event) {
    if (stopped) { metrics.increment("events_after_stop"); return; }
    if (!event || typeof event.mint !== "string" || !event.mint.trim() ||
        typeof event.signature !== "string" || !event.signature.trim() ||
        !["BUY", "SELL"].includes(event.side) ||
        !Number.isFinite(event.timestamp) || event.timestamp <= 0 ||
        !Number.isFinite(event.priceUsd) || event.priceUsd <= 0 ||
        !Number.isFinite(event.volumeUsd) || event.volumeUsd <= 0) {
      metrics.increment("invalid_trade_events");
      await notifyStatus({ status: "TRADE_SKIPPED_INVALID_EVENT", reason: "TRADE_MARKET_FIELDS_INVALID" });
      return;
    }
    let market;
    try {
      market = await marketDataProvider(event.mint);
      if (!market || (market.mint !== undefined && market.mint !== event.mint) ||
          !Number.isFinite(market.liquidityUsd) || market.liquidityUsd <= 0) {
        throw new Error("REALTIME_MARKET_ENRICHMENT_INVALID");
      }
      if (market.observedAt !== undefined) {
        const observedNow = now();
        if (!Number.isFinite(observedNow) || !Number.isFinite(market.observedAt) ||
            observedNow - market.observedAt > 60_000 ||
            market.observedAt - observedNow > 10_000) {
          throw new Error("REALTIME_MARKET_ENRICHMENT_STALE");
        }
      }
    } catch (error) {
      metrics.increment("market_enrichment_failures");
      await notifyStatus({ status: "TRADE_SKIPPED_MARKET_ENRICHMENT_FAILED",
        mint: event.mint, reason: safeErrorCode(error, "MARKET_ENRICHMENT_FAILED") });
      return;
    }
    if (stopped) { metrics.increment("events_after_stop"); return; }
    const result = engine.ingestTrade({ ...event, ...market });
    if (!result?.accepted) {
      metrics.increment("trades_rejected");
      await notifyStatus({ status: "REALTIME_TRADE_REJECTED", mint: event.mint,
        reason: result?.reason || "REALTIME_ENGINE_REJECTED" });
      return;
    }
    metrics.increment("trades_accepted");
    if (result.signal?.eligible) {
      try {
        await onSignal({ ...result.signal, mint: event.mint, symbol: event.symbol || "UNKNOWN",
          sourceSignature: event.signature, observedAt: event.timestamp,
          execution: "NOT_EXECUTED", mode: "PAPER_SIGNAL_ONLY",
          requiredNextSteps: ["TOKEN_SAFETY_AUDIT", "PORTFOLIO_RISK_CHECK", "JUPITER_BUY_AND_SELL_QUOTE_PREFLIGHT"] });
        metrics.increment("paper_signals_emitted");
      } catch (error) {
        metrics.increment("signal_callback_failures");
        await notifyStatus({ status: "REALTIME_SIGNAL_CALLBACK_FAILED", mint: event.mint,
          reason: safeErrorCode(error, "SIGNAL_CALLBACK_FAILED") });
      }
    }
  }

  feed = feedFactory({
    ...(solUsdProvider ? { solUsdProvider } : {}),
    onStatus: status => notifyStatus(status),
    onTrade: event => {
      const task = handleTrade(event);
      activeTradeTasks.add(task);
      return task.finally(() => activeTradeTasks.delete(task));
    },
    onPoolActivity: async event => {
      metrics.increment("pool_activity_hints");
      await notifyStatus({ ...event, note: "Pool activity is a discovery hint, not proof of a tradable pool." });
    }
  });
  if (!feed || typeof feed.start !== "function" || typeof feed.stop !== "function" ||
      typeof feed.status !== "function") {
    throw new Error("REALTIME_WORKER_FEED_INVALID");
  }

  return {
    async start() {
      if (stopped) throw new Error("REALTIME_WORKER_ALREADY_STOPPED");
      if (started) return this.status();
      await feed.start();
      started = true;
      return this.status();
    },
    async stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = (async () => {
        await Promise.resolve(feed.stop());
        await Promise.allSettled([...activeTradeTasks]);
      })();
      return stopPromise;
    },
    status() {
      const feedStatus = feed.status();
      return Object.freeze({ started, stopped, connected: feedStatus?.connected === true,
        feed: feedStatus,
        engine: typeof engine.health === "function" ? engine.health() : null,
        activeTradeCallbacks: activeTradeTasks.size,
        metrics: metrics.snapshot(),
        provider: typeof marketDataProvider.status === "function" ? marketDataProvider.status() : null });
    },
    engine,
    marketMomentumProvider: typeof engine.snapshot === "function"
      ? createRealtimeMomentumProvider(engine) : null
  };
}

if (require.main === module) {
  try {
    const worker = startRealtimeWorker();
    worker.start().then(() => {
      let shuttingDown = false;
      const shutdown = async signal => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log("PREDATOR X REALTIME WORKER SHUTDOWN:", signal);
        await worker.stop();
      };
      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
    }).catch(error => {
      console.error("PREDATOR X REALTIME WORKER ERROR:", safeErrorCode(error));
      process.exitCode = 1;
    });
  } catch (error) {
    console.error("PREDATOR X REALTIME WORKER ERROR:", safeErrorCode(error));
    process.exitCode = 1;
  }
}

module.exports = { startRealtimeWorker };
