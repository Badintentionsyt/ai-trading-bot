"use strict";

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }

// Separate evidence-heavy qualification for young pairs. This does not override
// market-data integrity, token safety, quote, wallet, or portfolio risk gates.
function evaluateEarlyEntry(token = {}) {
  const activity = token.activity || {};
  const fiveMinutes = activity.fiveMinutes || {};
  const oneHour = activity.oneHour || {};
  const ageHours = finite(token.ageHours);
  const liquidity = finite(token.liquidity);
  const volume5m = finite(fiveMinutes.volume);
  const transactions5m = finite(fiveMinutes.transactions);
  const buyRatio5m = finite(fiveMinutes.buyRatio);
  const volume1h = finite(oneHour.volume);
  const transactions1h = finite(oneHour.transactions);
  const buyRatio1h = finite(oneHour.buyRatio);
  const buyRatio24h = finite(token.buyRatio24h);
  const m5 = finite(token.priceChanges?.fiveMinutes);
  const h1 = finite(token.priceChanges?.oneHour);
  const h6 = finite(token.priceChanges?.sixHours);
  const reasons = [];
  if (token.marketMetricsValid !== true) reasons.push("EARLY_ENTRY_MARKET_METRICS_UNVERIFIED");
  if (ageHours === null || ageHours < 0 || ageHours > 12) reasons.push("EARLY_ENTRY_PAIR_AGE_OVER_12H_OR_UNKNOWN");
  if (liquidity === null || liquidity < 75_000) reasons.push("EARLY_ENTRY_LIQUIDITY_BELOW_75000");
  if (volume5m === null || volume5m < 10_000) reasons.push("EARLY_ENTRY_5M_VOLUME_BELOW_10000");
  if (transactions5m === null || transactions5m < 25) reasons.push("EARLY_ENTRY_5M_TRANSACTIONS_BELOW_25");
  if (buyRatio5m === null || buyRatio5m < 0.58 || buyRatio5m > 0.90) reasons.push("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE");
  if (volume1h === null || volume1h < 100_000) reasons.push("EARLY_ENTRY_1H_VOLUME_BELOW_100000");
  if (transactions1h === null || transactions1h < 100) reasons.push("EARLY_ENTRY_1H_TRANSACTIONS_BELOW_100");
  if (buyRatio1h === null || buyRatio1h < 0.55 || buyRatio1h > 0.90) reasons.push("EARLY_ENTRY_1H_BUY_RATIO_OUTSIDE_RANGE");
  if (buyRatio24h === null || buyRatio24h < 0.30 || buyRatio24h > 0.90) reasons.push("EARLY_ENTRY_24H_BUY_PRESSURE_UNSAFE");
  if (m5 === null || m5 < 0 || m5 > 8) reasons.push("EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE");
  if (h1 === null || h1 < -5 || h1 > 25) reasons.push("EARLY_ENTRY_1H_PRICE_MOVE_OUTSIDE_RANGE");
  if (h6 === null || h6 > 60) reasons.push("EARLY_ENTRY_6H_PRICE_MOVE_OUTSIDE_RANGE");
  const eligible = reasons.length === 0;
  const ageScore = ageHours === null ? 0 : clamp((12 - ageHours) / 12, 0, 1) * 4;
  const fiveMinutePressureScore = buyRatio5m === null ? 0 : clamp((buyRatio5m - 0.55) / 0.25, 0, 1) * 3;
  const hourlyPressureScore = buyRatio1h === null ? 0 : clamp((buyRatio1h - 0.52) / 0.25, 0, 1) * 3;
  const activityScore = volume5m === null || transactions5m === null ? 0 :
    clamp(Math.log10(Math.max(1, volume5m) / 10_000), 0, 1) * 2 +
    clamp(transactions5m / 100, 0, 1) * 2;
  return {
    status: eligible ? "EARLY_MOMENTUM_QUALIFIED" : "NOT_EARLY_ENTRY_QUALIFIED",
    eligible,
    score: eligible ? Number((ageScore + fiveMinutePressureScore + hourlyPressureScore + activityScore).toFixed(2)) : 0,
    reasons,
    ageHours,
    evidence: {
      liquidityUsd: liquidity, volume5mUsd: volume5m, transactions5m, buyRatio5m,
      volume1hUsd: volume1h, transactions1h, buyRatio1h, buyRatio24h,
      fiveMinuteChangePercent: m5, oneHourChangePercent: h1, sixHourChangePercent: h6
    }
  };
}
module.exports = { evaluateEarlyEntry };
