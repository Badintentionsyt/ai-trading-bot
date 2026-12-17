"use strict";

const MAX_TOP_HOLDERS_PERCENT = 70;
const MAX_ENTRY_5M_CHANGE_PERCENT = 8;
const MAX_ENTRY_1H_CHANGE_PERCENT = 25;
const MAX_ENTRY_6H_CHANGE_PERCENT = 120;
const MAX_ENTRY_5M_DRAWDOWN_PERCENT = -8;
const MAX_ENTRY_1H_DRAWDOWN_PERCENT = -20;
const MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT = 2;
const MAX_EXECUTION_PRICE_IMPACT_PERCENT = 1.5;
const { evaluateWalletIntelligence } = require("./predator-gadgets");

function finite(value) {
  if (value === null || value === undefined ||
      (typeof value === "string" && value.trim() === "")) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function evaluateEntryTiming(token) {
  const changes = token?.priceChanges || {};
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const h6 = finite(changes.sixHours);
  const oneHour = token?.activity?.oneHour || {};
  const oneHourBuyRatio = finite(oneHour.buyRatio);
  const oneHourTransactions = finite(oneHour.transactions);
  const reasons = [];

  if (m5 !== null && m5 > MAX_ENTRY_5M_CHANGE_PERCENT) reasons.push("ENTRY_SPIKE_5M");
  if (h1 !== null && h1 > MAX_ENTRY_1H_CHANGE_PERCENT) reasons.push("ENTRY_SPIKE_1H");
  // Six-hour appreciation is context, not an automatic rejection: a token can
  // trend strongly over six hours while offering a controlled five-minute and
  // one-hour entry. Keep a hard ceiling for genuinely parabolic moves.
  if (h6 !== null && h6 > MAX_ENTRY_6H_CHANGE_PERCENT) reasons.push("ENTRY_SPIKE_6H");
  if (m5 !== null && m5 < MAX_ENTRY_5M_DRAWDOWN_PERCENT) reasons.push("ENTRY_DRAWDOWN_5M");
  if (h1 !== null && h1 < MAX_ENTRY_1H_DRAWDOWN_PERCENT) reasons.push("ENTRY_DRAWDOWN_1H");
  if (m5 !== null && h1 !== null && m5 > 5 && h1 < -5) {
    reasons.push("SHORT_TERM_REVERSAL_AGAINST_HOURLY_TREND");
  }
  if (oneHourBuyRatio !== null && oneHourTransactions !== null &&
      oneHourTransactions >= 20 && oneHourBuyRatio < 0.38) {
    reasons.push("WEAK_ONE_HOUR_BUY_PRESSURE");
  }

  return {
    safe: reasons.length === 0,
    reasons,
    metrics: { fiveMinuteChangePercent: m5, oneHourChangePercent: h1, sixHourChangePercent: h6,
      oneHourBuyRatio, oneHourTransactions }
  };
}

function evaluateRugRisk(safety) {
  if (!safety || safety.safeForPreflight !== true) {
    return { safe: false, reason: safety?.rejectionReason || "TOKEN_SAFETY_NOT_CONFIRMED" };
  }
  const walletIntelligence = evaluateWalletIntelligence(safety);
  const lpLockedPct = finite(safety.lpLockedPct);
  if (lpLockedPct === null || lpLockedPct < 80 || lpLockedPct > 100) {
    return { safe: false, reason: "LP_LOCK_NOT_CONFIRMED_AT_OR_ABOVE_80_PERCENT" };
  }
  const concentrations = [
    finite(safety.topHoldersPercentage),
    finite(safety.rugCheckTopTenPercentage),
    finite(safety.largestOwnerPercentage),
    finite(safety.creatorPercentage),
    finite(safety.insiderPercentage)
  ].filter(value => value !== null);
  const highest = concentrations.length ? Math.max(...concentrations) : null;
  if (highest !== null && highest >= MAX_TOP_HOLDERS_PERCENT) {
    return { safe: false, reason: "TOP_HOLDER_CONCENTRATION_AT_OR_ABOVE_70_PERCENT", topHoldersPercentage: highest, walletIntelligence };
  }
  return {
    safe: true,
    walletIntelligence,
    topHoldersPercentage: highest,
    largestOwnerPercentage: finite(safety.largestOwnerPercentage),
    creatorPercentage: finite(safety.creatorPercentage),
    insiderPercentage: finite(safety.insiderPercentage),
    lpLockedPct,
    warning: safety.concentrationWarning ||
      (highest !== null && highest >= 40 ? "HIGH_HOLDER_CONCENTRATION_WARNING" : null)
  };
}

function evaluateExecutionQuote({ preflight, order }) {
  const baselineOut = String(preflight?.estimatedTokenOut || "");
  const actualOut = String(order?.response?.outAmount || "");
  const actualIn = String(order?.request?.amount || "");
  const baselineUsd = Number(preflight?.tradeSizeUsd);
  const rawPriceImpact = order?.response?.priceImpactPct;
  const hasPriceImpact = rawPriceImpact !== undefined && rawPriceImpact !== null;
  const validPriceImpactType = typeof rawPriceImpact === "number" ||
    (typeof rawPriceImpact === "string" && rawPriceImpact.trim() !== "");
  const priceImpactDecimal = hasPriceImpact && validPriceImpactType
    ? finite(rawPriceImpact) : null;
  if ((hasPriceImpact && (!validPriceImpactType || priceImpactDecimal === null)) ||
      (priceImpactDecimal !== null && (priceImpactDecimal < -1 || priceImpactDecimal > 1))) {
    return {
      safe: false,
      reason: "EXECUTION_PRICE_IMPACT_INVALID",
      rawPriceImpact: typeof rawPriceImpact === "string" || typeof rawPriceImpact === "number"
        ? String(rawPriceImpact).slice(0, 80) : typeof rawPriceImpact
    };
  }
  const priceImpactPercent = priceImpactDecimal === null ? null : priceImpactDecimal * 100;
  if (priceImpactPercent !== null && priceImpactPercent > MAX_EXECUTION_PRICE_IMPACT_PERCENT) {
    return {
      safe: false,
      reason: "EXECUTION_PRICE_IMPACT_TOO_HIGH",
      priceImpactPercent: Number(priceImpactPercent.toFixed(3)),
      maxPriceImpactPercent: MAX_EXECUTION_PRICE_IMPACT_PERCENT
    };
  }
  if (!/^\d+$/.test(baselineOut) || !/^\d+$/.test(actualOut) ||
      !/^\d+$/.test(actualIn) || !(baselineUsd > 0)) {
    return { safe: false, reason: "EXECUTION_QUOTE_COMPARISON_DATA_MISSING" };
  }
  const baselineIn = BigInt(Math.round(baselineUsd * 1_000_000));
  const denominator = BigInt(baselineOut) * BigInt(actualIn);
  if (baselineIn <= 0n || denominator <= 0n) {
    return { safe: false, reason: "EXECUTION_QUOTE_COMPARISON_DATA_INVALID" };
  }

  // BigInt cross-multiplication avoids precision loss for raw token amounts
  // and compares output per USDC, including fee-adjusted input amounts.
  const ratioPpm = (BigInt(actualOut) * baselineIn * 1_000_000n) / denominator;
  const deteriorationPercent = Number(1_000_000n - ratioPpm) / 10_000;
  if (!Number.isFinite(deteriorationPercent) ||
      deteriorationPercent > MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT) {
    return {
      safe: false,
      reason: "EXECUTION_QUOTE_DETERIORATED_MORE_THAN_2_PERCENT",
      deteriorationPercent: Number.isFinite(deteriorationPercent)
        ? Number(deteriorationPercent.toFixed(3)) : null
    };
  }
  return {
    safe: true,
    deteriorationPercent: Number(deteriorationPercent.toFixed(3)),
    priceImpactPercent: priceImpactPercent === null ? null : Number(priceImpactPercent.toFixed(3)),
    maxPriceImpactPercent: MAX_EXECUTION_PRICE_IMPACT_PERCENT,
    maxDeteriorationPercent: MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT
  };
}

module.exports = {
  evaluateEntryTiming,
  evaluateRugRisk,
  evaluateExecutionQuote,
  MAX_TOP_HOLDERS_PERCENT,
  MAX_ENTRY_5M_CHANGE_PERCENT,
  MAX_ENTRY_1H_CHANGE_PERCENT,
  MAX_ENTRY_6H_CHANGE_PERCENT,
  MAX_ENTRY_5M_DRAWDOWN_PERCENT,
  MAX_ENTRY_1H_DRAWDOWN_PERCENT,
  MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT,
  MAX_EXECUTION_PRICE_IMPACT_PERCENT
};
