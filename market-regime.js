"use strict";

const MIN_SAMPLE_SIZE = 20;
const RISK_OFF = Object.freeze({
  medianOneHourChangeAtOrBelow: -5,
  medianSixHourChangeAtOrBelow: -8,
  negativeOneHourBreadthAtLeast: 0.65,
  negativeSixHourBreadthAtLeast: 0.60,
  medianBuyRatioAtOrBelow: 0.48
});

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function finiteMetric(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function getRegimeRankingPenalty(token, regime) {
  if (!token || typeof token !== "object" || !regime || regime.status !== "MIXED") return 0;
  const liquidity = finiteMetric(token.liquidity) ? token.liquidity : 0;
  const turnover = finiteMetric(token.volumeLiquidityRatio) ? token.volumeLiquidityRatio : 0;
  const buyRatio = finiteMetric(token.buyRatio24h) ? token.buyRatio24h : 0;
  return Math.min(6,
    (liquidity < 100_000 ? 2 : 0) +
    (turnover > 8 ? 2 : 0) +
    (buyRatio < 0.55 ? 2 : 0));
}

function analyzeMarketRegime(tokens, { minimumSampleSize = MIN_SAMPLE_SIZE } = {}) {
  if (!Array.isArray(tokens) || !Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) {
    throw new Error("MARKET_REGIME_INPUT_INVALID");
  }

  const eligible = tokens.filter(token => token?.eligible === true);
  const observations = eligible.map(token => ({
    oneHour: token.priceChanges?.oneHour,
    sixHours: token.priceChanges?.sixHours,
    buyRatio: token.buyRatio24h
  }));
  const valid = observations.filter(item =>
    finiteMetric(item.oneHour) && finiteMetric(item.sixHours) &&
    finiteMetric(item.buyRatio) && item.buyRatio >= 0 && item.buyRatio <= 1
  );
  const sampleSize = valid.length;
  const coverage = eligible.length ? sampleSize / eligible.length : 0;

  const metrics = {
    eligibleCandidates: eligible.length,
    sampleSize,
    sampleCoverage: Number(coverage.toFixed(3)),
    medianOneHourChangePercent: median(valid.map(item => item.oneHour)),
    medianSixHourChangePercent: median(valid.map(item => item.sixHours)),
    medianBuyRatio24h: median(valid.map(item => item.buyRatio)),
    negativeOneHourBreadth: sampleSize
      ? Number((valid.filter(item => item.oneHour < 0).length / sampleSize).toFixed(3)) : null,
    negativeSixHourBreadth: sampleSize
      ? Number((valid.filter(item => item.sixHours < 0).length / sampleSize).toFixed(3)) : null
  };

  if (sampleSize < minimumSampleSize || coverage < 0.8) {
    return {
      status: "UNKNOWN",
      entryAllowed: true,
      gateApplied: false,
      reason: sampleSize < minimumSampleSize
        ? "INSUFFICIENT_CROSS_SECTIONAL_SAMPLE"
        : "INSUFFICIENT_MARKET_DATA_COVERAGE",
      ...metrics
    };
  }

  const riskOff =
    metrics.medianOneHourChangePercent <= RISK_OFF.medianOneHourChangeAtOrBelow &&
    metrics.medianSixHourChangePercent <= RISK_OFF.medianSixHourChangeAtOrBelow &&
    metrics.negativeOneHourBreadth >= RISK_OFF.negativeOneHourBreadthAtLeast &&
    metrics.negativeSixHourBreadth >= RISK_OFF.negativeSixHourBreadthAtLeast &&
    metrics.medianBuyRatio24h <= RISK_OFF.medianBuyRatioAtOrBelow;

  const constructive =
    metrics.medianOneHourChangePercent > 0 &&
    metrics.medianSixHourChangePercent > 0 &&
    metrics.negativeOneHourBreadth < 0.45 &&
    metrics.negativeSixHourBreadth < 0.45 &&
    metrics.medianBuyRatio24h >= 0.52;

  return {
    status: riskOff ? "RISK_OFF" : constructive ? "CONSTRUCTIVE" : "MIXED",
    entryAllowed: !riskOff,
    gateApplied: riskOff,
    reason: riskOff ? "BROAD_CANDIDATE_UNIVERSE_WEAKNESS" : null,
    ...metrics
  };
}

module.exports = { analyzeMarketRegime, getRegimeRankingPenalty, MIN_SAMPLE_SIZE, RISK_OFF };
