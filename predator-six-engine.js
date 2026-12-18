"use strict";

const { calculatePortfolioConcentrationPenalty } = require("./predator-four-engine-upgrade");

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

const CRITICAL_ENTRY_THREATS = new Set([
  "LIQUIDITY_REMOVAL", "MINT_AUTHORITY_ENABLED", "FREEZE_AUTHORITY_ENABLED"
]);

/**
 * Only fresh, mint-matched, signature-backed parsed-chain events can block
 * an otherwise eligible candidate. Missing feeds remain UNKNOWN, never safe.
 */
function evaluateFreshEntryThreats(candidates = [], events = [], now = Date.now(), maxAgeMs = 15 * 60_000) {
  if (!Array.isArray(candidates) || !Array.isArray(events) ||
      !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("SIX_ENGINE_THREAT_INPUT_INVALID");
  }
  const threats = events.filter(event => {
    const timestamp = finite(event?.timestamp);
    return typeof event?.mint === "string" && event.mint.trim() &&
      CRITICAL_ENTRY_THREATS.has(event.type) &&
      typeof event.signature === "string" && event.signature.trim() &&
      (event.verifiedBy === "PARSED_ONCHAIN_POOL_INSTRUCTION" ||
       event.verifiedBy === "PARSED_ONCHAIN_TRANSACTION") &&
      timestamp !== null && timestamp <= now && now - timestamp <= maxAgeMs;
  });
  const byMint = new Map();
  for (const event of threats) {
    const list = byMint.get(event.mint) || [];
    list.push({ type: event.type, timestamp: event.timestamp, signature: event.signature });
    byMint.set(event.mint, list);
  }
  const blocked = [];
  const allowed = [];
  for (const candidate of candidates) {
    const mint = typeof candidate?.address === "string" ? candidate.address.trim() : "";
    const evidence = byMint.get(mint) || [];
    if (evidence.length) blocked.push({
      mint, symbol: candidate.symbol || "UNKNOWN",
      reason: "FRESH_VERIFIED_ONCHAIN_THREAT",
      events: evidence
    });
    else allowed.push(candidate);
  }
  return {
    status: events.length ? (threats.length ? "FRESH_THREATS_EVALUATED" : "NO_FRESH_CRITICAL_THREATS") : "UNKNOWN",
    checkedCandidates: candidates.length,
    blockedCount: blocked.length,
    blocked,
    allowed,
    policy: "ONLY_FRESH_SIGNATURE_BACKED_MINT_MATCHED_CRITICAL_EVENTS_BLOCK_ENTRIES; MISSING_FEED_IS_UNKNOWN"
  };
}

/** Rank eligible candidates using quality and momentum, then avoid redundant
 * exposure when correlation evidence explicitly links a candidate to a held mint. */
function rankPortfolioCandidates(candidates = [], positions = [], correlationPairs = []) {
  if (![candidates, positions, correlationPairs].every(Array.isArray)) {
    throw new Error("SIX_ENGINE_PORTFOLIO_INPUT_INVALID");
  }
  const heldMints = new Set(positions.map(position => position?.mint).filter(value => typeof value === "string"));
  const pairCorrelation = new Map();
  for (const pair of correlationPairs) {
    const a = pair?.assetA, b = pair?.assetB;
    const value = finite(pair?.correlation);
    if (typeof a !== "string" || typeof b !== "string" || value === null) continue;
    // Positive correlation duplicates risk; negative correlation is diversification.
    if (value > 0) {
      pairCorrelation.set(a + "|" + b, value);
      pairCorrelation.set(b + "|" + a, value);
    }
  }
  const pool = candidates.map(candidate => {
    const quality = finite(candidate?.qualityScore?.score);
    const base = finite(candidate?.brainScore) ?? finite(candidate?.score) ?? 0;
    const momentum = finite(candidate?.predatorDecision?.momentumBonus) ?? 0;
    const qualityAdjusted = quality === null ? base : base * 0.7 + quality * 0.3;
    const heldConcentration = calculatePortfolioConcentrationPenalty({ candidateMint: candidate?.address, positions, correlationPairs });
    return { ...candidate, _baseDecisionScore: qualityAdjusted,
      _heldCorrelation: positions.reduce((maximum, position) => Math.max(maximum,
        pairCorrelation.get(candidate?.address + "|" + position?.mint) || 0), 0),
      _heldConcentration: heldConcentration };
  });
  const selected = [];
  while (pool.length) {
    for (const candidate of pool) {
      const selectedCorrelation = selected.reduce((maximum, prior) => Math.max(maximum,
        pairCorrelation.get(candidate?.address + "|" + prior?.address) || 0), 0);
      const correlation = Math.max(candidate._heldCorrelation, selectedCorrelation);
      const correlationPenalty = correlation >= 0.9 ? 8 : correlation >= 0.8 ? 4 : 0;
      const heldConcentrationPenalty = candidate._heldConcentration?.penalty || 0;
      const totalConcentrationPenalty = Math.max(correlationPenalty, heldConcentrationPenalty);
      candidate.portfolioDecision = {
        baseScore: Number((finite(candidate.brainScore) ?? finite(candidate.score) ?? 0).toFixed(2)),
        qualityScore: finite(candidate?.qualityScore?.score),
        momentumBonus: Number((finite(candidate?.predatorDecision?.momentumBonus) ?? 0).toFixed(2)),
        heldPortfolioCorrelation: Number(candidate._heldCorrelation.toFixed(3)),
        selectedCandidateCorrelation: Number(selectedCorrelation.toFixed(3)),
        correlationPenalty: totalConcentrationPenalty,
        heldConcentration: candidate._heldConcentration,
        decisionScore: Number((candidate._baseDecisionScore - totalConcentrationPenalty).toFixed(2)),
        status: finite(candidate?.qualityScore?.score) === null
          ? "QUALITY_EVIDENCE_INCOMPLETE" : "PORTFOLIO_RANKED"
      };
      candidate.brainScore = candidate.portfolioDecision.decisionScore;
    }
    pool.sort((a, b) =>
      Number(b.eligible === true) - Number(a.eligible === true) ||
      b.brainScore - a.brainScore ||
      Number(b.liquidity || 0) - Number(a.liquidity || 0));
    selected.push(pool.shift());
  }
  for (const candidate of selected) {
    delete candidate._baseDecisionScore;
    delete candidate._heldCorrelation;
    delete candidate._heldConcentration;
  }
  return selected;
}

/** A runner classification informs exit room; it never overrides hard stops,
 * liquidity shocks, verified rollover exits, or risk-manager controls. */
function classifyProfitRegime({ pnlPercent, candles, minimumPnlPercent = 8 } = {}) {
  if (finite(pnlPercent) === null || !Array.isArray(candles) || candles.length < 4) {
    return { mode: "STANDARD_PROTECTION", status: "INSUFFICIENT_MOMENTUM_EVIDENCE",
      trailingActivationPercent: 6, trailingDrawdownPercent: 4 };
  }
  const closes = candles.slice(-6).map(candle => finite(candle?.close)).filter(value => value !== null && value > 0);
  if (closes.length < 4) return { mode: "STANDARD_PROTECTION", status: "INVALID_CANDLE_EVIDENCE",
    trailingActivationPercent: 6, trailingDrawdownPercent: 4 };
  const risingSteps = closes.slice(1).filter((value, index) => value >= closes[index]).length;
  const positiveSteps = risingSteps / (closes.length - 1);
  const netMove = (closes[closes.length - 1] / closes[0] - 1) * 100;
  const exceptional = pnlPercent >= minimumPnlPercent && positiveSteps >= 0.8 && netMove > 0;
  return {
    mode: exceptional ? "EXCEPTIONAL_RUNNER" : "STANDARD_PROTECTION",
    status: "MOMENTUM_EVIDENCE_EVALUATED",
    positiveStepRatio: Number(positiveSteps.toFixed(3)),
    recentMomentumPercent: Number(netMove.toFixed(3)),
    trailingActivationPercent: exceptional ? 10 : 6,
    trailingDrawdownPercent: exceptional ? 7 : 4
  };
}

function buildSixEngineOperationalReport({ candidates = [], positions = [], events = [], closedTrades = [], execution = {} } = {}) {
  if (![candidates, positions, events, closedTrades].every(Array.isArray)) {
    throw new Error("SIX_ENGINE_REPORT_INPUT_INVALID");
  }
  const verifiedTrades = closedTrades.filter(trade => trade &&
    typeof trade.orderId === "string" && trade.orderId.trim() &&
    finite(trade.costUsd) !== null && trade.costUsd > 0 &&
    finite(trade.realizedPnlUsd) !== null);
  const wins = verifiedTrades.filter(trade => trade.realizedPnlUsd > 0);
  const losses = verifiedTrades.filter(trade => trade.realizedPnlUsd < 0);
  const grossProfit = wins.reduce((sum, trade) => sum + trade.realizedPnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.realizedPnlUsd, 0));
  return {
    entry: { candidates: candidates.length, ranked: candidates.filter(item => item?.predatorDecision).length },
    profit: { openPositions: positions.length, policy: "RUNNER_ROOM_REQUIRES_FRESH_CANDLE_EVIDENCE; HARD_STOPS_REMAIN_AUTHORITATIVE" },
    rug: { eventFeed: events.length ? "DATA_AVAILABLE" : "UNKNOWN", observedEvents: events.length },
    learning: {
      verifiedClosedTrades: verifiedTrades.length,
      winRate: verifiedTrades.length ? Number((wins.length / verifiedTrades.length).toFixed(4)) : null,
      expectancyUsd: verifiedTrades.length
        ? Number((verifiedTrades.reduce((sum, trade) => sum + trade.realizedPnlUsd, 0) / verifiedTrades.length).toFixed(6)) : null,
      profitFactor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(4)) : grossProfit > 0 ? null : 0,
      promotion: "NO_AUTOMATIC_LIVE_RULE_CHANGES"
    },
    portfolio: { positions: positions.length, candidates: candidates.length,
      rankedWithPortfolioDecision: candidates.filter(item => item?.portfolioDecision).length },
    execution: execution && typeof execution === "object" ? execution : {},
    safety: "EXISTING_RISK_MANAGER_AND_TOKEN_SAFETY_GATES_REMAIN_FINAL_AUTHORITY"
  };
}

module.exports = {
  evaluateFreshEntryThreats,
  rankPortfolioCandidates,
  classifyProfitRegime,
  buildSixEngineOperationalReport
};
