"use strict";

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * Protect a portion of peak executable profit. This is deliberately based on
 * confirmed Jupiter sell-quote marks, never candle/spot prices. It only adds
 * a profit lock after a meaningful peak gain; hard stops and liquidity exits
 * remain independently authoritative.
 */
function evaluateExecutableProfitLock({ costUsd, currentValueUsd, highWaterValueUsd, runnerMode = false } = {}) {
  if (![costUsd, currentValueUsd, highWaterValueUsd].every(value => finite(value) !== null) ||
      costUsd <= 0 || currentValueUsd < 0 || highWaterValueUsd < costUsd) {
    return { status: "INVALID_EXECUTABLE_VALUE_INPUT", active: false, triggered: false };
  }
  const peakProfitPercent = (highWaterValueUsd / costUsd - 1) * 100;
  if (peakProfitPercent < 8) {
    return { status: "NOT_ACTIVE_BELOW_MINIMUM_PEAK_PROFIT", active: false, triggered: false,
      peakProfitPercent: Number(peakProfitPercent.toFixed(3)) };
  }
  const lockRatio = runnerMode
    ? peakProfitPercent >= 200 ? 0.60 : peakProfitPercent >= 100 ? 0.55 :
      peakProfitPercent >= 60 ? 0.50 : peakProfitPercent >= 30 ? 0.45 :
      peakProfitPercent >= 15 ? 0.40 : 0.35
    : peakProfitPercent >= 30 ? 0.65 : peakProfitPercent >= 15 ? 0.55 : 0.4;
  const peakProfitUsd = highWaterValueUsd - costUsd;
  const lockedProfitUsd = peakProfitUsd * lockRatio;
  const floorValueUsd = costUsd + lockedProfitUsd;
  const currentProfitUsd = currentValueUsd - costUsd;
  return {
    status: currentValueUsd <= floorValueUsd ? "EXECUTABLE_PROFIT_FLOOR_BREACHED" : "EXECUTABLE_PROFIT_FLOOR_HOLDING",
    active: true,
    runnerMode: runnerMode === true,
    triggered: currentValueUsd <= floorValueUsd,
    peakProfitPercent: Number(peakProfitPercent.toFixed(3)),
    lockRatio: Number(lockRatio.toFixed(3)),
    lockedProfitUsd: Number(lockedProfitUsd.toFixed(6)),
    floorValueUsd: Number(floorValueUsd.toFixed(6)),
    currentProfitUsd: Number(currentProfitUsd.toFixed(6)),
    executableGivebackPercent: Number(((highWaterValueUsd - currentValueUsd) / highWaterValueUsd * 100).toFixed(3)),
    basis: "CURRENT_AND_PEAK_CONFIRMED_EXECUTABLE_SELL_QUOTE_VALUES"
  };
}

/**
 * Evaluate learning evidence on chronological, confirmed closed trades.
 * The newest 30% is held out. No strategy is promoted or changed automatically.
 */
function evaluateStrategyEvidence(trades, { minimumSampleSize = 10, minimumHoldoutSize = 3 } = {}) {
  if (!Array.isArray(trades) || !Number.isInteger(minimumSampleSize) || minimumSampleSize < 4 ||
      !Number.isInteger(minimumHoldoutSize) || minimumHoldoutSize < 1) {
    throw new Error("STRATEGY_EVIDENCE_INPUT_INVALID");
  }
  const valid = trades.filter(trade => trade && typeof trade.orderId === "string" &&
    trade.orderId.trim() && finite(trade.costUsd) > 0 && finite(trade.realizedPnlUsd) !== null &&
    typeof trade.closedAt === "string" && Number.isFinite(Date.parse(trade.closedAt)))
    .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt));
  const holdoutSize = Math.max(minimumHoldoutSize, Math.ceil(valid.length * 0.3));
  const split = valid.length - holdoutSize;
  const summarize = rows => {
    if (!rows.length) return { sampleSize: 0, expectancyUsd: null, winRate: null, realizedPnlUsd: null };
    const pnl = rows.map(item => finite(item.realizedPnlUsd));
    return {
      sampleSize: rows.length,
      expectancyUsd: Number((pnl.reduce((sum, value) => sum + value, 0) / rows.length).toFixed(6)),
      winRate: Number((pnl.filter(value => value > 0).length / rows.length).toFixed(4)),
      realizedPnlUsd: Number(pnl.reduce((sum, value) => sum + value, 0).toFixed(6))
    };
  };
  const training = summarize(valid.slice(0, Math.max(0, split)));
  const holdout = summarize(valid.slice(Math.max(0, split)));
  const ready = valid.length >= minimumSampleSize && training.sampleSize >= 3 &&
    holdout.sampleSize >= minimumHoldoutSize;
  const holdoutPass = ready && holdout.expectancyUsd > 0 && holdout.realizedPnlUsd > 0;
  return {
    status: !ready ? "INSUFFICIENT_CHRONOLOGICAL_EVIDENCE" :
      holdoutPass ? "POSITIVE_HOLDOUT_EVIDENCE_REVIEW_ONLY" : "HOLDOUT_DID_NOT_VALIDATE",
    confirmedChronologicalSamples: valid.length,
    excludedUnverifiedOrUndatedSamples: trades.length - valid.length,
    training,
    holdout,
    validatedForHumanReview: holdoutPass,
    automaticPromotion: false,
    policy: "CONFIRMED_DATED_CLOSED_TRADES_ONLY; NEWEST_30_PERCENT_HELD_OUT; POSITIVE_HOLDOUT_IS_REVIEW_EVIDENCE_NOT_A_LIVE_RULE_CHANGE"
  };
}

/**
 * Fail closed on unresolved orders, ambiguous submissions, or unverified
 * position exits. Never retries a transaction or treats absence as proof.
 */
function assessExecutionHealth({ pendingReconciliation = null, positionMonitoring = null } = {}) {
  const blockers = [];
  if (pendingReconciliation?.entryGateBlocked === true ||
      (Number.isInteger(pendingReconciliation?.unresolved) && pendingReconciliation.unresolved > 0)) {
    blockers.push("PENDING_ORDER_RECONCILIATION_REQUIRED");
  }
  const results = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
  if (results.some(item => item?.signal === "MARK_UNAVAILABLE")) blockers.push("EXECUTABLE_POSITION_MARK_UNAVAILABLE");
  if (results.some(item => ["SELL_OUTCOME_UNKNOWN_HOLD", "HELD_NO_RETRY", "SELL_CONFIRMED_FAILED",
      "SELL_RETRY_EXHAUSTED", "SELL_QUOTE_VALUE_BELOW_EXECUTION_FLOOR"].includes(item?.execution))) {
    blockers.push("POSITION_EXIT_REQUIRES_RECONCILIATION");
  }
  return {
    status: blockers.length ? "BLOCKED" : "HEALTHY",
    allowNewEntries: blockers.length === 0,
    blockers: [...new Set(blockers)],
    pendingOrdersUnresolved: Number.isInteger(pendingReconciliation?.unresolved)
      ? pendingReconciliation.unresolved : null,
    positionsChecked: results.length,
    policy: "FAIL_CLOSED_FOR_NEW_ENTRIES; NEVER_RETRIES_AMBIGUOUS_SUBMISSIONS; CONFIRMED_CHAIN_EVIDENCE_REQUIRED"
  };
}

/** Add bounded portfolio concentration context to ranking without changing eligibility. */
function calculatePortfolioConcentrationPenalty({ candidateMint, positions = [], correlationPairs = [] } = {}) {
  if (typeof candidateMint !== "string" || !Array.isArray(positions) || !Array.isArray(correlationPairs)) {
    throw new Error("PORTFOLIO_CONCENTRATION_INPUT_INVALID");
  }
  const correlations = correlationPairs.filter(pair =>
    (pair?.assetA === candidateMint || pair?.assetB === candidateMint) &&
    finite(pair?.correlation) !== null && pair.correlation > 0)
    .map(pair => pair.correlation);
  const heldOverlap = positions.some(position =>
    correlations.some(value => value >= 0.8) &&
    (correlationPairs.some(pair =>
      ((pair.assetA === candidateMint && pair.assetB === position?.mint) ||
       (pair.assetB === candidateMint && pair.assetA === position?.mint)) &&
      finite(pair.correlation) >= 0.8)));
  const maximumCorrelation = correlations.length ? Math.max(...correlations) : 0;
  const penalty = heldOverlap ? (maximumCorrelation >= 0.9 ? 8 : 4) : 0;
  return {
    penalty,
    maximumPositiveCorrelation: Number(maximumCorrelation.toFixed(3)),
    overlappingHeldPosition: heldOverlap,
    status: heldOverlap ? "CORRELATED_HELD_EXPOSURE" : "NO_VERIFIED_HELD_OVERLAP"
  };
}

module.exports = {
  evaluateExecutableProfitLock,
  evaluateStrategyEvidence,
  assessExecutionHealth,
  calculatePortfolioConcentrationPenalty
};
