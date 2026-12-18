"use strict";

const { evaluateFalseBreakout, evaluateEntryTiming, evaluateMomentumAcceleration } = require("./trade-intelligence");
const { evaluateMarketRadar } = require("./predator-gadgets");
const { evaluateEarlyEntry } = require("./early-entry");
const { evaluateDipRunnerIntelligence } = require("./dip-runner-intelligence");
const { evaluateOpportunityIntelligence, evaluateExecutionQuality } = require("./opportunity-intelligence");

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const logScale = (value, floor, ceiling) =>
  clamp(Math.log10(Math.max(1, n(value)) / floor) / Math.log10(ceiling / floor), 0, 1);

function scoreCandidate(token) {
  const activity = token.activity || {};
  const oneHour = activity.oneHour || {};
  const sixHours = activity.sixHours || {};
  const liquidity = Math.max(0, n(token.liquidity));
  const volume = Math.max(0, n(token.volume24h));
  const transactions = Math.max(0, n(token.transactions24h));
  const dailyBuy = n(token.buyRatio24h);
  const hourlyBuy = n(oneHour.buyRatio);
  const sixHourBuy = n(sixHours.buyRatio);
  const m5 = n(token.priceChanges?.fiveMinutes);
  const h1 = n(token.priceChanges?.oneHour);
  const h6 = n(token.priceChanges?.sixHours);
  const turnover = n(token.volumeLiquidityRatio) || (liquidity > 0 ? volume / liquidity : 0);

  const liquidityScore = logScale(liquidity, 10_000, 1_000_000) * 16;
  const volumeScore = logScale(volume, 1_000_000, 100_000_000) * 10;
  const activityScore = logScale(transactions, 50, 10_000) * 10;
  const dailyPressureScore = clamp(10 - Math.abs(dailyBuy - 0.62) * 35, 0, 10);
  const hourlyPressureScore = clamp(8 - Math.abs(hourlyBuy - 0.60) * 30, 0, 8);
  const sixHourPressureScore = clamp(8 - Math.abs(sixHourBuy - 0.57) * 28, 0, 8);
  const shortMomentumScore = clamp(5 + m5 * 0.35, 0, 8);
  const hourlyMomentumScore = clamp(5 + h1 * 0.12, 0, 8);
  const trendAlignmentScore = (m5 >= 0 && h1 >= 0 ? 4 : 0) +
    (h1 >= 0 && h6 >= 0 ? 4 : 0);
  const turnoverScore = turnover >= 0.5 && turnover <= 8 ? 8 :
    turnover >= 0.25 && turnover <= 12 ? 5 :
    turnover > 12 && turnover <= 20 ? 2 : 0;
  const pairQualityScore = clamp(n(token.pairQuality) / 100, 0, 1) * 8;
  const acceleration = token.marketAcceleration || {};
  const volumeAccelerationScore = acceleration.volumeGrowthPercent === null || acceleration.volumeGrowthPercent === undefined
    ? 0 : clamp(n(acceleration.volumeGrowthPercent) / 50, -1, 1) * 4;
  const transactionAccelerationScore = acceleration.transactionGrowthPercent === null || acceleration.transactionGrowthPercent === undefined
    ? 0 : clamp(n(acceleration.transactionGrowthPercent) / 50, -1, 1) * 4;
  const liquidityAccelerationScore = acceleration.liquidityGrowthPercent === null || acceleration.liquidityGrowthPercent === undefined
    ? 0 : clamp(n(acceleration.liquidityGrowthPercent) / 25, -1, 1) * 4;
  const momentumSignals = [
    m5 > 0,
    h1 > 0,
    Number.isFinite(acceleration.volumeGrowthPercent) && acceleration.volumeGrowthPercent > 0,
    Number.isFinite(acceleration.transactionGrowthPercent) && acceleration.transactionGrowthPercent > 0,
    Number.isFinite(acceleration.liquidityGrowthPercent) && acceleration.liquidityGrowthPercent > 0
  ].filter(Boolean).length;
  const momentumConfirmationScore = momentumSignals >= 3 ? 6 :
    momentumSignals === 2 ? 3 : momentumSignals === 1 ? 0 : -3;

  const downsidePenalty = (m5 < -5 ? 7 : 0) + (h1 < -12 ? 7 : 0) +
    (h6 < -20 ? 4 : 0);
  const chasePenalty = (m5 > 8 ? 4 : 0) + (m5 > 12 ? 5 : 0) +
    (h1 > 30 ? 4 : 0) + (h1 > 40 ? 6 : 0) +
    (h6 > 60 ? 4 : 0) + (h6 > 100 ? 3 : 0);
  const sellPressurePenalty = (n(oneHour.transactions) >= 20 && hourlyBuy < 0.45 ? 6 : 0) +
    (n(sixHours.transactions) >= 50 && sixHourBuy < 0.45 ? 5 : 0) +
    (dailyBuy < 0.45 ? 5 : 0);
  const turnoverPenalty = turnover > 20 ? 8 : turnover > 12 ? 4 : 0;
  const trendConflictPenalty = m5 > 5 && h1 < -5 ? 6 :
    m5 < -5 && h1 > 15 ? 3 : 0;
  const activityQualityPenalty = clamp(n(token.activityQuality?.penalty), 0, 10);
  const falseBreakout = evaluateFalseBreakout(token);
  const entryTiming = evaluateEntryTiming(token);
  const momentumAcceleration = evaluateMomentumAcceleration(token);
  const earlyEntry = token.earlyEntry || evaluateEarlyEntry(token);
  const earlyEntryScore = earlyEntry.eligible ? earlyEntry.score : 0;
  const dipRunner = token.dipRunnerIntelligence || evaluateDipRunnerIntelligence(token);
  // Prefer a verified dip recovery over an already-moving runner; neither signal
  // bypasses eligibility, security, liquidity, quote, or portfolio checks.
  const dipRecoveryScore = dipRunner.signal === "DIP_RECOVERY_AND_EARLY_RUNNER" ||
    dipRunner.signal === "DIP_RECOVERY_WATCH" ? 8 :
    dipRunner.signal === "EARLY_RUNNER_WATCH" ? 6 : 0;
  const marketRadar = evaluateMarketRadar(token);
  const opportunityIntelligence = token.opportunityIntelligence || evaluateOpportunityIntelligence(token);
  const executionQuality = evaluateExecutionQuality(token.executionSamples || []);
  const liquidityTrapPenalty = clamp(n(token.liquidityTrap?.penalty), 0, 12);
  const providerPriceRankingPenalty = clamp(n(token.providerPriceRankingPenalty), 0, 10);
  const liquidityDurabilityPenalty = acceleration.liquidityGrowthPercent === null ||
    acceleration.liquidityGrowthPercent === undefined ? 0 :
    acceleration.liquidityGrowthPercent <= -15 ? 5 : 0;

  const components = {
    liquidity: liquidityScore,
    volume: volumeScore,
    activity: activityScore,
    dailyBuyPressure: dailyPressureScore,
    oneHourBuyPressure: hourlyPressureScore,
    sixHourBuyPressure: sixHourPressureScore,
    fiveMinuteMomentum: shortMomentumScore,
    oneHourMomentum: hourlyMomentumScore,
    trendAlignment: trendAlignmentScore,
    turnoverQuality: turnoverScore,
    pairQuality: pairQualityScore,
    earlyEntryScore,
    dipRecoveryScore,
    dipEntrySignal: dipRunner.signal || "NO_SIGNAL",
    volumeAcceleration: volumeAccelerationScore,
    transactionAcceleration: transactionAccelerationScore,
    liquidityAcceleration: liquidityAccelerationScore,
    momentumSignals,
    momentumConfirmation: momentumConfirmationScore,
    momentumAccelerationBonus: momentumAcceleration.score,
    momentumAccelerationStatus: momentumAcceleration.status,
    momentumAccelerationSignals: momentumAcceleration.signals,
    downsidePenalty,
    chasePenalty,
    sellPressurePenalty,
    turnoverPenalty,
    trendConflictPenalty,
    activityQualityPenalty,
    liquidityDurabilityPenalty,
    liquidityTrapPenalty,
    providerPriceRankingPenalty,
    liquidityTrapStatus: token.liquidityTrap?.status || "UNKNOWN",
    liquidityTrapFlags: Array.isArray(token.liquidityTrap?.flags) ? token.liquidityTrap.flags : [],
    falseBreakoutPenalty: falseBreakout.penalty,
    falseBreakoutStatus: falseBreakout.status,
    falseBreakoutFlags: falseBreakout.flags,
    entryTimingPenalty: entryTiming.penalty,
    entryTimingStatus: entryTiming.status,
    largestObservedMovePercent: entryTiming.largestObservedMovePercent,
    marketRadarStatus: marketRadar.status,
    marketRadarSignals: marketRadar.signals,
    marketRadarAdjustment: marketRadar.rankAdjustment,
    opportunityIntelligenceStatus: opportunityIntelligence.status,
    opportunityIntelligenceAdjustment: opportunityIntelligence.scoreAdjustment,
    accumulationStatus: opportunityIntelligence.accumulation.status,
    accumulationSignals: opportunityIntelligence.accumulation.signals,
    walletFlowStatus: opportunityIntelligence.walletFlow.status,
    walletFlowSignals: opportunityIntelligence.walletFlow.signals,
    opportunityEconomics: opportunityIntelligence.economics,
    executionQualityStatus: executionQuality.status,
    executionQualityAdjustment: executionQuality.scoreAdjustment
  };
  const positive = liquidityScore + volumeScore + activityScore + dailyPressureScore +
    hourlyPressureScore + sixHourPressureScore + shortMomentumScore +
    hourlyMomentumScore + trendAlignmentScore + turnoverScore + pairQualityScore +
    volumeAccelerationScore + transactionAccelerationScore + liquidityAccelerationScore +
    momentumConfirmationScore + momentumAcceleration.score + earlyEntryScore + dipRecoveryScore + marketRadar.rankAdjustment + opportunityIntelligence.scoreAdjustment + executionQuality.scoreAdjustment;
  const penalties = downsidePenalty + chasePenalty + sellPressurePenalty +
    turnoverPenalty + trendConflictPenalty + activityQualityPenalty + liquidityDurabilityPenalty + liquidityTrapPenalty +
    providerPriceRankingPenalty + falseBreakout.penalty + entryTiming.penalty;
  return { ...components, volumeQualityPenalty: turnoverPenalty, intradaySellPressurePenalty: sellPressurePenalty, total: Math.round(clamp(positive - penalties, 0, 100)) };
}

function scorePairForSelection(pair, preferredQuoteTokens = []) {
  const liquidity = n(pair?.liquidity?.usd);
  const volume = n(pair?.volume?.h24);
  const tx = pair?.txns || {};
  const h24 = tx.h24 || {};
  const h1 = tx.h1 || {};
  const h6 = tx.h6 || {};
  const buys = n(h24.buys);
  const sells = n(h24.sells);
  const count = buys + sells;
  const buyRatio = count ? buys / count : 0;
  const h1Count = n(h1.buys) + n(h1.sells);
  const h1Ratio = h1Count ? n(h1.buys) / h1Count : 0;
  const h6Count = n(h6.buys) + n(h6.sells);
  const h6Ratio = h6Count ? n(h6.buys) / h6Count : 0;
  const turnover = liquidity > 0 ? volume / liquidity : 0;
  const quoteBonus = preferredQuoteTokens.includes(pair?.quoteToken?.address) ? 4 : 0;
  const depth = logScale(liquidity, 10_000, 1_000_000) * 35;
  const turnoverScore = logScale(volume, 100_000, 50_000_000) * 20;
  const activity = logScale(count, 25, 5_000) * 15;
  const pressure = clamp(15 - Math.abs(buyRatio - 0.60) * 45, 0, 15);
  const intraday = clamp(5 - Math.abs(h1Ratio - 0.58) * 20, 0, 5) +
    clamp(5 - Math.abs(h6Ratio - 0.55) * 20, 0, 5);
  const penalty = (turnover > 25 ? 18 : turnover > 15 ? 10 : 0) +
    (count >= 30 && buyRatio < 0.42 ? 12 : 0);
  return depth + turnoverScore + activity + pressure + intraday + quoteBonus - penalty;
}

function rankCandidates(candidates, limit = 50) {
  if (!Array.isArray(candidates) || !Number.isInteger(limit) || limit < 1) {
    throw new Error("CANDIDATE_RANKING_INPUT_INVALID");
  }
  return candidates.filter(token => token && token.eligible === true && token.address)
    .map(token => {
      const breakdown = scoreCandidate(token);
      return { ...token, selectionBreakdown: breakdown, score: breakdown.total };
    })
    .sort((a, b) => b.score - a.score ||
      (b.pairAgeStatus === "NEW_LAUNCH" ? 1 : 0) - (a.pairAgeStatus === "NEW_LAUNCH" ? 1 : 0) ||
      (Number.isFinite(a.ageHours) ? a.ageHours : Number.POSITIVE_INFINITY) -
        (Number.isFinite(b.ageHours) ? b.ageHours : Number.POSITIVE_INFINITY) ||
      (b.jupiterVerified === true ? 1 : 0) - (a.jupiterVerified === true ? 1 : 0) ||
      n(b.jupiterOrganicScore) - n(a.jupiterOrganicScore) ||
      n(b.liquidity) - n(a.liquidity) ||
      n(b.volume24h) - n(a.volume24h) ||
      String(a.address).localeCompare(String(b.address)))
    .slice(0, limit);
}

module.exports = { scoreCandidate, scorePairForSelection, rankCandidates };
