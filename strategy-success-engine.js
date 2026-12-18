"use strict";

const STRATEGY_LABELS = Object.freeze([
  "DIP_RECOVERY",
  "EARLY_ENTRY",
  "CONTROLLED_MOMENTUM",
  "STANDARD_SELECTION"
]);
const MIN_STRATEGY_SAMPLES = 20;
const PRIOR_SAMPLE_WEIGHT = 30;
const MAX_RANKING_ADJUSTMENT = 4;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeEntryStrategy(value) {
  return typeof value === "string" && STRATEGY_LABELS.includes(value) ? value : null;
}

function classifyEntryStrategy(candidate = {}) {
  const explicit = normalizeEntryStrategy(candidate.entryStrategy);
  if (explicit) return explicit;

  const dipSignal = candidate.dipRunnerIntelligence?.signal ??
    candidate.dipRunner?.signal ?? candidate.dipRunnerSignal;
  if (typeof dipSignal === "string" && dipSignal.includes("DIP_RECOVERY")) {
    return "DIP_RECOVERY";
  }
  if (candidate.earlyEntry?.eligible === true) return "EARLY_ENTRY";

  const fiveMinute = finite(candidate.priceChanges?.fiveMinutes);
  const oneHour = finite(candidate.priceChanges?.oneHour);
  if (fiveMinute !== null && oneHour !== null &&
      fiveMinute >= 0 && fiveMinute <= 4 && oneHour > 0) {
    return "CONTROLLED_MOMENTUM";
  }
  return "STANDARD_SELECTION";
}

function buildStrategySuccessProfile(closedTrades = [], {
  minimumSamples = MIN_STRATEGY_SAMPLES,
  priorSampleWeight = PRIOR_SAMPLE_WEIGHT
} = {}) {
  if (!Array.isArray(closedTrades) || !Number.isInteger(minimumSamples) || minimumSamples < 1 ||
      !Number.isFinite(priorSampleWeight) || priorSampleWeight < 0) {
    throw new Error("STRATEGY_SUCCESS_INPUT_INVALID");
  }

  const groups = new Map(STRATEGY_LABELS.map(label => [label, []]));
  let excluded = 0;
  for (const trade of closedTrades) {
    const strategy = normalizeEntryStrategy(trade?.entryStrategy);
    if (!trade || typeof trade.orderId !== "string" || !trade.orderId.trim() ||
        strategy === null || finite(trade.costUsd) === null || trade.costUsd <= 0 ||
        finite(trade.realizedPnlUsd) === null) {
      excluded += 1;
      continue;
    }
    groups.get(strategy).push(trade);
  }

  const strategies = STRATEGY_LABELS.map(strategy => {
    const samples = groups.get(strategy);
    // Bound diagnostic returns so an extreme but finite ledger value cannot dominate feedback.
    const returns = samples.map(trade => clamp((trade.realizedPnlUsd / trade.costUsd) * 100, -1000, 1000));
    const wins = samples.filter(trade => trade.realizedPnlUsd > 0.000001).length;
    const losses = samples.filter(trade => trade.realizedPnlUsd < -0.000001).length;
    const flats = samples.length - wins - losses;
    const winRate = samples.length ? wins / samples.length : null;
    const averageReturnPercent = returns.length
      ? returns.reduce((sum, value) => sum + value, 0) / returns.length : null;
    const sufficientlySampled = samples.length >= minimumSamples;
    const outcomeDiversityReady = wins >= 3 && losses >= 3;
    const confidence = samples.length / (samples.length + priorSampleWeight);
    const rawAdjustment = sufficientlySampled && outcomeDiversityReady
      ? averageReturnPercent * 0.25 + ((winRate ?? 0.5) - 0.5) * 8
      : 0;
    const scoreAdjustment = sufficientlySampled && outcomeDiversityReady
      ? Number((Math.max(-MAX_RANKING_ADJUSTMENT,
        Math.min(MAX_RANKING_ADJUSTMENT, rawAdjustment * confidence))).toFixed(2))
      : 0;
    return {
      strategy,
      sampleSize: samples.length,
      wins,
      losses,
      flats,
      winRate: winRate === null ? null : Number(winRate.toFixed(4)),
      averageReturnPercent: averageReturnPercent === null ? null : Number(averageReturnPercent.toFixed(4)),
      expectancyUsdPerTrade: samples.length
        ? Number((samples.reduce((sum, trade) => sum + trade.realizedPnlUsd / samples.length, 0)).toFixed(6))
        : null,
      confidence: Number(confidence.toFixed(4)),
      scoreAdjustment,
      status: !sufficientlySampled ? "COLLECTING_CONFIRMED_OUTCOMES" :
        !outcomeDiversityReady ? "INSUFFICIENT_OUTCOME_DIVERSITY" : "SUCCESS_PROFILE_ACTIVE"
    };
  });

  return {
    status: strategies.some(item => item.status === "SUCCESS_PROFILE_ACTIVE")
      ? "CONFIRMED_STRATEGY_FEEDBACK_ACTIVE"
      : "COLLECTING_CONFIRMED_STRATEGY_OUTCOMES",
    confirmedClosedTradeSamples: strategies.reduce((sum, item) => sum + item.sampleSize, 0),
    excludedUnverifiedOrUnattributedSamples: excluded,
    minimumSamples,
    priorSampleWeight,
    maxRankingAdjustment: MAX_RANKING_ADJUSTMENT,
    strategies,
    policy: "CONFIRMED_REALIZED_CLOSED_TRADES_ONLY; MINIMUM_SAMPLE_AND_WIN_LOSS_DIVERSITY_REQUIRED; SHRUNK_BOUNDED_RANKING_ADJUSTMENT; NEVER_CHANGES_ELIGIBILITY_OR_RISK_LIMITS"
  };
}

function scoreCandidateStrategy(candidate, profile) {
  const strategy = classifyEntryStrategy(candidate);
  const row = Array.isArray(profile?.strategies)
    ? profile.strategies.find(item => item?.strategy === strategy) : null;
  return {
    strategy,
    scoreAdjustment: row?.status === "SUCCESS_PROFILE_ACTIVE" &&
      Number.isFinite(row.scoreAdjustment) ? row.scoreAdjustment : 0,
    profileStatus: row?.status || "NO_CONFIRMED_STRATEGY_HISTORY",
    sampleSize: Number.isInteger(row?.sampleSize) ? row.sampleSize : 0,
    confidence: Number.isFinite(row?.confidence) ? row.confidence : 0
  };
}

module.exports = {
  STRATEGY_LABELS,
  MIN_STRATEGY_SAMPLES,
  MAX_RANKING_ADJUSTMENT,
  normalizeEntryStrategy,
  classifyEntryStrategy,
  buildStrategySuccessProfile,
  scoreCandidateStrategy
};
