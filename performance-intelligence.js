"use strict";

const { evaluateStrategyEvidence, assessExecutionHealth } = require("./predator-four-engine-upgrade");
const { buildPortfolioRiskSnapshot, analyzeMissedOpportunities, buildExecutionRecoveryDiagnostics } = require("./predator-nine-five-upgrade");

const MIN_SIGNAL_SAMPLE = 5;

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function validClosedTrade(trade) {
  return !!trade && typeof trade === "object" &&
    typeof trade.orderId === "string" && trade.orderId.trim() &&
    finite(trade.costUsd) > 0 && finite(trade.realizedPnlUsd) !== null;
}

function classifySignal(trade) {
  const candidates = [
    trade.entryStrategy, trade.strategy, trade.signalSource,
    trade.entrySignal, trade.strategyId
  ];
  const label = candidates.find(value => typeof value === "string" && value.trim());
  return label ? label.trim().slice(0, 64) : "UNATTRIBUTED";
}

function analyzeClosedTradePerformance(trades, { minimumSampleSize = MIN_SIGNAL_SAMPLE } = {}) {
  if (!Array.isArray(trades) || !Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) {
    throw new Error("CLOSED_TRADE_PERFORMANCE_INPUT_INVALID");
  }
  const groups = new Map();
  const valid = trades.filter(validClosedTrade);
  for (const trade of valid) {
    const signal = classifySignal(trade);
    if (!groups.has(signal)) groups.set(signal, []);
    groups.get(signal).push(trade);
  }
  const rows = [...groups.entries()].map(([signal, samples]) => {
    const pnl = samples.map(item => finite(item.realizedPnlUsd));
    const costs = samples.map(item => finite(item.costUsd));
    const wins = pnl.filter(value => value > 0).length;
    const grossProfit = pnl.filter(value => value > 0).reduce((sum, value) => sum + value, 0);
    const grossLoss = Math.abs(pnl.filter(value => value < 0).reduce((sum, value) => sum + value, 0));
    const totalPnl = pnl.reduce((sum, value) => sum + value, 0);
    const totalCost = costs.reduce((sum, value) => sum + value, 0);
    const returns = pnl.map((value, index) => value / costs[index] * 100);
    const sufficientlySampled = samples.length >= minimumSampleSize;
    return {
      signal,
      attribution: signal === "UNATTRIBUTED" ? "MISSING_ENTRY_LABEL" : "EXPLICIT_ENTRY_LABEL",
      sampleSize: samples.length,
      status: sufficientlySampled ? "SAMPLE_READY_FOR_REVIEW" : "INSUFFICIENT_SAMPLE",
      winRate: Number((wins / samples.length).toFixed(4)),
      realizedPnlUsd: Number(totalPnl.toFixed(6)),
      averageReturnPercent: Number((returns.reduce((sum, value) => sum + value, 0) / returns.length).toFixed(4)),
      expectancyUsdPerTrade: Number((totalPnl / samples.length).toFixed(6)),
      profitFactor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(4)) : grossProfit > 0 ? null : 0,
      eligibleForComparison: sufficientlySampled && signal !== "UNATTRIBUTED"
    };
  }).sort((a, b) => b.sampleSize - a.sampleSize || b.expectancyUsdPerTrade - a.expectancyUsdPerTrade);
  return {
    status: valid.length ? "CONFIRMED_CLOSES_ANALYZED" : "WAITING_FOR_CONFIRMED_CLOSED_TRADES",
    confirmedClosedTradeSamples: valid.length,
    invalidOrUnconfirmedSamplesExcluded: trades.length - valid.length,
    minimumSignalSampleSize: minimumSampleSize,
    signalPerformance: rows,
    policy: "REALIZED_CONFIRMED_CLOSED_TRADES_ONLY; UNATTRIBUTED_TRADES_ARE_NOT_GUESSED; SMALL_SAMPLES_ARE_NOT_RANKED"
  };
}

function scorePositionHealth(position) {
  if (!position || typeof position !== "object") {
    return { status: "UNKNOWN", score: null, warnings: ["POSITION_DATA_UNAVAILABLE"] };
  }
  const warnings = [];
  let score = 100;
  const pnl = finite(position.estimatedPnlPercent);
  const impact = finite(position.markPriceImpactPercent);
  if (position.signal === "MARK_UNAVAILABLE") {
    return { status: "UNKNOWN", score: null, warnings: ["EXECUTABLE_MARK_UNAVAILABLE"] };
  }
  if (position.execution === "SELL_OUTCOME_UNKNOWN_HOLD" ||
      position.execution === "HELD_NO_RETRY" ||
      position.signal === "EXIT_SUBMISSION_UNKNOWN") {
    warnings.push("EXIT_RECONCILIATION_REQUIRED");
    score -= 50;
  }
  if (position.liquidityWarning) {
    warnings.push(String(position.liquidityWarning).slice(0, 80));
    score -= 25;
  }
  if (position.liquidityShock?.triggered === true || position.signal === "LIQUIDITY_SHOCK") {
    warnings.push("LIQUIDITY_SHOCK_DETECTED");
    score -= 45;
  }
  if (impact !== null && impact > 2) {
    warnings.push("SELL_QUOTE_IMPACT_OVER_2_PERCENT");
    score -= 20;
  }
  if (pnl !== null && pnl <= -10) {
    warnings.push("POSITION_DRAWDOWN_AT_LEAST_10_PERCENT");
    score -= 20;
  } else if (pnl !== null && pnl < 0) {
    warnings.push("POSITION_CURRENTLY_RED");
    score -= 8;
  }
  if (position.trailingExit?.activated === true) {
    warnings.push("TRAILING_PROFIT_PROTECTION_ACTIVE");
  }
  if (position.trailingExit?.triggered === true) {
    warnings.push("TRAILING_EXIT_TRIGGERED");
    score -= 15;
  }
  score = Math.max(0, Math.min(100, score));
  return {
    status: score < 40 ? "CRITICAL" : score < 70 ? "WARNING" : warnings.length ? "WATCH" : "HEALTHY",
    score,
    pnlPercent: pnl,
    sellQuoteImpactPercent: impact,
    warnings
  };
}

function buildPositionHealthReport(positionMonitoring) {
  const results = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
  const rows = results.map(item => ({
    mint: typeof item?.mint === "string" ? item.mint : null,
    symbol: typeof item?.symbol === "string" ? item.symbol : "UNKNOWN",
    signal: typeof item?.signal === "string" ? item.signal : "UNKNOWN",
    execution: typeof item?.execution === "string" ? item.execution : "UNKNOWN",
    health: scorePositionHealth(item)
  }));
  return {
    status: positionMonitoring ? "POSITION_MONITOR_REPORTED" : "POSITION_MONITOR_NOT_RUN",
    checked: rows.length,
    healthy: rows.filter(item => item.health.status === "HEALTHY").length,
    watch: rows.filter(item => item.health.status === "WATCH").length,
    warning: rows.filter(item => item.health.status === "WARNING").length,
    critical: rows.filter(item => item.health.status === "CRITICAL").length,
    unknown: rows.filter(item => item.health.status === "UNKNOWN").length,
    positions: rows,
    policy: "ADVISORY_HEALTH_SCORE_ONLY; EXISTING_EXECUTABLE-QUOTE_EXIT_AND_CONFIRMATION_RULES_REMAIN_AUTHORITATIVE"
  };
}

function diagnoseEntryFailures({ scan = {}, preflight = {}, liveExecution = {} } = {}) {
  const countReasons = values => {
    const counts = {};
    for (const value of values) {
      const parts = String(value || "UNKNOWN").split(",").map(item => item.trim()).filter(Boolean);
      for (const part of parts) counts[part] = (counts[part] || 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 25)
      .map(([reason, count]) => ({ reason, count }));
  };
  const rejected = Array.isArray(scan.rejected) ? scan.rejected : [];
  const preflightResults = Array.isArray(preflight.results) ? preflight.results : [];
  const executionResults = Array.isArray(liveExecution.results) ? liveExecution.results : [];
  const confirmed = executionResults.filter(item => item?.status === "SWAP_V2_BUY_CONFIRMED").length;
  const attempted = executionResults.filter(item => item?.executionAttempted === true ||
    ["SWAP_V2_BUY_CONFIRMED", "BUY_SUBMISSION_UNKNOWN_HOLD",
      "BUY_CONFIRMED_FAILED", "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED"].includes(item?.status)).length;
  return {
    scannerRejectionReasons: countReasons(rejected.map(item => item?.reason)),
    quotePreflightRejectionReasons: countReasons(preflightResults
      .filter(item => item?.mode === "REJECTED").map(item => item?.reason)),
    liveExecutionOutcomes: countReasons(executionResults.map(item => item?.status)),
    quotePassed: preflightResults.filter(item => item?.mode === "QUOTE_ONLY").length,
    liveExecutionAttempted: attempted,
    confirmedBuys: confirmed,
    unresolvedOrAmbiguous: executionResults.filter(item =>
      /UNKNOWN_HOLD|RECONCILIATION_REQUIRED/.test(String(item?.status || ""))).length,
    policy: "DIAGNOSTICS_ONLY; NEVER_BYPASSES_TOKEN_SAFETY_QUOTES_PORTFOLIO_LIMITS_OR_CONFIRMED_EXECUTION"
  };
}

function buildProfitProtectionReport(positionMonitoring) {
  const results = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
  const trailingActive = results.filter(item => item?.trailingExit?.activated === true).length;
  const trailingTriggered = results.filter(item => item?.trailingExit?.triggered === true).length;
  const partialConfirmed = results.filter(item => item?.execution === "SWAP_V2_PARTIAL_SELL_CONFIRMED").length;
  const fullConfirmed = results.filter(item => item?.execution === "SWAP_V2_SELL_CONFIRMED").length;
  return {
    trailingProtectionActive: trailingActive,
    trailingExitSignals: trailingTriggered,
    partialProfitSellsConfirmed: partialConfirmed,
    fullSellsConfirmed: fullConfirmed,
    status: results.length ? "POSITION_EXIT_SIGNALS_REVIEWED" : "NO_POSITION_EXIT_DATA",
    policy: "REPORTS_EXISTING_TRAILING_AND_CONFIRMED_SELL_EVENTS; DOES_NOT_CHANGE_EXIT_THRESHOLDS"
  };
}

function buildStrategyResearch(trades, existingResearch = {}) {
  const performance = analyzeClosedTradePerformance(trades);
  const tournament = existingResearch.strategyTournament || null;
  const entryTiming = existingResearch.entryTiming || null;
  return {
    status: performance.confirmedClosedTradeSamples >= MIN_SIGNAL_SAMPLE
      ? "RESEARCH_AVAILABLE" : "COLLECTING_EVIDENCE",
    performanceByEntrySignal: performance,
    existingEntryTimingResearch: entryTiming,
    existingStrategyTournament: tournament,
    automaticPromotion: false,
    historicalReplayStatus: "NOT_CLAIMED_WITHOUT_TIMESTAMPED_HISTORICAL_CANDIDATE_DATA",
    policy: "SHADOW_AND_COUNTERFACTUAL_RESEARCH_ONLY; NO_AUTOMATIC_STRATEGY_PROMOTION_OR_LIVE_PARAMETER_CHANGES"
  };
}

function evaluatePredictionCalibration(trades, { minimumSampleSize = 10 } = {}) {
  if (!Array.isArray(trades) || !Number.isInteger(minimumSampleSize) || minimumSampleSize < 4) {
    throw new Error("PREDICTION_CALIBRATION_INPUT_INVALID");
  }
  const rows = trades.filter(trade => trade && typeof trade.orderId === "string" && trade.orderId.trim() &&
    finite(trade.costUsd) > 0 && finite(trade.realizedPnlUsd) !== null &&
    Number.isFinite(Date.parse(trade.closedAt)) &&
    Number.isFinite(trade.learningPrediction) && trade.learningPrediction >= -1 &&
    trade.learningPrediction <= 1 &&
    Number.isFinite(trade.learningConfidence) && trade.learningConfidence >= 0 &&
    trade.learningConfidence <= 1)
    .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt))
    .filter(trade => Math.abs(trade.learningPrediction) >= 0.02 &&
      Math.abs(trade.realizedPnlUsd) > 0.000001);
  const summarize = samples => {
    const wins = samples.filter(item => item.realizedPnlUsd > 0);
    const losses = samples.filter(item => item.realizedPnlUsd < 0);
    const correctWins = wins.filter(item => item.learningPrediction > 0).length;
    const correctLosses = losses.filter(item => item.learningPrediction < 0).length;
    const balanced = wins.length && losses.length
      ? (correctWins / wins.length + correctLosses / losses.length) / 2 : null;
    return {
      samples: samples.length,
      directionalAccuracy: samples.length
        ? Number(((correctWins + correctLosses) / samples.length).toFixed(4)) : null,
      balancedDirectionalAccuracy: balanced === null ? null : Number(balanced.toFixed(4)),
      meanAbsolutePrediction: samples.length
        ? Number((samples.reduce((sum, item) => sum + Math.abs(item.learningPrediction), 0) / samples.length).toFixed(4)) : null,
      meanEntryConfidence: samples.length
        ? Number((samples.reduce((sum, item) => sum + item.learningConfidence, 0) / samples.length).toFixed(4)) : null
    };
  };
  const midpoint = Math.floor(rows.length / 2);
  const early = summarize(rows.slice(0, midpoint));
  const recent = summarize(rows.slice(midpoint));
  const overall = summarize(rows);
  const driftDetected = early.samples >= 5 && recent.samples >= 5 &&
    early.balancedDirectionalAccuracy !== null && recent.balancedDirectionalAccuracy !== null &&
    early.balancedDirectionalAccuracy - recent.balancedDirectionalAccuracy >= 0.2;
  const ready = rows.length >= minimumSampleSize;
  return {
    status: !ready ? "COLLECTING_CALIBRATION_EVIDENCE" :
      driftDetected ? "PREDICTION_QUALITY_DEGRADATION_REVIEW" : "PREDICTION_QUALITY_MEASURED",
    confirmedPredictions: rows.length,
    excludedMissingOrNeutralPredictions: trades.length - rows.length,
    overall, chronologicalEarlyWindow: early, chronologicalRecentWindow: recent,
    driftDetected,
    automaticModelRollback: false,
    policy: "ENTRY_TIME_PREDICTIONS_MATCHED_TO_CONFIRMED_CLOSED_TRADE_OUTCOMES; CONFIDENCE_IS_MODEL_READINESS_NOT_WIN_PROBABILITY; DRIFT_IS_REVIEW_ONLY"
  };
}

function buildExecutionAssuranceReport({ liveExecution = {}, pendingReconciliation = null,
  positionMonitoring = null } = {}) {
  const results = Array.isArray(liveExecution?.results) ? liveExecution.results : [];
  const statuses = results.map(item => typeof item?.status === "string" ? item.status : "UNKNOWN");
  const confirmed = results.filter(item => item?.status === "SWAP_V2_BUY_CONFIRMED" ||
    item?.status === "SWAP_V2_SELL_CONFIRMED" || item?.execution === "SWAP_V2_SELL_CONFIRMED").length;
  const attempted = results.filter(item => item?.executionAttempted === true ||
    /CONFIRMED|UNKNOWN_HOLD|FAILED/.test(String(item?.status || item?.execution || ""))).length;
  const ambiguous = results.filter(item => /UNKNOWN|AMBIGUOUS/.test(
    String(item?.status || item?.execution || ""))).length;
  const signatures = results.map(item => item?.signature).filter(value =>
    typeof value === "string" && value.trim());
  const signatureCounts = new Map();
  for (const signature of signatures) signatureCounts.set(signature, (signatureCounts.get(signature) || 0) + 1);
  const duplicateSignatures = [...signatureCounts.entries()].filter(([, count]) => count > 1)
    .map(([signature, count]) => ({ signature, occurrences: count }));
  const slippage = results.map(item => item?.executionSlippagePercent)
    .filter(value => Number.isFinite(value) && value >= 0);
  const latency = results.map(item => item?.latencyMs ?? item?.executionDurationMs ?? item?.confirmationLatencyMs)
    .filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  const percentile = (values, p) => values.length
    ? Number(values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)].toFixed(2)) : null;
  const monitorResults = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
  const unresolved = Number.isInteger(pendingReconciliation?.unresolved)
    ? pendingReconciliation.unresolved : null;
  const failed = results.filter(item => /FAILED/.test(String(item?.status || item?.execution || ""))).length;
  const blockers = [];
  if (ambiguous || (unresolved || 0) > 0) blockers.push("AMBIGUOUS_OR_UNRESOLVED_ORDER_STATE");
  if (duplicateSignatures.length) blockers.push("DUPLICATE_TRANSACTION_SIGNATURE_REPORTED");
  if (monitorResults.some(item => ["SELL_OUTCOME_UNKNOWN_HOLD", "SELL_CONFIRMED_FAILED",
    "SELL_RETRY_EXHAUSTED", "HELD_NO_RETRY"].includes(item?.execution))) {
    blockers.push("POSITION_EXIT_REQUIRES_RECONCILIATION");
  }
  return {
    status: blockers.length ? "RECONCILIATION_REQUIRED" :
      attempted ? "EXECUTION_ACTIVITY_MEASURED" : "NO_EXECUTION_ACTIVITY",
    resultCount: results.length, attempted, confirmed, failed, ambiguous,
    unresolvedPendingOrders: unresolved, duplicateSignatures,
    measuredSlippageSamples: slippage.length,
    averageSlippagePercent: slippage.length
      ? Number((slippage.reduce((sum, value) => sum + value, 0) / slippage.length).toFixed(4)) : null,
    p95SlippagePercent: percentile([...slippage].sort((a, b) => a - b), 0.95),
    measuredLatencySamples: latency.length,
    medianLatencyMs: percentile(latency, 0.5),
    p95LatencyMs: percentile(latency, 0.95),
    blockers,
    automaticResubmission: false,
    policy: "OBSERVED_EXECUTION_RESULTS_ONLY; MISSING_TELEMETRY_IS_NOT_ZERO; UNCERTAIN_TRANSACTIONS_ARE_NEVER_AUTO_RESUBMITTED"
  };
}

function buildPerformanceIntelligence({ scan = {}, preflight = {}, positionMonitoring = null,
  liveExecution = {}, state = null, pendingReconciliation = null } = {}) {
  const trades = Array.isArray(state?.recentClosedTrades) ? state.recentClosedTrades :
    Array.isArray(state?.closedTrades) ? state.closedTrades : [];
  const existing = scan.nextLevelIntelligence?.optimizationResearch || {};
  return {
    entryFailureDiagnosis: diagnoseEntryFailures({ scan, preflight, liveExecution }),
    positionHealth: buildPositionHealthReport(positionMonitoring),
    profitProtection: buildProfitProtectionReport(positionMonitoring),
    tradePerformance: analyzeClosedTradePerformance(trades),
    chronologicalHoldoutLearning: evaluateStrategyEvidence(trades),
    predictionCalibration: evaluatePredictionCalibration(trades),
    executionReliability: assessExecutionHealth({ pendingReconciliation, positionMonitoring }),
    executionRecoveryDiagnostics: buildExecutionRecoveryDiagnostics({ pendingReconciliation, positionMonitoring, liveExecution }),
    executionAssurance: buildExecutionAssuranceReport({ liveExecution, pendingReconciliation, positionMonitoring }),
    portfolioRiskSnapshot: buildPortfolioRiskSnapshot({
      positions: state?.openPositions && typeof state.openPositions === "object"
        ? Object.values(state.openPositions) : [],
      correlationPairs: Array.isArray(scan.correlationPairs) ? scan.correlationPairs : []
    }),
    missedOpportunityReview: analyzeMissedOpportunities(
      Array.isArray(scan.missedOpportunityObservations) ? scan.missedOpportunityObservations : []),
    strategyTestingLab: buildStrategyResearch(trades, existing),
    policy: "ALL_FIVE_UPGRADES_ARE_OBSERVATIONAL_OR_RESEARCH_ONLY; NO_NEW_ENTRY_PERMISSION; NO_BUDGET_OR_RISK_LIMIT_CHANGE"
  };
}

module.exports = {
  MIN_SIGNAL_SAMPLE,
  analyzeClosedTradePerformance,
  scorePositionHealth,
  buildPositionHealthReport,
  diagnoseEntryFailures,
  buildProfitProtectionReport,
  buildStrategyResearch,
  evaluatePredictionCalibration,
  buildExecutionAssuranceReport,
  buildPerformanceIntelligence
};
