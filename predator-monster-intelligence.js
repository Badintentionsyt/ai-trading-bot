"use strict";
const { analyzeOnChainEvents, assessPortfolioExposure } = require("./advanced-intelligence");
const { optimizeEntryTiming, runStrategyTournament } = require("./predator-optimization-lab");
const { evaluateOpportunityIntelligence, evaluateExecutionQuality } = require("./opportunity-intelligence");
const { buildStrategySuccessProfile, scoreCandidateStrategy } = require("./strategy-success-engine");
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
function buildPredatorMonsterIntelligence({ candidates = [], positions = [], correlationPairs = [], onChainEvents = [], closedTrades = [], now = Date.now(), minimumSamples = 20 } = {}) {
  if (![candidates, positions, correlationPairs, onChainEvents, closedTrades].every(Array.isArray) || !Number.isFinite(now) || !Number.isInteger(minimumSamples) || minimumSamples < 1) throw new Error("MONSTER_INTELLIGENCE_INPUT_INVALID");
  const earlyMomentum = candidates.map(token => {
    const changes = token?.priceChanges || {}, oneHour = token?.activity?.oneHour || {}, acceleration = token?.marketAcceleration || {};
    const m5 = finite(changes.fiveMinutes), h1 = finite(changes.oneHour), buyRatio = finite(oneHour.buyRatio), transactions = finite(oneHour.transactions);
    const volumeGrowth = finite(acceleration.volumeGrowthPercent), transactionGrowth = finite(acceleration.transactionGrowthPercent);
    const signals = []; let score = 0;
    if (buyRatio !== null && transactions !== null && transactions >= 10) { score += clamp((buyRatio - .45) / .35, 0, 1) * 30; if (buyRatio >= .62) signals.push("ONE_HOUR_BUY_PRESSURE"); }
    if (volumeGrowth !== null) { score += clamp((volumeGrowth + 20) / 80, 0, 1) * 20; if (volumeGrowth >= 20) signals.push("VOLUME_ACCELERATING"); }
    if (transactionGrowth !== null) { score += clamp((transactionGrowth + 20) / 80, 0, 1) * 20; if (transactionGrowth >= 20) signals.push("TRANSACTIONS_ACCELERATING"); }
    if (m5 !== null && h1 !== null && m5 >= 0 && m5 <= 4 && h1 >= 0) { score += 20; signals.push("CONTROLLED_POSITIVE_PRICE_ACTION"); }
    if (m5 !== null && m5 > 8) { score -= 25; signals.push("POSSIBLE_LATE_CHASE"); }
    return { mint: typeof token?.address === "string" ? token.address : null, symbol: typeof token?.symbol === "string" ? token.symbol : "UNKNOWN", score: Number(clamp(score, 0, 100).toFixed(1)), signals, evidenceCoverage: [buyRatio, transactions, volumeGrowth, transactionGrowth, m5, h1].filter(value => value !== null).length, status: signals.length ? "OBSERVABLE_MOMENTUM_EVIDENCE" : "INSUFFICIENT_MOMENTUM_EVIDENCE" };
  }).sort((a,b) => b.score-a.score);
  const profitProtection = { positions: positions.map(position => {
    const cost = finite(position?.costUsd), value = finite(position?.valueUsd), pnl = cost !== null && value !== null ? value-cost : null;
    return { mint: typeof position?.mint === "string" ? position.mint : null, symbol: typeof position?.symbol === "string" ? position.symbol : "UNKNOWN", unrealizedPnlUsd: pnl === null ? null : Number(pnl.toFixed(4)), unrealizedReturnPercent: pnl === null || cost <= 0 ? null : Number((pnl/cost*100).toFixed(3)), status: pnl === null ? "MARK_UNAVAILABLE" : pnl > 0 ? "UNREALIZED_PROFIT" : pnl < 0 ? "UNREALIZED_LOSS" : "BREAKEVEN" };
  }), policy: "ADVISORY_MARKS_ONLY; EXISTING_EXECUTABLE_QUOTES_AND_POSITION_MONITOR_CONTROL_ALL_EXITS" };
  const onChainRisk = analyzeOnChainEvents(onChainEvents, now);
  const verifiedClosedTradeCount = closedTrades.filter(row => row && typeof row.orderId === "string" && row.orderId.trim() && finite(row.costUsd) !== null && row.costUsd > 0 && finite(row.realizedPnlUsd) !== null).length;
  const strategyResearch = { entryTiming: optimizeEntryTiming(closedTrades, minimumSamples), strategyTournament: runStrategyTournament(closedTrades, minimumSamples), confirmedClosedTradeCount: verifiedClosedTradeCount };
  const exposure = assessPortfolioExposure({ positions, candidates: candidates.map(candidate => ({ mint: candidate?.address || null, symbol: candidate?.symbol || "UNKNOWN", proposedExposureUsd: finite(candidate?.suggestedPositionSize) ?? finite(candidate?.tradeSizeUsd) ?? 20, ...(typeof candidate?.exposureGroup === "string" ? { exposureGroup: candidate.exposureGroup } : {}) })), correlationPairs });
  const portfolioRanking = candidates.map(candidate => {
    const quality = finite(candidate?.qualityScore?.score), momentum = earlyMomentum.find(row => row.mint === candidate?.address);
    return { mint: typeof candidate?.address === "string" ? candidate.address : null, symbol: typeof candidate?.symbol === "string" ? candidate.symbol : "UNKNOWN", qualityScore: quality, momentumScore: momentum?.score ?? null, rankingScore: quality === null ? null : Number((quality*.7+(momentum?.score ?? 0)*.3).toFixed(2)), correlationEvidence: correlationPairs.some(pair => pair?.assetA === candidate?.address || pair?.assetB === candidate?.address) };
  }).sort((a,b) => (b.rankingScore ?? -1)-(a.rankingScore ?? -1));
  return { version: 1, generatedAt: new Date(now).toISOString(), pillars: {
    earlyMomentum: { status: earlyMomentum.length ? "RANKED" : "NO_CANDIDATES", candidates: earlyMomentum.slice(0,50), policy: "OBSERVATION_ONLY; DOES_NOT_TRIGGER_OR_BYPASS_LIVE_ENTRY_GATES" },
    profitProtection,
    rugWatch: onChainRisk,
    outcomeLearning: strategyResearch,
    portfolioIntelligence: { exposure, rankedCandidates: portfolioRanking.slice(0,50), policy: "RANKING_ONLY; DOES_NOT_CHANGE_POSITION_LIMITS_OR_APPROVALS" }
  }, globalPolicy: "ALL_FIVE_PILLARS_ARE_ADVISORY_ONLY; NO_LIVE_ENTRY_EXIT_SIZING_OR_RISK_LIMIT_CHANGES" };
}

/**
 * Apply the evidence score to the actual live candidate ordering. Scanner
 * eligibility and RiskManager.canOpen remain mandatory downstream gates.
 */
function rankCandidatesForLiveSelection(candidates = [], { strategySuccessProfile = null, closedTrades = [] } = {}) {
  if (!Array.isArray(candidates) || !Array.isArray(closedTrades)) throw new Error("LIVE_SELECTION_CANDIDATES_INVALID");
  const successProfile = strategySuccessProfile || buildStrategySuccessProfile(closedTrades);
  return candidates.map(token => {
    const fiveMinute = finite(token?.priceChanges?.fiveMinutes);
    const oneHour = finite(token?.priceChanges?.oneHour);
    const earlyScore = finite(token?.earlyEntry?.score);
    const quality = finite(token?.qualityScore?.score);
    const signals = [];
    let momentumBonus = 0;
    if (fiveMinute !== null && oneHour !== null && fiveMinute >= 0 && fiveMinute <= 4 && oneHour > 0) {
      momentumBonus += 8;
      signals.push("CONTROLLED_EARLY_MOMENTUM");
    }
    if (earlyScore !== null && token?.earlyEntry?.eligible === true) {
      momentumBonus += Math.min(8, Math.max(0, earlyScore) * 0.08);
      signals.push("SCANNER_EARLY_ENTRY_QUALIFIED");
    }
    if (fiveMinute !== null && fiveMinute > 8) {
      momentumBonus -= 12;
      signals.push("LATE_CHASE_PENALTY");
    }
    const opportunity = evaluateOpportunityIntelligence(token);
    const execution = evaluateExecutionQuality(token?.executionSamples || []);
    const strategySuccess = scoreCandidateStrategy(token, successProfile);
    const opportunityBonus = opportunity.scoreAdjustment;
    momentumBonus += opportunityBonus + execution.scoreAdjustment + strategySuccess.scoreAdjustment;
    signals.push(...opportunity.accumulation.signals, ...opportunity.walletFlow.signals);
    if (opportunity.status !== "INSUFFICIENT_EDGE") signals.push(opportunity.status);
    if (execution.status !== "NO_CONFIRMED_EXECUTION_DATA") signals.push(execution.status);
    if (strategySuccess.profileStatus === "SUCCESS_PROFILE_ACTIVE") signals.push("CONFIRMED_STRATEGY_SUCCESS_FEEDBACK");
    const baseScore = finite(token?.brainScore) ?? finite(token?.score) ?? 0;
    return { ...token,
      entryStrategy: strategySuccess.strategy,
      predatorDecision: {
        baseScore,
        qualityScore: quality,
        momentumBonus: Number(momentumBonus.toFixed(2)),
        opportunityIntelligence: {
          status: opportunity.status,
          scoreAdjustment: opportunity.scoreAdjustment,
          accumulation: opportunity.accumulation,
          walletFlow: opportunity.walletFlow,
          economics: opportunity.economics
        },
        executionQuality: execution,
        strategySuccess: { ...strategySuccess, overallProfileStatus: successProfile.status },
        decisionScore: Number((baseScore + momentumBonus).toFixed(2)),
        signals,
        status: signals.length ? "RANKED_WITH_LIVE_SELECTION_EVIDENCE" : "BASE_RANKING_ONLY"
      },
      brainScore: Number((baseScore + momentumBonus).toFixed(2))
    };
  }).sort((a,b) => Number(b.eligible === true)-Number(a.eligible === true) ||
    b.brainScore-a.brainScore || Number(b.liquidity || 0)-Number(a.liquidity || 0));
}

module.exports = { buildPredatorMonsterIntelligence, rankCandidatesForLiveSelection };
