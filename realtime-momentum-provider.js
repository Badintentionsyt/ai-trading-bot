"use strict";

// Bridges completed one-minute candles from the realtime engine into the
// existing position monitor. Incomplete and stale candles are never used
// to trigger an automated momentum exit.
function createRealtimeMomentumProvider(engine, {
  now = () => Date.now(),
  maxAgeMs = 5 * 60_000,
  candleDurationMs = 60_000,
  requiredCandles = 2
} = {}) {
  if (!engine || typeof engine.snapshot !== "function") {
    throw new Error("REALTIME_MOMENTUM_ENGINE_REQUIRED");
  }
  if (typeof now !== "function" || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isFinite(candleDurationMs) || candleDurationMs <= 0 ||
      !Number.isInteger(requiredCandles) || requiredCandles < 2) {
    throw new Error("REALTIME_MOMENTUM_PROVIDER_CONFIG_INVALID");
  }

  return async function marketMomentumProvider(mint) {
    if (typeof mint !== "string" || !mint.trim()) return null;
    const snapshot = engine.snapshot(mint);
    if (!snapshot || !Array.isArray(snapshot.candles)) return null;
    const currentTime = now();
    if (!Number.isFinite(currentTime)) return null;
    const completed = snapshot.candles.filter(candle =>
      Number.isFinite(candle?.minute) &&
      candle.minute + candleDurationMs <= currentTime &&
      currentTime - (candle.minute + candleDurationMs) <= maxAgeMs &&
      Number.isFinite(candle.open) && candle.open > 0 &&
      Number.isFinite(candle.close) && candle.close > 0 &&
      Number.isFinite(candle.buys) && Number.isFinite(candle.sells) &&
      candle.buys >= 0 && candle.sells >= 0
    );
    if (completed.length < requiredCandles) return null;
    return completed.slice(-Math.max(requiredCandles, 5)).map(candle => ({
      minute: candle.minute,
      open: candle.open,
      close: candle.close,
      buys: candle.buys,
      sells: candle.sells,
      buyVolumeUsd: candle.buyVolumeUsd,
      sellVolumeUsd: candle.sellVolumeUsd
    }));
  };
}

module.exports = { createRealtimeMomentumProvider };
