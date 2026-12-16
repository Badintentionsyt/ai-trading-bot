"use strict";

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function evaluateFalseBreakout(token = {}) {
  const changes = token.priceChanges || {};
  const activity = token.activity || {};
  const oneHour = activity.oneHour || {};
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const volumeGrowth = finite(token.marketAcceleration?.volumeGrowthPercent);
  const transactionGrowth = finite(token.marketAcceleration?.transactionGrowthPercent);
  const buyRatio = finite(oneHour.buyRatio);
  const transactions = finite(oneHour.transactions);
  const flags = [];
  let penalty = 0;

  if (m5 !== null && h1 !== null && m5 >= 8 && h1 <= 0) {
    flags.push("SHORT_SPIKE_WITH_NEGATIVE_HOURLY_TREND");
    penalty += 6;
  } else if (m5 !== null && h1 !== null && m5 >= 15 && h1 < 5) {
    flags.push("SHORT_SPIKE_WITH_WEAK_HOURLY_CONFIRMATION");
    penalty += 4;
  }
  if (volumeGrowth !== null && volumeGrowth <= -20) {
    flags.push("VOLUME_ACCELERATION_REVERSAL");
    penalty += 3;
  }
  if (transactionGrowth !== null && transactionGrowth <= -20) {
    flags.push("TRANSACTION_ACCELERATION_REVERSAL");
    penalty += 3;
  }
  if (buyRatio !== null && transactions !== null && transactions >= 20 && buyRatio < 0.45) {
    flags.push("ACTIVE_SELL_PRESSURE");
    penalty += 4;
  }

  return {
    status: flags.length ? "BREAKOUT_WEAKENING" : "NO_STRONG_FALSE_BREAKOUT_SIGNAL",
    flags,
    penalty: Math.min(12, penalty)
  };
}

function evaluateEntryTiming(token = {}) {
  const changes = token.priceChanges || {};
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const h6 = finite(changes.sixHours);
  const observedMoves = [m5, h1, h6].filter(value => value !== null && value > 0);
  const largestObservedMovePercent = observedMoves.length ? Math.max(...observedMoves) : null;
  let status = "INSUFFICIENT_OR_NEUTRAL_DATA";
  let penalty = 0;
  if (largestObservedMovePercent !== null) {
    if ((m5 !== null && m5 >= 20) || (h1 !== null && h1 >= 80) || (h6 !== null && h6 >= 180)) {
      status = "LATE_OR_EXTENDED";
      penalty = 10;
    } else if ((m5 !== null && m5 >= 12) || (h1 !== null && h1 >= 45) || (h6 !== null && h6 >= 100)) {
      status = "EXTENDED";
      penalty = 5;
    } else {
      status = "NOT_OBVIOUSLY_EXTENDED";
    }
  }
  return {
    status,
    penalty,
    largestObservedMovePercent: largestObservedMovePercent === null
      ? null : Number(largestObservedMovePercent.toFixed(3))
  };
}

function ratio(numerator, denominator) {
  return Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0
    ? Number((numerator / denominator).toFixed(4)) : null;
}

function buildConversionFunnel({ scan = {}, preflight = {}, liveExecution = {} } = {}) {
  const selection = scan.selectionDiagnostics || {};
  const coverage = scan.marketDataCoverage || {};
  const approved = Array.isArray(scan.approved) ? scan.approved.length : 0;
  const preflightResults = Array.isArray(preflight.results) ? preflight.results : [];
  const liveResults = Array.isArray(liveExecution.results) ? liveExecution.results : [];
  const confirmed = liveResults.filter(item => item?.status === "SWAP_V2_BUY_CONFIRMED").length;
  const count = (value, fallback = null) =>
    Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  const discovered = count(coverage.requestedTokens, null);
  const evaluated = count(selection.candidatesRanked, null);
  const eligible = count(selection.eligibleBeforePortfolioRisk, null);
  const preflightPassed = preflightResults.filter(item => item?.mode === "QUOTE_ONLY").length;
  const stages = [
    { stage: "market_data_requested", count: discovered },
    { stage: "candidates_evaluated", count: evaluated },
    { stage: "scanner_eligible", count: eligible },
    { stage: "portfolio_approved", count: approved },
    { stage: "quote_preflight_passed", count: preflightPassed },
    { stage: "live_buy_confirmed", count: confirmed }
  ];
  return {
    stages,
    conversionRates: {
      evaluatedFromMarketData: ratio(evaluated, discovered),
      eligibleFromEvaluated: ratio(eligible, evaluated),
      approvedFromEligible: ratio(approved, eligible),
      preflightPassedFromApproved: ratio(preflightPassed, approved),
      confirmedFromPreflightPassed: ratio(confirmed, preflightPassed)
    },
    note: "Counts are stage-specific; null means the upstream source did not report a trustworthy denominator. A quote approval is not a confirmed fill."
  };
}

function evaluateTrailingExit({
  costUsd,
  currentValueUsd,
  highWaterValueUsd,
  activationPercent = 12,
  drawdownPercent = 8
} = {}) {
  if (![costUsd, currentValueUsd, highWaterValueUsd, activationPercent, drawdownPercent]
    .every(Number.isFinite) || costUsd <= 0 || currentValueUsd < 0 ||
    highWaterValueUsd < costUsd || activationPercent <= 0 ||
    drawdownPercent <= 0 || drawdownPercent >= 100) {
    throw new Error("TRAILING_EXIT_INPUT_INVALID");
  }
  const peakGainPercent = ((highWaterValueUsd - costUsd) / costUsd) * 100;
  const drawdownFromPeakPercent = highWaterValueUsd > 0
    ? ((highWaterValueUsd - currentValueUsd) / highWaterValueUsd) * 100 : 0;
  const activated = peakGainPercent >= activationPercent;
  return {
    activated,
    peakGainPercent: Number(peakGainPercent.toFixed(3)),
    drawdownFromPeakPercent: Number(drawdownFromPeakPercent.toFixed(3)),
    triggered: activated && drawdownFromPeakPercent >= drawdownPercent
  };
}

module.exports = {
  evaluateFalseBreakout,
  evaluateEntryTiming,
  buildConversionFunnel,
  evaluateTrailingExit
};
