"use strict";

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function evaluateAdaptiveExitParameters({ candles, activationPercent = 6, drawdownPercent = 4 } = {}) {
  if (!Array.isArray(candles) || candles.length < 5 ||
      ![activationPercent, drawdownPercent].every(value => finite(value) !== null && value > 0)) {
    return { status: "INSUFFICIENT_CANDLE_EVIDENCE", activationPercent, drawdownPercent,
      volatilityPercent: null, momentum: "UNKNOWN", adjustment: "BASE_PARAMETERS_RETAINED" };
  }
  const closes = candles.slice(-8).map(item => finite(item?.close));
  if (closes.length < 5 || closes.some(value => value === null || value <= 0)) {
    return { status: "INVALID_CANDLE_EVIDENCE", activationPercent, drawdownPercent,
      volatilityPercent: null, momentum: "UNKNOWN", adjustment: "BASE_PARAMETERS_RETAINED" };
  }
  const returns = closes.slice(1).map((value, index) => Math.abs((value / closes[index] - 1) * 100));
  const volatilityPercent = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const recent = closes.slice(-4);
  const fallingSteps = recent.slice(1).filter((value, index) => value < recent[index]).length;
  const momentum = fallingSteps >= 2 ? "WEAKENING" :
    recent[recent.length - 1] > recent[0] ? "POSITIVE" : "MIXED";
  let nextActivation = activationPercent;
  let nextDrawdown = drawdownPercent;
  let adjustment = "BASE_PARAMETERS_RETAINED";
  if (momentum === "WEAKENING") {
    nextDrawdown = Math.min(nextDrawdown, 3);
    nextActivation = Math.min(nextActivation, 6);
    adjustment = "TIGHTENED_ON_WEAKENING_MOMENTUM";
  } else if (volatilityPercent >= 3.5) {
    nextDrawdown = clamp(nextDrawdown * 1.2, 2.5, 8);
    adjustment = "WIDENED_FOR_HIGH_SHORT_TERM_VOLATILITY";
  } else if (volatilityPercent <= 1) {
    nextDrawdown = clamp(nextDrawdown * 0.85, 2.5, 8);
    adjustment = "TIGHTENED_FOR_LOW_VOLATILITY";
  }
  return { status: "ADAPTIVE_PARAMETERS_EVALUATED",
    activationPercent: Number(nextActivation.toFixed(3)),
    drawdownPercent: Number(nextDrawdown.toFixed(3)),
    baseActivationPercent: activationPercent, baseDrawdownPercent: drawdownPercent,
    volatilityPercent: Number(volatilityPercent.toFixed(4)), momentum, adjustment,
    evidenceCandles: closes.length,
    policy: "BOUNDED_CANDLE_ADJUSTMENT; EXECUTABLE_SELL_QUOTES_AND_HARD_EXIT_GATES_REMAIN_AUTHORITATIVE" };
}

function buildPortfolioRiskSnapshot({ positions = [], correlationPairs = [] } = {}) {
  if (!Array.isArray(positions) || !Array.isArray(correlationPairs)) throw new Error("PORTFOLIO_RISK_SNAPSHOT_INPUT_INVALID");
  const valid = positions.filter(item => item && typeof item.mint === "string" && finite(item.costUsd) > 0);
  const grossCostUsd = valid.reduce((sum, item) => sum + item.costUsd, 0);
  const correlatedPairs = [];
  for (let i = 0; i < valid.length; i += 1) for (let j = i + 1; j < valid.length; j += 1) {
    const pair = correlationPairs.find(item =>
      ((item?.assetA === valid[i].mint && item?.assetB === valid[j].mint) ||
       (item?.assetB === valid[i].mint && item?.assetA === valid[j].mint)) &&
      finite(item?.correlation) !== null);
    if (pair && pair.correlation >= 0.8) correlatedPairs.push({
      mintA: valid[i].mint, mintB: valid[j].mint, correlation: Number(pair.correlation.toFixed(3)),
      estimatedOverlappingCostUsd: Number(Math.min(valid[i].costUsd, valid[j].costUsd).toFixed(4))
    });
  }
  const largest = valid.reduce((max, item) => Math.max(max, item.costUsd), 0);
  return {
    status: valid.length ? "OBSERVED_PORTFOLIO_EXPOSURE" : "NO_VERIFIED_POSITION_COST_BASIS",
    openPositionsWithCostBasis: valid.length,
    grossCostExposureUsd: Number(grossCostUsd.toFixed(4)),
    largestPositionSharePercent: grossCostUsd > 0 ? Number((largest / grossCostUsd * 100).toFixed(2)) : null,
    highCorrelationPairs: correlatedPairs,
    correlationCoverage: valid.length < 2 ? "NOT_APPLICABLE" :
      correlatedPairs.length ? "POSITIVE_CORRELATION_OVERLAP_FOUND" : "NO_MATCHING_HIGH_CORRELATION_PAIR",
    policy: "OBSERVED_COST_BASIS_AND_EXPLICIT_CORRELATION_ONLY; MISSING_CORRELATION_IS_UNKNOWN_NOT_ZERO_RISK"
  };
}

function analyzeMissedOpportunities(observations = []) {
  if (!Array.isArray(observations)) throw new Error("MISSED_OPPORTUNITY_INPUT_INVALID");
  const valid = observations.filter(item => item && item.windowComplete === true &&
    typeof item.mint === "string" && ["REJECTED", "NOT_SELECTED"].includes(item.disposition) &&
    finite(item.entryPrice) > 0 && Array.isArray(item.subsequentPrices) && item.subsequentPrices.length > 0 &&
    item.subsequentPrices.every(value => finite(value) > 0));
  const rows = valid.map(item => {
    const peakReturnPercent = (Math.max(...item.subsequentPrices) / item.entryPrice - 1) * 100;
    const worstDrawdownPercent = (Math.min(...item.subsequentPrices) / item.entryPrice - 1) * 100;
    return { mint: item.mint, disposition: item.disposition,
      rejectionReason: typeof item.rejectionReason === "string" ? item.rejectionReason : null,
      peakReturnPercent: Number(peakReturnPercent.toFixed(3)),
      worstDrawdownPercent: Number(worstDrawdownPercent.toFixed(3)),
      observationCount: item.subsequentPrices.length };
  });
  return {
    status: rows.length ? "COMPLETE_MISSED_OPPORTUNITY_WINDOWS_ANALYZED" :
      observations.length ? "WAITING_FOR_COMPLETE_POST_SCAN_WINDOWS" : "NO_POST_SCAN_OBSERVATIONS_AVAILABLE",
    suppliedObservations: observations.length, completeWindowsAnalyzed: rows.length,
    laterRalliesOver20Percent: rows.filter(row => row.peakReturnPercent >= 20).length,
    rejectedTokensWithNegativeExcursion: rows.filter(row => row.worstDrawdownPercent < 0).length,
    rows,
    policy: "REJECTED_OR_NOT_SELECTED_TOKENS_ONLY; COMPLETE_POST_SCAN_PRICE_WINDOWS_REQUIRED; COUNTERFACTUAL_NOT_EXECUTABLE_PNL"
  };
}

function buildExecutionRecoveryDiagnostics({ pendingReconciliation = null, positionMonitoring = null, liveExecution = null } = {}) {
  const groups = [
    Array.isArray(pendingReconciliation?.results) ? pendingReconciliation.results : [],
    Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [],
    Array.isArray(liveExecution?.results) ? liveExecution.results : []
  ];
  const sources = groups.flat();
  const duplicateIdentifiers = [];
  for (const group of groups) {
    const counts = group.map(item => item?.requestId || item?.orderId)
      .filter(value => typeof value === "string" && value.trim())
      .reduce((map, id) => map.set(id, (map.get(id) || 0) + 1), new Map());
    for (const [id, count] of counts) if (count > 1) duplicateIdentifiers.push({ id, occurrences: count });
  }
  const ambiguous = sources.filter(item => /UNKNOWN|AMBIGUOUS|UNRESOLVED/.test(
    String(item?.execution || item?.status || item?.signal || "")));
  const unresolved = Number.isInteger(pendingReconciliation?.unresolved) ? pendingReconciliation.unresolved : null;
  return {
    status: duplicateIdentifiers.length || ambiguous.length || (unresolved || 0) > 0
      ? "RECOVERY_REVIEW_REQUIRED" : "NO_REPORTED_RECOVERY_ANOMALY",
    observedExecutionRecords: sources.length, duplicateIdentifiers,
    ambiguousRecordCount: ambiguous.length, unresolvedPendingOrderCount: unresolved,
    automaticResubmission: false,
    policy: "IDENTIFIER_COLLISIONS_WITHIN_A_SOURCE_AND_AMBIGUOUS_OUTCOMES_ARE_REVIEWED; NEVER_AUTO_RESUBMIT_AN_UNCERTAIN_TRANSACTION"
  };
}

module.exports = { evaluateAdaptiveExitParameters, buildPortfolioRiskSnapshot,
  analyzeMissedOpportunities, buildExecutionRecoveryDiagnostics };
