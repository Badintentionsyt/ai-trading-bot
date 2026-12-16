"use strict";

const MAX_TOP_HOLDERS_PERCENT = 70;
const MAX_ENTRY_5M_CHANGE_PERCENT = 12;
const MAX_ENTRY_1H_CHANGE_PERCENT = 40;
const MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT = 2;

function finite(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function evaluateEntryTiming(token) {
  const changes = token?.priceChanges || {};
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const oneHour = token?.activity?.oneHour || {};
  const oneHourBuyRatio = finite(oneHour.buyRatio);
  const oneHourTransactions = finite(oneHour.transactions);
  const reasons = [];

  if (m5 !== null && m5 > MAX_ENTRY_5M_CHANGE_PERCENT) reasons.push("ENTRY_SPIKE_5M");
  if (h1 !== null && h1 > MAX_ENTRY_1H_CHANGE_PERCENT) reasons.push("ENTRY_SPIKE_1H");
  if (oneHourBuyRatio !== null && oneHourTransactions !== null &&
      oneHourTransactions >= 20 && oneHourBuyRatio < 0.38) {
    reasons.push("WEAK_ONE_HOUR_BUY_PRESSURE");
  }

  return {
    safe: reasons.length === 0,
    reasons,
    metrics: { fiveMinuteChangePercent: m5, oneHourChangePercent: h1,
      oneHourBuyRatio, oneHourTransactions }
  };
}

function evaluateRugRisk(safety) {
  if (!safety || safety.safeForPreflight !== true) {
    return { safe: false, reason: safety?.rejectionReason || "TOKEN_SAFETY_NOT_CONFIRMED" };
  }
  const concentrations = [
    finite(safety.topHoldersPercentage),
    finite(safety.rugCheckTopTenPercentage)
  ].filter(value => value !== null);
  const highest = concentrations.length ? Math.max(...concentrations) : null;
  if (highest !== null && highest >= MAX_TOP_HOLDERS_PERCENT) {
    return { safe: false, reason: "TOP_HOLDER_CONCENTRATION_AT_OR_ABOVE_70_PERCENT", topHoldersPercentage: highest };
  }
  return {
    safe: true,
    topHoldersPercentage: highest,
    warning: highest !== null && highest >= 50 ? "HIGH_HOLDER_CONCENTRATION_WARNING" : null
  };
}

function evaluateExecutionQuote({ preflight, order }) {
  const baselineOut = finite(preflight?.estimatedTokenOut);
  const baselineIn = finite(preflight?.tradeSizeUsd);
  const actualOut = finite(order?.response?.outAmount);
  const actualIn = finite(order?.request?.amount);
  if (!(baselineOut > 0) || !(baselineIn > 0) || !(actualOut > 0) || !(actualIn > 0)) {
    return { safe: false, reason: "EXECUTION_QUOTE_COMPARISON_DATA_MISSING" };
  }

  // Compare token output per USDC input so fee-aware smaller orders are
  // compared fairly with the original quote.
  const expectedRate = baselineOut / baselineIn;
  const actualRate = actualOut / actualIn;
  const deteriorationPercent = (1 - actualRate / expectedRate) * 100;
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
  MAX_EXECUTION_QUOTE_DETERIORATION_PERCENT
};
