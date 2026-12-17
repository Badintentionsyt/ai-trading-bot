"use strict";

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }

/**
 * Snapshot-based alternate entry permission. A signal may enter the existing
 * buy pipeline, but it never bypasses downstream security, quote, slippage,
 * portfolio, or execution checks. A snapshot cannot predict 50x/100x returns.
 */
function evaluateDipRunnerIntelligence(token = {}) {
  const changes = token.priceChanges || {};
  const five = token.activity?.fiveMinutes || {};
  const hour = token.activity?.oneHour || {};
  const m5 = finite(changes.fiveMinutes), h1 = finite(changes.oneHour);
  const h6 = finite(changes.sixHours), liquidity = finite(token.liquidity);
  const v5 = finite(five.volume), v1 = finite(hour.volume);
  const tx5 = finite(five.transactions), tx1 = finite(hour.transactions);
  const buy5 = finite(five.buyRatio), buy1 = finite(hour.buyRatio), buy24 = finite(token.buyRatio24h);
  const acceleration = v5 !== null && v1 !== null && v1 > 0 ? v5 / (v1 / 12) : null;
  const valid = token.liquidityMetricsValid === true && five.valid === true && hour.valid === true &&
    token.activity?.sixHours?.valid === true && liquidity !== null &&
    v5 !== null && v1 !== null && tx5 !== null && tx1 !== null &&
    buy5 !== null && buy1 !== null && buy24 !== null && m5 !== null && h1 !== null && h6 !== null;
  const reasons = [];
  if (!valid) reasons.push("DIP_RUNNER_MARKET_DATA_INCOMPLETE");
  if (liquidity === null || liquidity < 50_000) reasons.push("DIP_RUNNER_LIQUIDITY_BELOW_50000");
  if (buy5 !== null && (buy5 < 0.60 || buy5 > 0.90)) reasons.push("DIP_RUNNER_5M_BUY_PRESSURE_UNCONFIRMED");
  if (buy1 !== null && (buy1 < 0.60 || buy1 > 0.90)) reasons.push("DIP_RUNNER_1H_BUY_PRESSURE_UNCONFIRMED");
  if (buy24 !== null && (buy24 < 0.60 || buy24 > 0.90)) reasons.push("DIP_RUNNER_24H_BUY_PRESSURE_UNCONFIRMED");
  if (tx5 !== null && tx5 < 10) reasons.push("DIP_RUNNER_5M_ACTIVITY_TOO_LOW");
  if (tx1 !== null && tx1 < 30) reasons.push("DIP_RUNNER_1H_ACTIVITY_TOO_LOW");
  if (acceleration !== null && acceleration < 0.8) reasons.push("DIP_RUNNER_ACTIVITY_NOT_RECOVERING");

  // A 5%-35% hourly pullback can qualify when the latest 5m window has
  // stabilized and buyers/activity are returning. This is a signal only;
  // downstream security, quote, slippage, wallet and portfolio gates remain mandatory.
  const dipShape = valid && h1 <= -5 && h1 >= -35 && h6 >= -60 &&
    m5 >= -1 && m5 <= 5 && buy5 >= 0.60 && buy1 >= 0.60 && buy24 >= 0.60 &&
    tx5 >= 10 && tx1 >= 30 && acceleration >= 0.8 &&
    liquidity >= 50_000;
  const runnerShape = valid && m5 >= 1 && m5 <= 8 && h1 >= 3 && h1 <= 25 &&
    h6 >= -10 && h6 <= 80 && buy5 >= 0.60 && buy1 >= 0.60 && buy24 >= 0.60 &&
    tx5 >= 15 && tx1 >= 40 && acceleration >= 1.0 &&
    liquidity >= 50_000;
  const hardDataOrLiquidityFailure = !valid || liquidity === null || liquidity < 50_000;
  const signal = hardDataOrLiquidityFailure ? "NO_SIGNAL" :
    dipShape && runnerShape ? "DIP_RECOVERY_AND_EARLY_RUNNER" :
    dipShape ? "DIP_RECOVERY_WATCH" :
    runnerShape ? "EARLY_RUNNER_WATCH" : "NO_SIGNAL";
  const score = signal === "NO_SIGNAL" ? 0 : Number((
    clamp((buy5 - 0.5) / 0.3, 0, 1) * 25 +
    clamp((buy1 - 0.5) / 0.3, 0, 1) * 20 +
    clamp(acceleration / 2, 0, 1) * 25 +
    clamp(tx5 / 40, 0, 1) * 15 +
    clamp(tx1 / 100, 0, 1) * 15
  ).toFixed(2));
  return {
    signal, score, advisoryOnly: true,
    buyPermission: signal !== "NO_SIGNAL",
    eligibleForExecution: signal !== "NO_SIGNAL",
    reasons,
    evidence: {
      fiveMinuteChangePercent: m5, oneHourChangePercent: h1,
      sixHourChangePercent: h6, liquidityUsd: liquidity,
      volume5mUsd: v5, volume1hUsd: v1, transactions5m: tx5,
      transactions1h: tx1, buyRatio5m: buy5, buyRatio1h: buy1, buyRatio24h: buy24,
      activityAccelerationRatio: acceleration === null ? null : Number(acceleration.toFixed(3))
    }
  };
}

module.exports = { evaluateDipRunnerIntelligence };
