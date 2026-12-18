"use strict";

const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
]);

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function createRealtimeMarketEngine({
  minLiquidityUsd = 15_000,
  minTradesPerMinute = 3,
  minBuyRatio = 0.60,
  minVolumeWeightedBuyRatio = 0.55,
  minAccumulationVolumeUsd = 300,
  minOneMinuteMovePercent = 0.35,
  maxOneMinuteMovePercent = 4,
  maxFiveMinuteMovePercent = 12,
  candleRetention = 60,
  maxMarkets = 2_000,
  maxSeenEvents = 20_000,
  maxEventAgeMs = 120_000,
  maxFutureSkewMs = 30_000,
  now = () => Date.now()
} = {}) {
  for (const [name, value] of Object.entries({
    minLiquidityUsd, minTradesPerMinute, minBuyRatio, minVolumeWeightedBuyRatio, minAccumulationVolumeUsd,
    minOneMinuteMovePercent, maxOneMinuteMovePercent, maxFiveMinuteMovePercent, candleRetention,
    maxMarkets, maxSeenEvents, maxEventAgeMs, maxFutureSkewMs
  })) {
    if (!Number.isFinite(value) || value < 0) throw new Error("REALTIME_ENGINE_" + name.toUpperCase() + "_INVALID");
  }
  if (minLiquidityUsd <= 0 ||
      !Number.isInteger(minTradesPerMinute) || minTradesPerMinute < 1 || minTradesPerMinute > 1_000 ||
      minBuyRatio <= 0.5 || minBuyRatio > 1 ||
      minVolumeWeightedBuyRatio <= 0.5 || minVolumeWeightedBuyRatio > 1 ||
      minAccumulationVolumeUsd <= 0 ||
      minOneMinuteMovePercent <= 0 || maxOneMinuteMovePercent <= minOneMinuteMovePercent ||
      candleRetention < 5 || candleRetention > 10_000 || !Number.isInteger(candleRetention) ||
      !Number.isInteger(maxMarkets) || maxMarkets < 1 || maxMarkets > 10_000 ||
      !Number.isInteger(maxSeenEvents) || maxSeenEvents < 1 || maxSeenEvents > 100_000 ||
      maxEventAgeMs < 1 || maxEventAgeMs > 60 * 60_000 ||
      maxFutureSkewMs < 0 || maxFutureSkewMs > 5 * 60_000 || typeof now !== "function") {
    throw new Error("REALTIME_ENGINE_SETTINGS_INVALID");
  }

  const markets = new Map();
  const seenEvents = new Set();
  const diagnostics = { accepted: 0, invalid: 0, duplicate: 0, stale: 0, outOfOrder: 0, evictedMarkets: 0 };

  function ingestTrade(event) {
    if (!event || typeof event.mint !== "string" || !event.mint.trim() || event.mint.length > 64 ||
        typeof event.signature !== "string" || !event.signature.trim() || event.signature.length > 128) {
      diagnostics.invalid += 1;
      return { accepted: false, reason: "TRADE_IDENTITY_INVALID" };
    }
    if (event.side !== "BUY" && event.side !== "SELL") {
      diagnostics.invalid += 1;
      return { accepted: false, reason: "TRADE_SIDE_UNKNOWN" };
    }
    const priceUsd = finite(event.priceUsd);
    const volumeUsd = finite(event.volumeUsd);
    const liquidityUsd = finite(event.liquidityUsd);
    const timestamp = finite(event.timestamp);
    const currentTime = now();
    if (!Number.isFinite(currentTime) || !(priceUsd > 0) || !(volumeUsd > 0) ||
        volumeUsd > Number.MAX_SAFE_INTEGER || liquidityUsd === null || liquidityUsd < 0 ||
        timestamp === null || timestamp > currentTime + maxFutureSkewMs) {
      diagnostics.invalid += 1;
      return { accepted: false, reason: "TRADE_MARKET_DATA_INVALID" };
    }
    if (currentTime - timestamp > maxEventAgeMs) {
      diagnostics.stale += 1;
      return { accepted: false, reason: "TRADE_EVENT_STALE" };
    }
    const mint = event.mint.trim();
    const signature = event.signature.trim();
    const eventKey = signature + ":" + mint;
    if (seenEvents.has(eventKey)) {
      diagnostics.duplicate += 1;
      return { accepted: false, reason: "DUPLICATE_TRADE" };
    }
    const minute = Math.floor(timestamp / 60_000) * 60_000;
    let market = markets.get(mint);
    if (market && timestamp < market.lastEventAt) {
      diagnostics.outOfOrder += 1;
      return { accepted: false, reason: "TRADE_EVENT_OUT_OF_ORDER" };
    }
    if (!market) {
      if (markets.size >= maxMarkets) {
        let oldestMint = null, oldestAt = Infinity;
        for (const [candidateMint, candidate] of markets) {
          if (candidate.lastEventAt < oldestAt) { oldestAt = candidate.lastEventAt; oldestMint = candidateMint; }
        }
        if (oldestMint !== null) { markets.delete(oldestMint); diagnostics.evictedMarkets += 1; }
      }
      market = { mint, symbol: typeof event.symbol === "string" ? event.symbol.slice(0, 32) : "UNKNOWN",
        liquidityUsd, candles: [], current: null, lastSignalMinute: null, lastEventAt: timestamp };
      markets.set(mint, market);
    }
    const existingCandle = market.current?.minute === minute ? market.current : null;
    if (existingCandle && (!Number.isFinite(existingCandle.volumeUsd + volumeUsd) ||
        existingCandle.volumeUsd + volumeUsd > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(existingCandle.trades + 1) ||
        !Number.isSafeInteger(existingCandle.buys + existingCandle.sells + 1))) {
      diagnostics.invalid += 1;
      return { accepted: false, reason: "TRADE_AGGREGATE_OVERFLOW" };
    }
    seenEvents.add(eventKey);
    if (seenEvents.size > maxSeenEvents) seenEvents.delete(seenEvents.values().next().value);
    market.lastEventAt = timestamp;
    market.liquidityUsd = liquidityUsd;
    if (event.symbol) market.symbol = String(event.symbol).slice(0, 32);
    if (!market.current || market.current.minute !== minute) {
      if (market.current) {
        market.candles.push(market.current);
        if (market.candles.length > candleRetention) market.candles.shift();
      }
      market.current = { minute, open: priceUsd, high: priceUsd, low: priceUsd,
        close: priceUsd, volumeUsd: 0, buyVolumeUsd: 0, sellVolumeUsd: 0,
        buys: 0, sells: 0, trades: 0 };
    }
    const candle = market.current;
    candle.high = Math.max(candle.high, priceUsd);
    candle.low = Math.min(candle.low, priceUsd);
    candle.close = priceUsd;
    candle.volumeUsd += volumeUsd;
    candle.trades += 1;
    if (event.side === "BUY") {
      candle.buys += 1;
      candle.buyVolumeUsd += volumeUsd;
    } else {
      candle.sells += 1;
      candle.sellVolumeUsd += volumeUsd;
    }

    diagnostics.accepted += 1;
    const signal = evaluatePreBreakoutAccumulation(market, {
      minLiquidityUsd, minTradesPerMinute, minBuyRatio, minVolumeWeightedBuyRatio, minAccumulationVolumeUsd,
      minOneMinuteMovePercent, maxOneMinuteMovePercent, maxFiveMinuteMovePercent
    });
    if (signal.eligible) {
      if (market.lastSignalMinute === minute) {
        signal.eligible = false;
        signal.status = "REALTIME_SIGNAL_ALREADY_EMITTED";
        signal.reasons.push("REALTIME_SIGNAL_ALREADY_EMITTED_THIS_MINUTE");
      } else {
        market.lastSignalMinute = minute;
      }
    }
    return { accepted: true, signal };
  }

  function snapshot(mint) {
    const market = markets.get(mint);
    if (!market) return null;
    return {
      mint: market.mint, symbol: market.symbol, liquidityUsd: market.liquidityUsd,
      lastEventAt: market.lastEventAt,
      candles: [...market.candles, ...(market.current ? [market.current] : [])].map(c => ({ ...c }))
    };
  }
  function health() {
    return Object.freeze({ marketCount: markets.size, maxMarkets, seenEventCount: seenEvents.size,
      maxSeenEvents, ...diagnostics });
  }
  return { ingestTrade, snapshot, health, markets };
}

function evaluatePreBreakoutAccumulation(market, limits = {}) {
  const current = market?.current;
  const candles = Array.isArray(market?.candles) ? market.candles : [];
  const fiveMinuteReference = candles.length >= 4 ? candles[candles.length - 4] : null;
  const liquidityUsd = finite(market?.liquidityUsd);
  const buyRatio = current && current.trades > 0 ? current.buys / current.trades : null;
  const totalDirectionalVolume = current
    ? current.buyVolumeUsd + current.sellVolumeUsd : 0;
  const volumeWeightedBuyRatio = totalDirectionalVolume > 0
    ? current.buyVolumeUsd / totalDirectionalVolume : null;
  const netFlowUsd = current ? current.buyVolumeUsd - current.sellVolumeUsd : null;
  const oneMinuteMovePercent = current && current.open > 0
    ? (current.close - current.open) / current.open * 100 : null;
  const fiveMinuteMovePercent = fiveMinuteReference && fiveMinuteReference.close > 0 && current
    ? (current.close - fiveMinuteReference.close) / fiveMinuteReference.close * 100 : null;
  const reasons = [];
  if (liquidityUsd === null || liquidityUsd < (limits.minLiquidityUsd ?? 15_000)) reasons.push("REALTIME_LIQUIDITY_BELOW_MINIMUM");
  if (!current || current.trades < (limits.minTradesPerMinute ?? 3)) reasons.push("REALTIME_ACCUMULATION_ACTIVITY_BELOW_MINIMUM");
  if (buyRatio === null || buyRatio < (limits.minBuyRatio ?? 0.60)) reasons.push("REALTIME_BUY_PRESSURE_BELOW_MINIMUM");
  if (volumeWeightedBuyRatio === null || volumeWeightedBuyRatio < (limits.minVolumeWeightedBuyRatio ?? 0.55)) reasons.push("REALTIME_DOLLAR_WEIGHTED_BUY_PRESSURE_BELOW_MINIMUM");
  if (!current || current.volumeUsd < (limits.minAccumulationVolumeUsd ?? 300)) reasons.push("REALTIME_ACCUMULATION_VOLUME_BELOW_MINIMUM");
  if (oneMinuteMovePercent === null || oneMinuteMovePercent < (limits.minOneMinuteMovePercent ?? 0.35)) reasons.push("REALTIME_PRICE_NOT_LIFTING_YET");
  if (oneMinuteMovePercent !== null && oneMinuteMovePercent > (limits.maxOneMinuteMovePercent ?? 4)) reasons.push("REALTIME_ONE_MINUTE_MOVE_ALREADY_EXTENDED");
  if (fiveMinuteMovePercent !== null && fiveMinuteMovePercent > (limits.maxFiveMinuteMovePercent ?? 12)) reasons.push("REALTIME_FIVE_MINUTE_MOVE_ALREADY_EXTENDED");
  return {
    eligible: reasons.length === 0 && Boolean(current),
    status: reasons.length === 0 ? "REALTIME_PRE_BREAKOUT_ACCUMULATION" : "REALTIME_WATCH",
    reasons,
    metrics: {
      liquidityUsd,
      buyRatio: buyRatio === null ? null : Number(buyRatio.toFixed(4)),
      volumeWeightedBuyRatio: volumeWeightedBuyRatio === null ? null : Number(volumeWeightedBuyRatio.toFixed(4)),
      netFlowUsd: netFlowUsd === null ? null : Number(netFlowUsd.toFixed(4)),
      buyVolumeUsd: current?.buyVolumeUsd ?? 0,
      sellVolumeUsd: current?.sellVolumeUsd ?? 0,
      trades: current?.trades ?? 0,
      volumeUsd: current?.volumeUsd ?? 0,
      oneMinuteMovePercent: oneMinuteMovePercent === null ? null : Number(oneMinuteMovePercent.toFixed(3)),
      fiveMinuteMovePercent: fiveMinuteMovePercent === null ? null : Number(fiveMinuteMovePercent.toFixed(3))
    }
  };
}

function evaluateMomentumRollover(candles, {
  minRedCandles = 2,
  minimumSellRatio = 0.55,
  minimumVolumeWeightedSellRatio = 0.55,
  candleDurationMs = 60_000
} = {}) {
  if (!Array.isArray(candles) || !Number.isInteger(minRedCandles) || minRedCandles < 1 ||
      !Number.isFinite(minimumSellRatio) || minimumSellRatio < 0 || minimumSellRatio > 1 ||
      !Number.isFinite(minimumVolumeWeightedSellRatio) ||
      minimumVolumeWeightedSellRatio < 0 || minimumVolumeWeightedSellRatio > 1 ||
      !Number.isSafeInteger(candleDurationMs) || candleDurationMs < 1 ||
      candles.length < minRedCandles) {
    return { triggered: false, status: "INSUFFICIENT_CANDLE_HISTORY" };
  }
  const recent = candles.slice(-minRedCandles);
  const hasAnyMinute = recent.some(candle => candle?.minute !== undefined);
  const hasCompleteMinutes = recent.every(candle => Number.isSafeInteger(candle?.minute));
  if (hasAnyMinute && !hasCompleteMinutes) {
    return { triggered: false, status: "INVALID_CANDLE_TIMESTAMPS" };
  }
  if (hasCompleteMinutes && recent.some((candle, index) =>
    candle.minute % candleDurationMs !== 0 ||
    (index > 0 && candle.minute - recent[index - 1].minute !== candleDurationMs))) {
    return { triggered: false, status: "NON_CONSECUTIVE_CANDLE_TIMESTAMPS" };
  }
  const valid = recent.every(c => finite(c.open) > 0 && finite(c.close) > 0 &&
    Number.isSafeInteger(c.buys) && Number.isSafeInteger(c.sells) &&
    c.buys >= 0 && c.sells >= 0 && c.buys + c.sells > 0 &&
    ((c.buyVolumeUsd === undefined && c.sellVolumeUsd === undefined) ||
      (finite(c.buyVolumeUsd) !== null && finite(c.sellVolumeUsd) !== null &&
       c.buyVolumeUsd >= 0 && c.sellVolumeUsd >= 0)));
  if (!valid) return { triggered: false, status: "INVALID_CANDLE_DATA" };
  const hasAnyDirectionalVolumes = recent.some(c =>
    c.buyVolumeUsd !== undefined || c.sellVolumeUsd !== undefined);
  const hasDirectionalVolumes = recent.every(c =>
    finite(c.buyVolumeUsd) !== null && finite(c.sellVolumeUsd) !== null);
  if (hasAnyDirectionalVolumes && !hasDirectionalVolumes) {
    return { triggered: false, status: "INVALID_CANDLE_DATA" };
  }
  let totalBuys = 0;
  let totalSells = 0;
  for (const candle of recent) {
    const candleTrades = candle.buys + candle.sells;
    if (!Number.isSafeInteger(candleTrades)) {
      return { triggered: false, status: "AGGREGATE_OVERFLOW" };
    }
    totalBuys += candle.buys;
    totalSells += candle.sells;
    if (!Number.isSafeInteger(totalBuys) || !Number.isSafeInteger(totalSells) ||
        !Number.isSafeInteger(totalBuys + totalSells)) {
      return { triggered: false, status: "AGGREGATE_OVERFLOW" };
    }
  }
  const totalTrades = totalBuys + totalSells;
  if (totalTrades <= 0) return { triggered: false, status: "INVALID_CANDLE_DATA" };
  const sellRatio = totalSells / totalTrades;
  let buyVolumeUsd = null;
  let sellVolumeUsd = null;
  let totalVolumeUsd = 0;
  if (hasDirectionalVolumes) {
    buyVolumeUsd = 0;
    sellVolumeUsd = 0;
    for (const candle of recent) {
      buyVolumeUsd += candle.buyVolumeUsd;
      sellVolumeUsd += candle.sellVolumeUsd;
      if (!Number.isFinite(buyVolumeUsd) || !Number.isFinite(sellVolumeUsd) ||
          !Number.isFinite(buyVolumeUsd + sellVolumeUsd)) {
        return { triggered: false, status: "AGGREGATE_OVERFLOW" };
      }
    }
    totalVolumeUsd = buyVolumeUsd + sellVolumeUsd;
  }
  const volumeWeightedSellRatio = totalVolumeUsd > 0
    ? sellVolumeUsd / totalVolumeUsd : null;
  const consecutiveRed = recent.every(c => c.close < c.open);
  const lowerCloseSequence = recent.slice(1).every((candle, index) =>
    candle.close < recent[index].close);
  const sellPressureConfirmed = hasDirectionalVolumes
    ? volumeWeightedSellRatio !== null && volumeWeightedSellRatio >= minimumVolumeWeightedSellRatio
    : sellRatio >= minimumSellRatio;
  const triggered = consecutiveRed && lowerCloseSequence &&
    sellRatio >= minimumSellRatio && sellPressureConfirmed;
  return {
    triggered,
    status: triggered ? "MOMENTUM_ROLLOVER" : "MOMENTUM_INTACT",
    timestampContinuity: hasCompleteMinutes ? "VERIFIED" : "LEGACY_UNVERIFIED",
    lowerCloseSequence,
    sellRatio: Number(sellRatio.toFixed(4)),
    volumeWeightedSellRatio: volumeWeightedSellRatio === null
      ? null : Number(volumeWeightedSellRatio.toFixed(4)),
    buyVolumeUsd,
    sellVolumeUsd,
    consecutiveRed,
    volumeWeightedValidation: hasDirectionalVolumes ? "APPLIED" : "LEGACY_COUNT_FALLBACK"
  };
}

module.exports = { createRealtimeMarketEngine, evaluatePreBreakoutAccumulation, evaluateMomentumRollover, QUOTE_MINTS };
