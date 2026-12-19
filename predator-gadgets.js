"use strict";

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Market Radar is an early-warning/ranking layer, not a trade-eligibility bypass.
function evaluateMarketRadar(token = {}) {
  const acceleration = token.marketAcceleration || {};
  const volume = finite(acceleration.volumeGrowthPercent);
  const transactions = finite(acceleration.transactionGrowthPercent);
  const liquidity = finite(acceleration.liquidityGrowthPercent);
  const oneHour = token.activity?.oneHour || {};
  const buyRatio = finite(oneHour.buyRatio);
  const trades = finite(oneHour.transactions);
  const signals = [];
  let bonus = 0;
  if (volume !== null && volume >= 20) { signals.push("VOLUME_ACCELERATING"); bonus += 2; }
  if (transactions !== null && transactions >= 15) { signals.push("TRANSACTIONS_ACCELERATING"); bonus += 2; }
  if (liquidity !== null && liquidity >= 5) { signals.push("LIQUIDITY_EXPANDING"); bonus += 1; }
  if (buyRatio !== null && trades !== null && trades >= 20 && buyRatio >= 0.58) {
    signals.push("BUY_ACTIVITY_CONFIRMED"); bonus += 2;
  }
  if (volume !== null && volume <= -20) { signals.push("VOLUME_DECELERATING"); bonus -= 2; }
  if (transactions !== null && transactions <= -20) { signals.push("TRANSACTIONS_DECELERATING"); bonus -= 2; }
  if (liquidity !== null && liquidity <= -15) { signals.push("LIQUIDITY_CONTRACTING"); bonus -= 3; }
  return {
    status: signals.length ? "SIGNALS_PRESENT" : "INSUFFICIENT_OR_NEUTRAL_DATA",
    signals,
    rankAdjustment: Math.max(-5, Math.min(5, bonus)),
    evidence: { volumeGrowthPercent: volume, transactionGrowthPercent: transactions,
      liquidityGrowthPercent: liquidity, oneHourBuyRatio: buyRatio, oneHourTransactions: trades }
  };
}

function evaluateLiquidityTrap({ liquidity, growthPercent, sampleAgeSeconds, volumeLiquidityRatio } = {}) {
  const depth = finite(liquidity), growth = finite(growthPercent), age = finite(sampleAgeSeconds);
  const turnover = finite(volumeLiquidityRatio);
  if (depth === null || growth === null || age === null || age < 60 || age > 1800) {
    return { status: "UNKNOWN", penalty: 0, reject: false, evidence: null };
  }
  const rapidDrain = growth <= -30 && depth < 250_000;
  const deteriorating = growth <= -15;
  const thinDepth = depth < 25_000;
  const extremeTurnover = turnover !== null && turnover > 20;
  const flags = [];
  if (rapidDrain) flags.push("RAPID_LIQUIDITY_DRAIN");
  if (deteriorating) flags.push("LIQUIDITY_TREND_NEGATIVE");
  if (thinDepth) flags.push("SHALLOW_EXIT_DEPTH");
  if (extremeTurnover) flags.push("EXTREME_VOLUME_TO_LIQUIDITY");
  return {
    status: rapidDrain ? "TRAP_RISK_HIGH" : flags.length ? "TRAP_RISK_ELEVATED" : "NO_STRONG_TRAP_SIGNAL",
    penalty: Math.min(12, (rapidDrain ? 8 : deteriorating ? 4 : 0) +
      (thinDepth ? 3 : 0) + (extremeTurnover ? 2 : 0)),
    reject: rapidDrain && thinDepth,
    flags,
    evidence: { liquidityUsd: depth, growthPercent: growth, sampleAgeSeconds: age, volumeLiquidityRatio: turnover }
  };
}

// Uses verified provider-reported concentration only. It does not infer wallet identity,
// ownership links, or coordinated trading from public aggregate DEX activity.
function evaluateWalletIntelligence(safety = {}) {
  const fields = ["topHoldersPercentage", "rugCheckTopTenPercentage",
    "largestOwnerPercentage", "creatorPercentage", "insiderPercentage"];
  const observed = fields.map(key => [key, finite(safety[key])])
    .filter(([, value]) => value !== null && value >= 0 && value <= 100);
  if (!observed.length) {
    return { status: "UNKNOWN", safe: false, reason: "WALLET_CONCENTRATION_DATA_UNAVAILABLE",
      observedMetrics: 0, maxConcentrationPercent: null };
  }
  const max = Math.max(...observed.map(([, value]) => value));
  return {
    status: max >= 70 ? "HIGH_CONCENTRATION" : max >= 40 ? "ELEVATED_CONCENTRATION" : "DISTRIBUTION_WITHIN_CONFIGURED_RANGE",
    safe: max < 70,
    reason: max >= 70 ? "WALLET_CONCENTRATION_AT_OR_ABOVE_70_PERCENT" : null,
    observedMetrics: observed.length,
    maxConcentrationPercent: Number(max.toFixed(3)),
    evidence: Object.fromEntries(observed)
  };
}

// The shield blocks only new entries. It never changes position-exit behavior.
function evaluateEmergencyShield({
  scannerHealth = null, marketDataCoverage = null, riskState = null,
  pendingReconciliation = null, executionHealth = null
} = {}) {
  const blockers = [];
  const warnings = [];
  if (marketDataCoverage && marketDataCoverage.complete === false) {
    const failedBatches = Number.isSafeInteger(marketDataCoverage.failedBatchCount)
      ? marketDataCoverage.failedBatchCount : scannerHealth?.failedMarketBatches;
    const fallbackFailures = Number.isSafeInteger(marketDataCoverage.fallbackFailedCount)
      ? marketDataCoverage.fallbackFailedCount : scannerHealth?.fallbackFailures;
    if (!Number.isSafeInteger(failedBatches) || !Number.isSafeInteger(fallbackFailures)) {
      blockers.push("MARKET_DATA_COVERAGE_UNVERIFIED");
    } else if (failedBatches > 0 || fallbackFailures > 0) {
      blockers.push("MARKET_DATA_PROVIDER_FAILURE");
    } else {
      // Unresolved unrelated tokens do not veto a candidate whose own pair,
      // liquidity and short-window metrics are independently verified.
      warnings.push("GLOBAL_MARKET_DATA_COVERAGE_PARTIAL");
    }
  } else if (scannerHealth && scannerHealth.marketDataComplete === false && !marketDataCoverage) {
    blockers.push("MARKET_DATA_COVERAGE_UNVERIFIED");
  }
  if (scannerHealth && Number.isFinite(scannerHealth.durationMs) && scannerHealth.durationMs > 120_000) {
    blockers.push("SCANNER_DATA_STALE");
  }
  if (scannerHealth && Number.isSafeInteger(scannerHealth.discoveryFeedFailures) &&
      scannerHealth.discoveryFeedCount > 0 &&
      scannerHealth.discoveryFeedFailures >= Math.max(3, Math.ceil(scannerHealth.discoveryFeedCount * 0.5))) {
    blockers.push("DISCOVERY_FEEDS_DEGRADED");
  }
  if (riskState?.tradingHalted === true) blockers.push("RISK_MANAGER_HALTED");
  if (Number.isSafeInteger(riskState?.staleMarkCount) && riskState.staleMarkCount > 0) {
    blockers.push("STALE_POSITION_MARKS");
  }
  if (pendingReconciliation?.entryGateBlocked === true || pendingReconciliation?.unresolved > 0) {
    blockers.push("PENDING_ORDER_RECONCILIATION_REQUIRED");
  }
  if (executionHealth?.rpcHealthy === false) blockers.push("RPC_UNHEALTHY");
  if (Number.isSafeInteger(executionHealth?.ambiguousSubmissions) && executionHealth.ambiguousSubmissions > 0) {
    blockers.push("AMBIGUOUS_EXECUTION_OUTCOME");
  }
  if (!scannerHealth) warnings.push("SCANNER_HEALTH_UNAVAILABLE");
  // Execution telemetry is produced after candidate execution; its absence at the
  // pre-entry shield stage is expected and must not be reported as a health failure.
  return {
    status: blockers.length ? "HALT_NEW_ENTRIES" : "CLEAR",
    allowNewEntries: blockers.length === 0,
    blockers: [...new Set(blockers)],
    warnings,
    scope: "NEW_ENTRIES_ONLY"
  };
}

module.exports = { evaluateMarketRadar, evaluateWalletIntelligence, evaluateLiquidityTrap, evaluateEmergencyShield };
