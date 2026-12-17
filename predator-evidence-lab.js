"use strict";

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;

function validRealTrades(trades) {
  if (!Array.isArray(trades)) throw new Error("EVIDENCE_LAB_TRADES_INVALID");
  const seen = new Set();
  return trades.filter(row => row && typeof row.orderId === "string" &&
    row.orderId.trim() && !seen.has(row.orderId) && (seen.add(row.orderId), true) &&
    finite(row.costUsd) !== null && row.costUsd > 0 &&
    finite(row.realizedPnlUsd) !== null);
}

function summarize(rows, pnlOf, returnOf, minimumSamples) {
  const pnl = rows.map(pnlOf).filter(Number.isFinite);
  const returns = rows.map(returnOf).filter(Number.isFinite);
  let equity = 0, peak = 0, maxDrawdown = 0;
  for (const value of pnl) {
    equity += value;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  const wins = returns.filter(value => value > 0).length;
  return {
    sampleCount: rows.length,
    wins,
    losses: returns.length - wins,
    winRate: returns.length ? Number((wins / returns.length).toFixed(4)) : null,
    netPnlUsd: Number(pnl.reduce((a, b) => a + b, 0).toFixed(6)),
    expectancyPercent: returns.length
      ? Number((returns.reduce((a, b) => a + b, 0) / returns.length).toFixed(4)) : null,
    maxDrawdownUsd: Number(maxDrawdown.toFixed(6)),
    validated: rows.length >= minimumSamples
  };
}

/**
 * Cohort-level comparison, not paired trade attribution: live and shadow
 * observations may represent different opportunities and market timestamps.
 */
function compareLiveAndShadow(liveTrades = [], shadowClosed = [], minimumSamples = 20) {
  if (!Array.isArray(shadowClosed) || !Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("LIVE_SHADOW_COMPARISON_INPUT_INVALID");
  }
  const live = validRealTrades(liveTrades);
  const shadow = shadowClosed.filter(row => row &&
    typeof row.shadowId === "string" && row.shadowId &&
    finite(row.notionalUsd) !== null && row.notionalUsd > 0 &&
    finite(row.grossPnlUsd) !== null && finite(row.realizedReturnPercent) !== null);
  return {
    status: live.length >= minimumSamples && shadow.length >= minimumSamples
      ? "BOTH_COHORTS_VALIDATED"
      : "INSUFFICIENT_SAMPLE_SIZE",
    minimumSamples,
    live: summarize(live, row => row.realizedPnlUsd,
      row => row.realizedPnlUsd / row.costUsd * 100, minimumSamples),
    shadow: summarize(shadow, row => row.grossPnlUsd,
      row => row.realizedReturnPercent, minimumSamples),
    comparisonPolicy: "UNPAIRED_COHORTS; SHADOW_GROSS_EXCLUDES_REAL_EXECUTION_FEES_AND_SLIPPAGE; NOT_CAUSAL"
  };
}

/** Detects directional false positives from confirmed closed ledger outcomes. */
function detectFalsePositiveSignals(trades = [], minimumSamples = 20) {
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("FALSE_POSITIVE_INPUT_INVALID");
  }
  const valid = validRealTrades(trades).filter(row =>
    finite(row.learningPrediction) !== null &&
    row.learningPrediction >= -1 && row.learningPrediction <= 1);
  const groups = new Map();
  for (const row of valid) {
    const direction = row.learningPrediction >= 0.1 ? "BULLISH" :
      row.learningPrediction <= -0.1 ? "BEARISH" : "NEUTRAL";
    const confidence = finite(row.learningConfidence);
    const confidenceBand = confidence === null ? "UNKNOWN" :
      confidence >= 0.7 ? "HIGH" : confidence >= 0.4 ? "MEDIUM" : "LOW";
    const key = direction + "_" + confidenceBand;
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  const buckets = [...groups].map(([label, rows]) => {
    const directional = label.startsWith("BULLISH") ? rows.filter(row => row.learningPrediction >= 0.1) :
      label.startsWith("BEARISH") ? rows.filter(row => row.learningPrediction <= -0.1) : [];
    const falsePositives = directional.filter(row =>
      label.startsWith("BULLISH") ? row.realizedPnlUsd <= 0 : row.realizedPnlUsd >= 0);
    return {
      label, sampleCount: rows.length, directionalSampleCount: directional.length,
      falsePositiveCount: falsePositives.length,
      falsePositiveRate: directional.length
        ? Number((falsePositives.length / directional.length).toFixed(4)) : null,
      validated: rows.length >= minimumSamples && directional.length >= minimumSamples
    };
  }).sort((a, b) => b.sampleCount - a.sampleCount);
  return {
    status: valid.length ? "ANALYZED" : "WAITING_FOR_CONFIRMED_PREDICTION_OUTCOMES",
    confirmedTradeCount: valid.length,
    minimumSamples,
    buckets,
    policy: "DIAGNOSTIC_ONLY; DOES_NOT_SUPPRESS_SIGNALS_OR_CHANGE_MODEL_WEIGHTS"
  };
}

/** Measures each entry regime independently; unknown regimes remain explicit. */
function analyzeRegimePerformance(trades = [], minimumSamples = 20) {
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("REGIME_PERFORMANCE_INPUT_INVALID");
  }
  const valid = validRealTrades(trades);
  const groups = new Map();
  for (const row of valid) {
    const regime = typeof row.entryRegime === "string" && row.entryRegime.trim()
      ? row.entryRegime.trim().slice(0, 40) : "UNKNOWN";
    const list = groups.get(regime) || [];
    list.push(row);
    groups.set(regime, list);
  }
  const regimes = [...groups].map(([regime, rows]) => ({
    regime,
    ...summarize(rows, row => row.realizedPnlUsd,
      row => row.realizedPnlUsd / row.costUsd * 100, minimumSamples)
  })).sort((a, b) => b.sampleCount - a.sampleCount);
  return {
    status: regimes.length ? "ANALYZED" : "WAITING_FOR_CONFIRMED_CLOSED_TRADES",
    confirmedTradeCount: valid.length,
    minimumSamples,
    regimes,
    policy: "DESCRIPTIVE_ONLY; NO_REGIME_SPECIFIC_ENTRY_OR_RISK_CHANGES"
  };
}

module.exports = { compareLiveAndShadow, detectFalsePositiveSignals, analyzeRegimePerformance };
