"use strict";

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const ratio = value => value !== null && value >= 0 && value <= 1 ? value : null;

// Scores evidence only. Missing provider data is neutral, never treated as bullish.
function evaluateAccumulationRadar(token = {}) {
  const acceleration = token.marketAcceleration || {};
  const changes = token.priceChanges || {};
  const volumeGrowth = finite(acceleration.volumeGrowthPercent);
  const transactionGrowth = finite(acceleration.transactionGrowthPercent);
  const liquidityGrowth = finite(acceleration.liquidityGrowthPercent);
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const h6 = finite(changes.sixHours);
  const signals = [];
  let score = 0;

  if (volumeGrowth !== null && volumeGrowth >= 15) { score += 2; signals.push("VOLUME_EXPANDING"); }
  if (transactionGrowth !== null && transactionGrowth >= 15) { score += 2; signals.push("TRANSACTIONS_EXPANDING"); }
  if (liquidityGrowth !== null && liquidityGrowth >= 5) { score += 2; signals.push("LIQUIDITY_GROWING"); }
  if (m5 !== null && m5 >= -1 && m5 <= 4 && h1 !== null && h1 >= -3 && h1 <= 12) {
    score += 2; signals.push("PRICE_STILL_EARLY");
  }
  if (h6 !== null && h6 <= 25 && h6 >= -10) { score += 1; signals.push("NOT_EXTENDED_6H"); }
  if (m5 !== null && m5 < -5) score -= 3;
  if (liquidityGrowth !== null && liquidityGrowth <= -10) score -= 3;
  const status = score >= 6 ? "ACCUMULATION_CONFIRMED" :
    score >= 3 ? "ACCUMULATION_WATCH" : "NO_ACCUMULATION_SIGNAL";
  return { status, score: clamp(score, -6, 9), signals,
    evidence: { volumeGrowthPercent: volumeGrowth, transactionGrowthPercent: transactionGrowth,
      liquidityGrowthPercent: liquidityGrowth, fiveMinuteChangePercent: m5,
      oneHourChangePercent: h1, sixHourChangePercent: h6 } };
}

function evaluateWalletFlow(token = {}) {
  const flow = token.walletFlow || {};
  const independentBuyers = finite(flow.independentBuyers);
  const uniqueBuyers = finite(flow.uniqueBuyers);
  const topHolderShare = ratio(flow.topHolderShare);
  const netInflowUsd = finite(flow.netInflowUsd);
  const coordination = flow.suspiciousCoordination === true;
  const known = independentBuyers !== null || uniqueBuyers !== null ||
    topHolderShare !== null || netInflowUsd !== null || coordination;
  const signals = [];
  let score = 0;
  if (independentBuyers !== null && independentBuyers >= 5) { score += 2; signals.push("DIVERSE_BUYERS"); }
  if (uniqueBuyers !== null && uniqueBuyers >= 8) { score += 1; signals.push("UNIQUE_BUYERS"); }
  if (netInflowUsd !== null && netInflowUsd > 0) { score += 2; signals.push("POSITIVE_NET_INFLOW"); }
  if (topHolderShare !== null && topHolderShare <= 0.25) { score += 1; signals.push("LOW_TOP_HOLDER_SHARE"); }
  if (topHolderShare !== null && topHolderShare > 0.5) { score -= 4; signals.push("HOLDER_CONCENTRATION"); }
  if (coordination) { score -= 5; signals.push("SUSPICIOUS_COORDINATION"); }
  return { status: !known ? "WALLET_FLOW_UNKNOWN" :
      score >= 3 ? "HEALTHY_FLOW_SIGNAL" : score <= -3 ? "ADVERSE_FLOW_SIGNAL" : "MIXED_FLOW_SIGNAL",
    known, score: clamp(score, -8, 6), signals,
    evidence: { independentBuyers, uniqueBuyers, topHolderShare, netInflowUsd, suspiciousCoordination: coordination } };
}

function evaluateOpportunityIntelligence(token = {}) {
  const accumulation = evaluateAccumulationRadar(token);
  const walletFlow = evaluateWalletFlow(token);
  const economics = token.tradeEconomics || {};
  const netRewardRisk = finite(economics.netRewardRisk);
  const expectedNetProfitUsd = finite(economics.expectedNetProfitUsd);
  const economicsKnown = netRewardRisk !== null || expectedNetProfitUsd !== null;
  let economicsScore = 0;
  if (netRewardRisk !== null) economicsScore += netRewardRisk >= 2 ? 3 : netRewardRisk >= 1 ? 1 : -5;
  if (expectedNetProfitUsd !== null) economicsScore += expectedNetProfitUsd > 0 ? 1 : -3;
  const raw = accumulation.score + walletFlow.score + economicsScore;
  return {
    status: raw >= 8 ? "HIGH_CONVICTION_WATCH" : raw >= 4 ? "OPPORTUNITY_WATCH" :
      raw <= -5 ? "LOW_QUALITY_OPPORTUNITY" : "INSUFFICIENT_EDGE",
    scoreAdjustment: clamp(raw, -10, 10),
    accumulation, walletFlow,
    economics: { known: economicsKnown, netRewardRisk, expectedNetProfitUsd, score: economicsScore }
  };
}

// Outcome replay is observational. It never changes eligibility or relaxes rejection rules.
function evaluateRejectedOutcome(record = {}) {
  const maxGain = finite(record.maxGainPercent);
  const maxDrawdown = finite(record.maxDrawdownPercent);
  const rejected = record.rejected === true || typeof record.rejectionReason === "string";
  if (!rejected || maxGain === null || maxDrawdown === null) {
    return { status: "INSUFFICIENT_REPLAY_DATA", learnable: false, label: null };
  }
  const label = maxGain >= 100 && maxDrawdown > -35 ? "MISSED_MAJOR_RUNNER" :
    maxGain >= 30 && maxDrawdown > -25 ? "MISSED_WINNER" :
    maxDrawdown <= -50 ? "REJECTION_AVOIDED_MAJOR_DRAWDOWN" :
    maxGain < 15 ? "REJECTION_LIKELY_CORRECT" : "MIXED_OUTCOME";
  return { status: label, learnable: true, label,
    evidence: { rejectionReason: record.rejectionReason || "UNSPECIFIED",
      maxGainPercent: maxGain, maxDrawdownPercent: maxDrawdown } };
}

function evaluateExecutionQuality(samples = []) {
  const valid = Array.isArray(samples) ? samples.filter(item => item && item.confirmed === true) : [];
  if (!valid.length) return { status: "NO_CONFIRMED_EXECUTION_DATA", samples: 0,
    averageSlippageBps: null, averageDelayMs: null, failureRate: null, scoreAdjustment: 0 };
  const slippage = valid.map(item => finite(item.slippageBps)).filter(value => value !== null && value >= 0);
  const delays = valid.map(item => finite(item.delayMs)).filter(value => value !== null && value >= 0);
  const failures = valid.filter(item => item.executionFailed === true).length;
  const averageSlippageBps = slippage.length ? slippage.reduce((a,b)=>a+b,0)/slippage.length : null;
  const averageDelayMs = delays.length ? delays.reduce((a,b)=>a+b,0)/delays.length : null;
  const failureRate = failures / valid.length;
  const scoreAdjustment = clamp((averageSlippageBps === null ? 0 : averageSlippageBps > 300 ? -4 : averageSlippageBps > 150 ? -2 : 1) +
    (failureRate >= 0.2 ? -4 : failureRate > 0 ? -2 : 1), -8, 2);
  return { status: failureRate >= 0.2 || (averageSlippageBps !== null && averageSlippageBps > 300)
      ? "EXECUTION_QUALITY_DEGRADED" : "EXECUTION_QUALITY_MEASURED",
    samples: valid.length, averageSlippageBps, averageDelayMs, failureRate, scoreAdjustment };
}

module.exports = { evaluateAccumulationRadar, evaluateWalletFlow, evaluateOpportunityIntelligence,
  evaluateRejectedOutcome, evaluateExecutionQuality };
