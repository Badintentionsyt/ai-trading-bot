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


function analyzeMarketDataCoverage(coverage = {}) {
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) {
    return { status: "UNKNOWN", complete: false, integrity: "UNVERIFIED", ratios: {}, anomalies: ["COVERAGE_RECORD_MISSING"] };
  }
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const requested = count(coverage.requestedTokens);
  const received = count(coverage.receivedPairs);
  const matched = count(coverage.matchedTokens);
  const fallbackRequested = count(coverage.fallbackRequested ?? coverage.fallbackCheckedTokens);
  const fallbackResolved = count(coverage.fallbackResolved ?? coverage.fallbackNoPairTokens);
  const failedBatches = count(coverage.failedBatchCount);
  const recoveredBatches = count(coverage.recoveredBatchCount);
  const anomalies = [];
  if (requested !== null && received !== null && received > requested * 20) anomalies.push("PAIR_COUNT_OUTLIER");
  if (requested !== null && matched !== null && matched > requested) anomalies.push("MATCHED_EXCEEDS_REQUESTED");
  if (fallbackRequested !== null && fallbackResolved !== null && fallbackResolved > fallbackRequested) anomalies.push("FALLBACK_RESOLVED_EXCEEDS_REQUESTED");
  const ratio = (n, d) => n !== null && d !== null && d > 0 ? Number((n / d).toFixed(4)) : null;
  const complete = coverage.complete === true && anomalies.length === 0;
  const status = !complete ? "INCOMPLETE" :
    (failedBatches > 0 || (recoveredBatches || 0) > 0 ? "COMPLETE_WITH_RECOVERY" : "COMPLETE");
  return {
    status,
    complete,
    integrity: anomalies.length ? "ANOMALOUS" : "CONSISTENT",
    requestedTokens: requested,
    receivedPairs: received,
    matchedTokens: matched,
    failedBatches,
    recoveredBatches,
    fallbackRequested,
    fallbackResolved,
    ratios: {
      pairRowsPerRequestedToken: ratio(received, requested),
      matchedFromRequested: ratio(matched, requested),
      fallbackResolution: ratio(fallbackResolved, fallbackRequested)
    },
    anomalies
  };
}

function analyzeLiveExecutionHealth(liveExecution = {}) {
  const execution = liveExecution && typeof liveExecution === "object" && !Array.isArray(liveExecution)
    ? liveExecution : {};
  const results = Array.isArray(execution.results) ? execution.results.filter(item =>
    item && typeof item === "object" && !Array.isArray(item)) : [];
  const statuses = results.map(item => typeof item.status === "string" ? item.status.trim() : "")
    .filter(Boolean);
  const confirmed = statuses.filter(status => status === "SWAP_V2_BUY_CONFIRMED" || status === "SWAP_V2_SELL_CONFIRMED").length;
  const failed = statuses.filter(status => /FAILED/.test(status)).length;
  const ambiguous = statuses.filter(status => /UNKNOWN|AMBIGUOUS/.test(status)).length;
  const pending = statuses.filter(status => /PENDING|SUBMITTED/.test(status)).length;
  const slippage = results.map(item => item.executionSlippagePercent)
    .filter(value => Number.isFinite(value) && value >= 0);
  const latency = results.map(item => item.latencyMs ?? item.executionDurationMs ?? item.confirmationLatencyMs)
    .filter(value => Number.isFinite(value) && value >= 0);
  const average = values => values.length
    ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
  const submitted = Number.isSafeInteger(execution.submitted) && execution.submitted >= 0
    ? execution.submitted : null;
  const submissionEvidence = (submitted || 0) > 0 || confirmed + failed + ambiguous + pending > 0;
  const state = ambiguous > 0 ? "DEGRADED_AMBIGUOUS_OUTCOMES"
    : failed > 0 ? "DEGRADED_FAILURES"
    : pending > 0 ? "AWAITING_CONFIRMATION"
    : confirmed > 0 ? "HEALTHY_CONFIRMED_ACTIVITY"
    : submissionEvidence ? "SUBMISSION_REPORTED_WITHOUT_RESULT"
    : "NO_EXECUTION_ACTIVITY";
  return {
    state,
    resultCount: results.length,
    submitted,
    confirmed,
    failed,
    ambiguous,
    pending,
    submissionEvidence,
    measuredSlippageSamples: slippage.length,
    averageSlippagePercent: average(slippage),
    worstSlippagePercent: slippage.length ? Number(Math.max(...slippage).toFixed(4)) : null,
    measuredLatencySamples: latency.length,
    averageLatencyMs: average(latency),
    worstLatencyMs: latency.length ? Math.max(...latency) : null
  };
}

module.exports = {
  evaluateFalseBreakout,
  evaluateEntryTiming,
  buildConversionFunnel,
  analyzeMarketDataCoverage,
  analyzeLiveExecutionHealth,
  evaluateTrailingExit
};
