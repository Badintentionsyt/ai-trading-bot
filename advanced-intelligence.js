"use strict";

const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/*
 * Advanced intelligence adapters.
 * These functions deliberately require explicit provider evidence. Missing wallet
 * graphs, chain events, correlations, route alternatives, or outcomes remain UNKNOWN;
 * they are never fabricated from token concentration or price candles.
 */

function analyzeWalletNetwork({ wallets = [], edges = [], minimumClusterSize = 3 } = {}) {
  if (!Array.isArray(wallets) || !Array.isArray(edges) ||
      !Number.isInteger(minimumClusterSize) || minimumClusterSize < 2) {
    throw new Error("WALLET_NETWORK_INPUT_INVALID");
  }
  if (!wallets.length || !edges.length) {
    return { status: "UNKNOWN", reason: "WALLET_TRANSACTION_GRAPH_UNAVAILABLE",
      walletCount: wallets.length, edgeCount: edges.length, clusters: [] };
  }
  const ids = new Set(wallets.filter(item => typeof item?.address === "string" && item.address)
    .map(item => item.address));
  const parent = new Map([...ids].map(id => [id, id]));
  const find = id => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let current = id;
    while (parent.get(current) !== current) {
      const next = parent.get(current); parent.set(current, root); current = next;
    }
    return root;
  };
  const union = (a, b) => {
    if (!ids.has(a) || !ids.has(b) || a === b) return false;
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
    return true;
  };
  let validEdges = 0;
  for (const edge of edges) {
    if (edge && typeof edge.from === "string" && typeof edge.to === "string" &&
        ["SHARED_FUNDER", "CO_TRADING", "COMMON_AUTHORITY"].includes(edge.type) &&
        union(edge.from, edge.to)) validEdges++;
  }
  const groups = new Map();
  for (const id of ids) {
    const root = find(id);
    groups.set(root, [...(groups.get(root) || []), id]);
  }
  const clusters = [...groups.values()].filter(group => group.length >= minimumClusterSize)
    .map(members => ({ members, size: members.length }));
  return { status: "ANALYZED", walletCount: ids.size, edgeCount: validEdges,
    clusterCount: clusters.length, clusters,
    warning: "GRAPH_LINKAGE_IS_A_RISK_SIGNAL_NOT_PROOF_OF_COMMON_OWNERSHIP" };
}

function assessPortfolioExposure({ positions = [], candidates = [], correlationPairs = [] } = {}) {
  if (!Array.isArray(positions) || !Array.isArray(candidates) || !Array.isArray(correlationPairs)) {
    throw new Error("PORTFOLIO_EXPOSURE_INPUT_INVALID");
  }
  const openExposureUsd = positions.reduce((sum, item) => sum + Math.max(0, finite(item?.valueUsd) ?? 0), 0);
  const candidateExposureUsd = candidates.reduce((sum, item) => sum + Math.max(0, finite(item?.proposedExposureUsd) ?? 0), 0);
  const correlations = correlationPairs.filter(pair =>
    typeof pair?.assetA === "string" && typeof pair?.assetB === "string" &&
    finite(pair?.correlation) !== null && pair.correlation >= -1 && pair.correlation <= 1);
  const highCorrelationPairs = correlations.filter(pair => Math.abs(pair.correlation) >= 0.7)
    .map(pair => ({ assetA: pair.assetA, assetB: pair.assetB, correlation: pair.correlation }));
  const groupExposure = {};
  for (const item of [...positions, ...candidates]) {
    if (typeof item?.exposureGroup !== "string" || !item.exposureGroup) continue;
    groupExposure[item.exposureGroup] = (groupExposure[item.exposureGroup] || 0) +
      Math.max(0, finite(item.valueUsd ?? item.proposedExposureUsd) ?? 0);
  }
  return { status: positions.length || candidates.length ? "ANALYZED" : "UNKNOWN",
    openExposureUsd: Number(openExposureUsd.toFixed(2)),
    proposedExposureUsd: Number(candidateExposureUsd.toFixed(2)),
    combinedExposureUsd: Number((openExposureUsd + candidateExposureUsd).toFixed(2)),
    groupExposureUsd: Object.fromEntries(Object.entries(groupExposure).map(([key, value]) => [key, Number(value.toFixed(2))])),
    highCorrelationPairs, correlationEvidenceCount: correlations.length,
    warning: correlations.length ? null : "CORRELATION_DATA_NOT_SUPPLIED" };
}

function analyzeOnChainEvents(events = [], now = Date.now(), maxAgeMs = 15 * 60_000) {
  if (!Array.isArray(events) || !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("ONCHAIN_EVENT_INPUT_INVALID");
  }
  if (!events.length) return { status: "UNKNOWN", reason: "ONCHAIN_EVENT_FEED_UNAVAILABLE", events: [], riskScore: null };
  const weights = { LIQUIDITY_REMOVAL: 35, MINT_AUTHORITY_ENABLED: 30,
    FREEZE_AUTHORITY_ENABLED: 30, LARGE_HOLDER_TRANSFER: 12, OWNER_AUTHORITY_CHANGED: 20 };
  const accepted = events.filter(event => {
    const timestamp = finite(event?.timestamp);
    return timestamp !== null && timestamp <= now && now - timestamp <= maxAgeMs &&
      typeof event.type === "string" && Object.hasOwn(weights, event.type);
  }).map(event => ({ type: event.type, timestamp: event.timestamp,
    signature: typeof event.signature === "string" ? event.signature : null,
    severity: weights[event.type] >= 30 ? "HIGH" : "ELEVATED", weight: weights[event.type] }));
  if (!accepted.length) return { status: "UNKNOWN", reason: "NO_FRESH_SUPPORTED_EVENTS",
    eventCount: 0, events: [], riskScore: null };
  const riskScore = clamp(accepted.reduce((sum, event) => sum + event.weight, 0), 0, 100);
  return { status: "ANALYZED", eventCount: accepted.length, events: accepted, riskScore,
    level: riskScore >= 30 ? "HIGH" : riskScore >= 20 ? "ELEVATED" : "LOW" };
}

function calibrateSignals(outcomes = [], minimumSamples = 20) {
  if (!Array.isArray(outcomes) || !Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("SIGNAL_CALIBRATION_INPUT_INVALID");
  }
  const grouped = new Map();
  for (const outcome of outcomes) {
    if (typeof outcome?.signal !== "string" || !outcome.signal ||
        typeof outcome.profitable !== "boolean" || finite(outcome.pnlPercent) === null) continue;
    const values = grouped.get(outcome.signal) || [];
    values.push(outcome); grouped.set(outcome.signal, values);
  }
  const signals = [...grouped].map(([signal, samples]) => {
    const wins = samples.filter(item => item.profitable).length;
    const expectancy = samples.reduce((sum, item) => sum + item.pnlPercent, 0) / samples.length;
    const winRate = wins / samples.length;
    const calibrated = samples.length >= minimumSamples;
    return { signal, sampleCount: samples.length, winRate: Number(winRate.toFixed(4)),
      expectancyPercent: Number(expectancy.toFixed(4)), calibrated,
      suggestedWeightMultiplier: calibrated ? clamp(0.5 + winRate + clamp(expectancy / 20, -0.25, 0.25), 0.5, 1.5) : null };
  });
  return { status: signals.some(item => item.calibrated) ? "CALIBRATED" : "INSUFFICIENT_HISTORY",
    minimumSamples, signals,
    safety: "CALIBRATION_IS_ADVISORY_AND_MUST_NOT_OVERRIDE_ELIGIBILITY_OR_RISK_GATES" };
}

function rankExecutionRoutes(routes = []) {
  if (!Array.isArray(routes)) throw new Error("EXECUTION_ROUTE_INPUT_INVALID");
  const valid = routes.filter(route => finite(route?.outAmountUsd) !== null && route.outAmountUsd > 0)
    .map(route => {
      const impact = Math.max(0, finite(route.priceImpactPercent) ?? 0);
      const fee = Math.max(0, finite(route.feeUsd) ?? 0);
      const latency = Math.max(0, finite(route.latencyMs) ?? 0);
      const reliability = finite(route.successRate);
      const netOut = Math.max(0, route.outAmountUsd - fee);
      const reliabilityFactor = reliability === null ? 0.9 : clamp(reliability, 0, 1);
      const score = netOut * reliabilityFactor * (1 - clamp(impact, 0, 100) / 100) /
        (1 + Math.min(latency, 60_000) / 60_000);
      return { routeId: typeof route.routeId === "string" ? route.routeId : null,
        outAmountUsd: route.outAmountUsd, estimatedNetOutUsd: Number(netOut.toFixed(6)),
        priceImpactPercent: impact, feeUsd: fee, latencyMs: latency,
        successRate: reliability, score };
    }).sort((a, b) => b.score - a.score);
  return { status: valid.length ? "RANKED" : "UNKNOWN", routeCount: valid.length,
    routes: valid, selectedRouteId: valid[0]?.routeId ?? null,
    note: "RANKING_ONLY_REQUIRES_FRESH_QUOTES_AND_EXECUTION_POLICY_APPROVAL" };
}

function buildTradeAutopsy({ candidate = {}, preflight = {}, execution = {}, marketAfter = null } = {}) {
  const pnl = finite(execution.realizedPnlPercent);
  const slippage = finite(execution.executionSlippagePercent);
  const quoteLoss = finite(preflight.roundTripLossPercent);
  const moveAfterEntry = finite(marketAfter?.priceChangePercent);
  const factors = [];
  if (quoteLoss !== null && quoteLoss > 1) factors.push({ factor: "ENTRY_QUOTE_COST", evidencePercent: quoteLoss });
  if (slippage !== null && slippage > 0.5) factors.push({ factor: "EXECUTION_SLIPPAGE", evidencePercent: slippage });
  if (moveAfterEntry !== null) factors.push({ factor: "POST_ENTRY_MARKET_MOVE", evidencePercent: moveAfterEntry });
  if (pnl !== null) factors.push({ factor: "REALIZED_OUTCOME", evidencePercent: pnl });
  const outcome = pnl === null ? "OUTCOME_UNAVAILABLE" : pnl > 0 ? "PROFITABLE" : pnl < 0 ? "LOSS" : "BREAKEVEN";
  return { status: factors.length ? "ANALYZED" : "INSUFFICIENT_EVIDENCE",
    mint: typeof candidate.mint === "string" ? candidate.mint : null,
    symbol: typeof candidate.symbol === "string" ? candidate.symbol : null,
    outcome, realizedPnlPercent: pnl, factors,
    missingEvidence: ["walletGraph", "onChainEvents", "fullMarketPath"].filter(key =>
      !candidate[key] && !preflight[key] && !execution[key] && !marketAfter?.[key]),
    attribution: "EVIDENCE_BASED_DIAGNOSTICS_NOT_CAUSAL_PROOF" };
}


function auditAdvancedIntelligenceInputs({
  walletNetwork = {}, portfolioPositions = [], portfolioExposureCandidates = [],
  correlationPairs = [], onChainEvents = [], signalOutcomes = [], routeOptions = []
} = {}) {
  const wallets = Array.isArray(walletNetwork?.wallets) ? walletNetwork.wallets : [];
  const edges = Array.isArray(walletNetwork?.edges) ? walletNetwork.edges : [];
  const positions = Array.isArray(portfolioPositions) ? portfolioPositions : [];
  const candidates = Array.isArray(portfolioExposureCandidates) ? portfolioExposureCandidates : [];
  const correlations = Array.isArray(correlationPairs) ? correlationPairs : [];
  const events = Array.isArray(onChainEvents) ? onChainEvents : [];
  const outcomes = Array.isArray(signalOutcomes) ? signalOutcomes : [];
  const routes = Array.isArray(routeOptions) ? routeOptions : [];
  const rows = {
    walletNetwork: { status: wallets.length && edges.length ? "DATA_AVAILABLE" : "NO_DATA",
      wallets: wallets.length, edges: edges.length,
      influence: "REPORT_ONLY_NOT_CONNECTED_TO_ENTRY_OR_EXIT_GATES" },
    portfolioExposure: { status: positions.length || candidates.length ? "DATA_AVAILABLE" : "NO_DATA",
      positions: positions.length, candidates: candidates.length,
      influence: "REPORT_ONLY_NOT_CONNECTED_TO_POSITION_SIZING_OR_ENTRY_GATES" },
    correlation: { status: correlations.length ? "DATA_AVAILABLE" : "NO_DATA",
      pairs: correlations.length,
      influence: "REPORT_ONLY_NOT_CONNECTED_TO_ENTRY_OR_PORTFOLIO_GATES" },
    onChainEvents: { status: events.length ? "DATA_AVAILABLE" : "NO_DATA",
      events: events.length,
      influence: "REPORT_ONLY_NOT_CONNECTED_TO_ENTRY_OR_EXIT_GATES" },
    signalCalibration: { status: outcomes.length ? "DATA_AVAILABLE" : "NO_DATA",
      outcomes: outcomes.length, minimumSamplesPerSignal: 20,
      influence: "ADVISORY_OUTPUT_ONLY_NO_CALIBRATED_WEIGHT_IS_APPLIED_TO_RANKING" },
    executionRoutes: { status: routes.length ? "DATA_AVAILABLE" : "NO_DATA",
      alternatives: routes.length,
      influence: "REPORT_ONLY_JUPITER_ORDER_RESPONSE_CONTROLS_ACTUAL_EXECUTION_ROUTE" }
  };
  const available = Object.values(rows).filter(item => item.status === "DATA_AVAILABLE").length;
  return {
    status: available === 6 ? "ALL_INPUTS_AVAILABLE" : available ? "PARTIAL_INPUTS_AVAILABLE" : "NO_OPTIONAL_INPUTS_AVAILABLE",
    availableSystems: available,
    totalSystems: 6,
    systems: rows,
    policy: "MISSING_OPTIONAL_DATA_IS_REPORTED_AS_NO_DATA_NOT_AS_A_POSITIVE_SIGNAL"
  };
}

module.exports = { analyzeWalletNetwork, assessPortfolioExposure, analyzeOnChainEvents,
  calibrateSignals, rankExecutionRoutes, buildTradeAutopsy, auditAdvancedIntelligenceInputs };
