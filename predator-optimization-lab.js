"use strict";

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
function verifiedTrades(rows) {
  if (!Array.isArray(rows)) throw new Error("OPTIMIZATION_LAB_TRADES_INVALID");
  const seen = new Set();
  return rows.filter(row => row && typeof row.orderId === "string" && row.orderId.trim() &&
    !seen.has(row.orderId) && (seen.add(row.orderId), true) &&
    finite(row.costUsd) !== null && row.costUsd > 0 &&
    finite(row.realizedPnlUsd) !== null);
}
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)].toFixed(4));
}

/**
 * Paired counterfactual replay. Requires all three observed prices on the same
 * closed trade; it never invents missing delayed-entry or exit marks.
 */
function optimizeEntryTiming(trades = [], minimumSamples = 20) {
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("ENTRY_TIMING_OPTIMIZER_INPUT_INVALID");
  }
  const rows = verifiedTrades(trades).filter(row =>
    finite(row.signalPriceUsd) > 0 && finite(row.confirmationPriceUsd) > 0 &&
    finite(row.exitPriceUsd) > 0);
  const immediate = rows.map(row => (row.exitPriceUsd / row.signalPriceUsd - 1) * 100);
  const confirmed = rows.map(row => (row.exitPriceUsd / row.confirmationPriceUsd - 1) * 100);
  const average = values => values.length
    ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4)) : null;
  const immediateMean = average(immediate), confirmedMean = average(confirmed);
  const delta = rows.length ? Number((confirmedMean - immediateMean).toFixed(4)) : null;
  return {
    status: rows.length >= minimumSamples ? "COUNTERFACTUAL_SAMPLE_VALIDATED" :
      rows.length ? "COLLECTING_COUNTERFACTUAL_SAMPLES" : "WAITING_FOR_PRICE_PATH_EVIDENCE",
    sampleCount: rows.length, minimumSamples,
    immediateEntryExpectancyPercent: immediateMean,
    confirmedEntryExpectancyPercent: confirmedMean,
    confirmedMinusImmediatePercent: delta,
    preferredTiming: rows.length < minimumSamples ? "UNDECIDED" :
      delta > 0.25 ? "CONFIRMED_ENTRY" : delta < -0.25 ? "IMMEDIATE_ENTRY" : "NO_MATERIAL_DIFFERENCE",
    policy: "PAIRED_HISTORICAL_COUNTERFACTUAL_ONLY; DOES_NOT_CHANGE_LIVE_ENTRY_TIMING"
  };
}

/** Historical strategy tournament; no automatic promotion into live execution. */
function runStrategyTournament(trades = [], minimumSamples = 20) {
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("STRATEGY_TOURNAMENT_INPUT_INVALID");
  }
  const valid = verifiedTrades(trades);
  const groups = new Map();
  for (const row of valid) {
    const strategy = typeof row.entryStrategy === "string" && row.entryStrategy.trim()
      ? row.entryStrategy.trim().slice(0, 48) : "UNCLASSIFIED";
    const list = groups.get(strategy) || [];
    list.push(row); groups.set(strategy, list);
  }
  const strategies = [...groups].map(([strategy, rows]) => {
    const returns = rows.map(row => row.realizedPnlUsd / row.costUsd * 100);
    const wins = rows.filter(row => row.realizedPnlUsd > 0);
    const losses = rows.filter(row => row.realizedPnlUsd < 0);
    const grossProfit = wins.reduce((sum, row) => sum + row.realizedPnlUsd, 0);
    const grossLoss = Math.abs(losses.reduce((sum, row) => sum + row.realizedPnlUsd, 0));
    const expectancy = returns.reduce((sum, value) => sum + value, 0) / rows.length;
    return {
      strategy, sampleCount: rows.length,
      winRate: Number((wins.length / rows.length).toFixed(4)),
      netPnlUsd: Number(rows.reduce((sum, row) => sum + row.realizedPnlUsd, 0).toFixed(6)),
      expectancyPercent: Number(expectancy.toFixed(4)),
      profitFactor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(4)) :
        grossProfit > 0 ? null : 0,
      validated: rows.length >= minimumSamples
    };
  }).sort((a, b) => b.expectancyPercent - a.expectancyPercent || b.netPnlUsd - a.netPnlUsd);
  const qualified = strategies.filter(row => row.validated && row.expectancyPercent > 0);
  return {
    status: qualified.length ? "VALIDATED_STRATEGIES_AVAILABLE" :
      strategies.length ? "NO_STRATEGY_MEETS_PROMOTION_EVIDENCE" : "WAITING_FOR_STRATEGY_LABELS",
    minimumSamples, strategies,
    researchLeader: qualified[0]?.strategy || null,
    promotionPolicy: "RESEARCH_ONLY; NO_AUTOMATIC_LIVE_STRATEGY_PROMOTION_OR_WEIGHT_CHANGE"
  };
}

/** Execution-quality telemetry from reported live results; signatures are never emitted. */
function analyzeExecutionQuality(execution = {}) {
  const results = Array.isArray(execution?.results) ? execution.results.filter(Boolean) : [];
  const confirmed = results.filter(row => row.status === "SWAP_V2_BUY_CONFIRMED" ||
    row.status === "SWAP_V2_SELL_CONFIRMED");
  const slippage = confirmed.map(row => row.executionSlippagePercent)
    .filter(value => finite(value) !== null && value >= 0);
  const quoteLatency = results.map(row => row.quoteTelemetry?.durationMs)
    .filter(value => finite(value) !== null && value >= 0);
  const executeLatency = results.map(row => row.executionTelemetry?.durationMs)
    .filter(value => finite(value) !== null && value >= 0);
  const failures = results.filter(row => /FAILED|UNKNOWN|AMBIGUOUS/.test(String(row.status || "")));
  const average = values => values.length
    ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4)) : null;
  return {
    status: results.length ? "OBSERVED" : "NO_EXECUTION_RESULTS",
    resultCount: results.length, confirmedCount: confirmed.length,
    failedOrAmbiguousCount: failures.length,
    slippage: { samples: slippage.length, averagePercent: average(slippage),
      p95Percent: percentile(slippage, 0.95), worstPercent: slippage.length ? Math.max(...slippage) : null },
    quoteLatency: { samples: quoteLatency.length, averageMs: average(quoteLatency),
      p95Ms: percentile(quoteLatency, 0.95) },
    executeLatency: { samples: executeLatency.length, averageMs: average(executeLatency),
      p95Ms: percentile(executeLatency, 0.95) },
    failurePhases: failures.reduce((out, row) => {
      const key = typeof row.phase === "string" ? row.phase.slice(0, 48) : "UNKNOWN_PHASE";
      out[key] = (out[key] || 0) + 1; return out;
    }, {}),
    policy: "OBSERVABILITY_ONLY; NO_RETRIES_OR_EXECUTION_ROUTE_CHANGES"
  };
}

module.exports = { optimizeEntryTiming, runStrategyTournament, analyzeExecutionQuality };
