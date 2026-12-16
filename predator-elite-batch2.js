"use strict";

// Batch 2 intelligence: advisory diagnostics and deterministic research tools.
// Nothing in this module places orders, changes hard stops, or enables shadow trading.
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function evaluateAdaptiveExit({ entryPrice, currentPrice, peakPrice, hardStopPrice,
  liquidityChangePercent, momentumChangePercent, volatilityPercent,
  minimumTrailPercent = 4, maximumTrailPercent = 18 } = {}) {
  const entry = finite(entryPrice), current = finite(currentPrice);
  const peak = finite(peakPrice), hardStop = finite(hardStopPrice);
  const liq = finite(liquidityChangePercent), momentum = finite(momentumChangePercent);
  const volatility = finite(volatilityPercent);
  if (entry === null || entry <= 0 || current === null || current <= 0 ||
      peak === null || peak < current || hardStop === null || hardStop <= 0 ||
      ![minimumTrailPercent, maximumTrailPercent].every(Number.isFinite) ||
      minimumTrailPercent <= 0 || maximumTrailPercent < minimumTrailPercent) {
    return { status: "INSUFFICIENT_DATA", recommendation: "HOLD", autoExecute: false,
      hardStopPreserved: true, reason: "VALID_POSITION_AND_MARKET_DATA_REQUIRED" };
  }
  const flags = [];
  if (liq !== null && liq <= -20) flags.push("LIQUIDITY_DETERIORATION");
  if (momentum !== null && momentum <= -10) flags.push("MOMENTUM_WEAKENING");
  if (volatility !== null && volatility >= 50) flags.push("ELEVATED_VOLATILITY");
  const riskSignals = flags.length;
  const trail = clamp(minimumTrailPercent + (volatility !== null ? Math.min(8, volatility / 10) : 0) -
    riskSignals * 2, minimumTrailPercent, maximumTrailPercent);
  const peakGainPercent = (peak / entry - 1) * 100;
  const currentGainPercent = (current / entry - 1) * 100;
  const suggestedTrailPrice = peak * (1 - trail / 100);
  const recommendation = riskSignals >= 2 ? "REVIEW_TIGHTER_PROTECTION" :
    peakGainPercent >= 10 && currentGainPercent > 0 ? "REVIEW_TRAILING_PROTECTION" : "HOLD";
  return { status: "ADVISORY_ONLY", recommendation, flags, peakGainPercent,
    currentGainPercent, suggestedTrailPercent: Number(trail.toFixed(2)),
    suggestedTrailPrice: Number(Math.max(hardStop, suggestedTrailPrice).toFixed(8)),
    hardStopPrice: hardStop, hardStopPreserved: true, autoExecute: false,
    note: "SUGGESTION_ONLY_EXISTING_HARD_STOP_AND_EXIT_POLICY_REMAIN_AUTHORITATIVE" };
}

function replayMarketHistory({ observations = [], initialCapitalUsd = 1000,
  feeBps = 100, slippageBps = 50, stopLossPercent = 15,
  takeProfitPercent = 30, strategyVersion = "unspecified" } = {}) {
  if (!Array.isArray(observations) || !Number.isFinite(initialCapitalUsd) ||
      initialCapitalUsd <= 0 || ![feeBps, slippageBps, stopLossPercent, takeProfitPercent]
        .every(Number.isFinite) || feeBps < 0 || slippageBps < 0 ||
      stopLossPercent <= 0 || takeProfitPercent <= 0) {
    throw new Error("HISTORICAL_REPLAY_INPUT_INVALID");
  }
  const rows = observations.filter(row => row && Number.isFinite(row.timestamp) &&
    Number.isFinite(row.price) && row.price > 0).slice().sort((a, b) => a.timestamp - b.timestamp);
  let capital = initialCapitalUsd, position = null;
  const trades = [];
  const costRate = (feeBps + slippageBps) / 10000;
  for (const row of rows) {
    if (!position && row.eligible === true && row.approved === true) {
      position = { entryPrice: row.price * (1 + costRate), entryTimestamp: row.timestamp,
        entrySignal: typeof row.signal === "string" ? row.signal : null };
      continue;
    }
    if (!position) continue;
    const grossChange = (row.price * (1 - costRate)) / position.entryPrice - 1;
    const reason = grossChange <= -stopLossPercent / 100 ? "STOP_LOSS" :
      grossChange >= takeProfitPercent / 100 ? "TAKE_PROFIT" :
      row.exitSignal === true ? "HISTORICAL_EXIT_SIGNAL" : null;
    if (!reason) continue;
    const pnlUsd = capital * grossChange;
    capital = Math.max(0, capital + pnlUsd);
    trades.push({ entryTimestamp: position.entryTimestamp, exitTimestamp: row.timestamp,
      entrySignal: position.entrySignal, exitReason: reason,
      returnPercent: Number((grossChange * 100).toFixed(4)),
      pnlUsd: Number(pnlUsd.toFixed(2)) });
    position = null;
  }
  return { status: rows.length ? "REPLAYED" : "INSUFFICIENT_HISTORY",
    strategyVersion, observationCount: rows.length, completedTrades: trades.length,
    openPositionAtEnd: Boolean(position), initialCapitalUsd,
    endingCapitalUsd: Number(capital.toFixed(2)),
    netReturnPercent: Number(((capital / initialCapitalUsd - 1) * 100).toFixed(4)),
    winRate: trades.length ? Number((trades.filter(t => t.pnlUsd > 0).length / trades.length).toFixed(4)) : null,
    trades, mode: "OFFLINE_HISTORICAL_REPLAY_NOT_SHADOW_TRADING",
    limitations: ["RESULTS_DEPEND_ON_INPUT_HISTORY_AND_ASSUMPTIONS",
      "NO_LIVE_ORDERS_OR_FUTURE_DATA_USED"] };
}

function detectLearningDrift({ baseline = {}, current = {}, minimumSamples = 30,
  maxWinRateDrop = 0.15, maxExpectancyDropPercent = 5,
  maxWeightMovement = 0.25 } = {}) {
  const baseN = finite(baseline.sampleCount), currentN = finite(current.sampleCount);
  const baseWin = finite(baseline.winRate), currentWin = finite(current.winRate);
  const baseExp = finite(baseline.expectancyPercent), currentExp = finite(current.expectancyPercent);
  const baseWeight = finite(baseline.weight), currentWeight = finite(current.weight);
  if ([baseN, currentN, baseWin, currentWin, baseExp, currentExp].some(v => v === null) ||
      baseN < minimumSamples || currentN < minimumSamples) {
    return { status: "INSUFFICIENT_HISTORY", driftDetected: false,
      recommendation: "KEEP_EXISTING_CALIBRATION", automaticRollback: false };
  }
  const flags = [];
  if (baseWin - currentWin >= maxWinRateDrop) flags.push("WIN_RATE_DETERIORATION");
  if (baseExp - currentExp >= maxExpectancyDropPercent) flags.push("EXPECTANCY_DETERIORATION");
  if (baseWeight !== null && currentWeight !== null &&
      Math.abs(currentWeight - baseWeight) >= maxWeightMovement) flags.push("LARGE_WEIGHT_MOVEMENT");
  return { status: flags.length ? "DRIFT_WARNING" : "STABLE",
    driftDetected: flags.length > 0, flags,
    recommendation: flags.length ? "REVIEW_OR_REVERT_ADVISORY_CALIBRATION" : "KEEP_EXISTING_CALIBRATION",
    automaticRollback: false, sampleCounts: { baseline: baseN, current: currentN },
    note: "DETECTION_ONLY_NO_AUTOMATIC_WEIGHT_OR_ELIGIBILITY_CHANGE" };
}

function detectAdversarialToken({ token = {}, feedObservations = [] } = {}) {
  if (!Array.isArray(feedObservations)) throw new Error("ADVERSARIAL_FEEDS_INVALID");
  const flags = [], evidence = {};
  const liquidity = finite(token.liquidity);
  const liquidityChange = finite(token.liquidityChangePercent);
  const buys = finite(token.buys), sells = finite(token.sells);
  if (liquidityChange !== null && liquidityChange <= -35) {
    flags.push("RAPID_LIQUIDITY_CONTRACTION"); evidence.liquidityChangePercent = liquidityChange;
  }
  if (liquidity !== null && liquidity > 0 && buys !== null && sells !== null &&
      buys >= 20 && sells === 0) {
    flags.push("ONE_SIDED_ACTIVITY_REQUIRES_VERIFICATION");
    evidence.buyCount = buys; evidence.sellCount = sells;
  }
  const validPrices = feedObservations.map(item => finite(item?.price))
    .filter(price => price !== null && price > 0);
  if (validPrices.length >= 2) {
    const low = Math.min(...validPrices), high = Math.max(...validPrices);
    const divergence = (high - low) / low * 100;
    evidence.feedPriceDivergencePercent = Number(divergence.toFixed(4));
    if (divergence >= 5) flags.push("CONFLICTING_MARKET_FEEDS");
  }
  const depths = feedObservations.map(item => finite(item?.liquidityUsd))
    .filter(value => value !== null && value >= 0);
  if (depths.length >= 2 && Math.min(...depths) < Math.max(...depths) * 0.25) {
    flags.push("INCONSISTENT_LIQUIDITY_REPORTS");
  }
  return { status: flags.length ? "ADVERSARIAL_INDICATORS" :
    feedObservations.length ? "NO_STRONG_INDICATORS" : "UNKNOWN",
    flags, evidence, verdict: "RISK_INDICATORS_NOT_PROOF_OF_MANIPULATION",
    entryGateEffect: "NO_AUTOMATIC_OVERRIDE_EXISTING_SCANNER_AND_SAFETY_GATES_APPLY" };
}

function buildDecisionExplanation({ decision = "UNKNOWN", candidate = {},
  score = null, signals = [], eligibilityReasons = [], riskChecks = [],
  safeguards = [], reconsiderWhen = [] } = {}) {
  const clean = value => Array.isArray(value) ? value.filter(item =>
    typeof item === "string" && item.trim()).slice(0, 50) : [];
  const validScore = finite(score);
  return { status: "RECORDED", decision,
    asset: { symbol: typeof candidate.symbol === "string" ? candidate.symbol : null,
      mint: typeof candidate.address === "string" ? candidate.address : null },
    score: validScore, signals: clean(signals),
    eligibilityReasons: clean(eligibilityReasons), riskChecks: clean(riskChecks),
    safeguards: clean(safeguards), reconsiderWhen: clean(reconsiderWhen),
    evidenceQuality: candidate.evidenceQuality === "COMPLETE" ? "COMPLETE" : "PARTIAL_OR_UNSPECIFIED",
    audit: { generatedAt: new Date().toISOString(), version: "PREDATOR_X_DECISION_EXPLAINABILITY_V1",
      causalClaim: false },
    note: "AUDIT_RECORD_ONLY_DOES_NOT_APPROVE_OR_EXECUTE_TRADES" };
}

module.exports = { evaluateAdaptiveExit, replayMarketHistory, detectLearningDrift,
  detectAdversarialToken, buildDecisionExplanation };
