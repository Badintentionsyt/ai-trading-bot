"use strict";

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }

// A deliberately separate early-launch lane. It broadens the age and activity
// envelope modestly, but still requires real liquidity, observed trading activity,
// token safety, quote, wallet, or portfolio-risk controls.
const EARLY_ENTRY_LIMITS = Object.freeze({
  // Target genuinely early Solana launches; pair age is a freshness bound,
  // not a substitute for current momentum and execution checks.
  maxPairAgeHours: 48,
  minLiquidityUsd: 10_000,
  minVolume5mUsd: 100,
  minTransactions5m: 2,
  minBuyRatio5m: 0.51,
  maxBuyRatio5m: 0.92,
  minVolume1hUsd: 750,
  minTransactions1h: 5,
  minBuyRatio1h: 0.51,
  maxBuyRatio1h: 0.92,
  minBuyRatio24h: 0.51,
  maxBuyRatio24h: 0.92,
  preferredMarketCapMinUsd: 45_000,
  preferredMarketCapMaxUsd: 250_000
});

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
  // A missing/invalid 24h window is normal for a fresh pair. Use it when it is
  // available, but do not make accumulated history a prerequisite for entry.
  const buyRatio24h = activity.twentyFourHours?.valid === false ? null : finite(token.buyRatio24h);
  // Compare the latest 5m turnover with the average 5m slice of the last hour.
  // A value below 1 means the current pace is below the hourly average.
  const accelerationRatio = volume5m === null || volume1h === null || volume1h <= 0
    ? null : volume5m / (volume1h / 12);
  const changes = token.priceChanges || {};
  const windows = {
    fiveMinutes: finite(changes.fiveMinutes),
    oneHour: finite(changes.oneHour),
    sixHours: finite(changes.sixHours),
    twelveHours: finite(changes.twelveHours),
    twentyFourHours: finite(changes.twentyFourHours)
  };
  const reasons = [];
  const unknownWindows = Object.entries(windows)
    .filter(([, value]) => value === null)
    .map(([name]) => name);

  // Fresh launches must have verified short-window activity and liquidity.
  // Missing historical activity buckets are unknown, not automatic failures.
  if (token.marketMetricsValid === false || fiveMinutes.valid === false ||
      oneHour.valid === false || token.liquidityMetricsValid === false) {
    reasons.push("EARLY_ENTRY_SHORT_WINDOW_METRICS_UNVERIFIED");
  }
  if (ageHours === null || ageHours < 0 || ageHours > EARLY_ENTRY_LIMITS.maxPairAgeHours) {
    reasons.push("EARLY_ENTRY_PAIR_AGE_OVER_48H_OR_UNKNOWN");
  }
  if (liquidity === null || liquidity < EARLY_ENTRY_LIMITS.minLiquidityUsd) {
    reasons.push("EARLY_ENTRY_LIQUIDITY_BELOW_10000");
  }
  if (volume5m === null || volume5m < EARLY_ENTRY_LIMITS.minVolume5mUsd) {
    reasons.push("EARLY_ENTRY_5M_VOLUME_BELOW_100");
  }
  if (transactions5m === null || transactions5m < EARLY_ENTRY_LIMITS.minTransactions5m) {
    reasons.push("EARLY_ENTRY_5M_TRANSACTIONS_BELOW_2");
  }
  if (buyRatio5m === null || buyRatio5m < EARLY_ENTRY_LIMITS.minBuyRatio5m ||
      buyRatio5m > EARLY_ENTRY_LIMITS.maxBuyRatio5m) {
    reasons.push("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE");
  }
  if (volume1h === null || volume1h < EARLY_ENTRY_LIMITS.minVolume1hUsd) {
    reasons.push("EARLY_ENTRY_1H_VOLUME_BELOW_750");
  }
  if (accelerationRatio !== null && accelerationRatio < 0.15) {
    reasons.push("EARLY_ENTRY_ACTIVITY_ACCELERATION_TOO_WEAK");
  }
  if (transactions1h === null || transactions1h < EARLY_ENTRY_LIMITS.minTransactions1h) {
    reasons.push("EARLY_ENTRY_1H_TRANSACTIONS_BELOW_5");
  }
  if (buyRatio1h === null || buyRatio1h < EARLY_ENTRY_LIMITS.minBuyRatio1h ||
      buyRatio1h > EARLY_ENTRY_LIMITS.maxBuyRatio1h) {
    reasons.push("EARLY_ENTRY_1H_BUY_RATIO_OUTSIDE_RANGE");
  }
  if (buyRatio24h !== null && (buyRatio24h < EARLY_ENTRY_LIMITS.minBuyRatio24h ||
      buyRatio24h > EARLY_ENTRY_LIMITS.maxBuyRatio24h)) {
    reasons.push("EARLY_ENTRY_24H_BUY_PRESSURE_UNSAFE");
  }
  // 5m/1h momentum is required. A pair younger than six hours cannot have a
  // complete 6h price-change window, so that window remains unknown until it
  // matures. Older pairs must provide it; 12h/24h remain optional.
  if (windows.fiveMinutes === null) reasons.push("EARLY_ENTRY_MISSING_5M_MOMENTUM_DATA");
  else if (windows.fiveMinutes < -3 || windows.fiveMinutes > 8) {
    reasons.push("EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE");
  }
  if (windows.oneHour === null) reasons.push("EARLY_ENTRY_MISSING_1H_MOMENTUM_DATA");
  else if (windows.oneHour < -10 || windows.oneHour > 25) {
    reasons.push("EARLY_ENTRY_1H_PRICE_MOVE_OUTSIDE_RANGE");
  }
  if (windows.sixHours === null && (ageHours === null || ageHours >= 6)) {
    reasons.push("EARLY_ENTRY_MISSING_6H_MOMENTUM_DATA");
  }
  else if (windows.sixHours < -25 || windows.sixHours > 50) {
    reasons.push("EARLY_ENTRY_6H_PRICE_MOVE_OUTSIDE_RANGE");
  }
  if (windows.twelveHours !== null &&
      (windows.twelveHours < -30 || windows.twelveHours > 80)) {
    reasons.push("EARLY_ENTRY_12H_PRICE_MOVE_OUTSIDE_RANGE");
  }
  if (windows.twentyFourHours !== null &&
      (windows.twentyFourHours < -40 || windows.twentyFourHours > 120)) {
    reasons.push("EARLY_ENTRY_24H_PRICE_MOVE_OUTSIDE_RANGE");
  }

  const eligible = reasons.length === 0;
  const ageScore = ageHours === null ? 0 : clamp((EARLY_ENTRY_LIMITS.maxPairAgeHours - ageHours) / EARLY_ENTRY_LIMITS.maxPairAgeHours, 0, 1) * 3;
  const fiveMinutePressureScore = buyRatio5m === null ? 0 :
    clamp((buyRatio5m - 0.50) / 0.30, 0, 1) * 2;
  const hourlyPressureScore = buyRatio1h === null ? 0 :
    clamp((buyRatio1h - 0.48) / 0.30, 0, 1) * 2;
  const activityScore = volume5m === null || transactions5m === null ? 0 :
    clamp(Math.log10(Math.max(1, volume5m) / EARLY_ENTRY_LIMITS.minVolume5mUsd), 0, 1) +
    clamp(transactions5m / 50, 0, 1);
  const accelerationScore = accelerationRatio === null ? 0 :
    clamp((accelerationRatio - 0.40) / 1.60, 0, 1) * 2;
  const trendScore = (windows.fiveMinutes !== null && windows.fiveMinutes >= 0 ? 1 : 0) +
    (windows.oneHour !== null && windows.oneHour >= 0 ? 1 : 0) +
    (windows.sixHours !== null && windows.sixHours >= -5 ? 1 : 0) +
    (windows.twelveHours !== null && windows.twelveHours >= -10 ? 0.5 : 0) +
    (windows.twentyFourHours !== null && windows.twentyFourHours >= -15 ? 0.5 : 0);
  const marketCap = finite(token.marketCap) ?? finite(token.fdv);
  const marketCapInPreferredRange = marketCap !== null &&
    marketCap >= EARLY_ENTRY_LIMITS.preferredMarketCapMinUsd &&
    marketCap <= EARLY_ENTRY_LIMITS.preferredMarketCapMaxUsd;
  // Market cap is a soft ranking signal only. Missing/large/small caps never
  // reject a token; the range merely nudges early micro-cap launches upward.
  const marketCapPreferenceScore = marketCapInPreferredRange ? 3 : 0;
  const score = ageScore + fiveMinutePressureScore + hourlyPressureScore +
    activityScore + accelerationScore + trendScore + marketCapPreferenceScore;

  return {
    status: eligible ? "EARLY_MOMENTUM_QUALIFIED" : "NOT_EARLY_ENTRY_QUALIFIED",
    eligible,
    score: eligible ? Number(score.toFixed(2)) : 0,
    reasons,
    ageHours,
    dataQuality: {
      status: unknownWindows.length ? "PARTIAL_MOMENTUM_DATA" : "COMPLETE_MOMENTUM_DATA",
      unknownWindows
    },
    evidence: {
      liquidityUsd: liquidity, volume5mUsd: volume5m, transactions5m, buyRatio5m,
      volume1hUsd: volume1h, transactions1h, buyRatio1h, buyRatio24h,
      fiveMinuteChangePercent: windows.fiveMinutes,
      oneHourChangePercent: windows.oneHour,
      sixHourChangePercent: windows.sixHours,
      twelveHourChangePercent: windows.twelveHours,
      twentyFourHourChangePercent: windows.twentyFourHours,
      momentumTrendScore: Number(trendScore.toFixed(2)),
      accelerationRatio: accelerationRatio === null ? null : Number(accelerationRatio.toFixed(3)),
      accelerationScore: Number(accelerationScore.toFixed(2)),
      marketCapUsd: marketCap,
      marketCapPreference: marketCapInPreferredRange ? "PREFERRED_45K_250K" : "NO_PREFERENCE",
      marketCapPreferenceScore
    }
  };
}
module.exports = { evaluateEarlyEntry, EARLY_ENTRY_LIMITS };
