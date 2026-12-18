"use strict";

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function evaluateFalseBreakout(token = {}) {
  const changes = token.priceChanges || {};
  const activity = token.activity || {};
  const oneHour = activity.oneHour || {};
  const boundedPercent = value => Number.isFinite(value) && value >= -100 ? value : null;
  const m5 = boundedPercent(changes.fiveMinutes);
  const h1 = boundedPercent(changes.oneHour);
  const volumeGrowth = boundedPercent(token.marketAcceleration?.volumeGrowthPercent);
  const transactionGrowth = boundedPercent(token.marketAcceleration?.transactionGrowthPercent);
  const rawBuyRatio = finite(oneHour.buyRatio);
  const buyRatio = rawBuyRatio !== null && rawBuyRatio >= 0 && rawBuyRatio <= 1
    ? rawBuyRatio : null;
  const rawTransactions = oneHour.transactions;
  const transactions = Number.isSafeInteger(rawTransactions) && rawTransactions >= 0
    ? rawTransactions : null;
  const flags = [];
  let penalty = 0;

  if (m5 !== null && h1 !== null && m5 >= 8 && h1 <= 0) {
    flags.push("SHORT_SPIKE_WITH_NEGATIVE_HOURLY_TREND");
    penalty += 6;
  } else if (m5 !== null && h1 !== null && m5 >= 15 && h1 < 5) {
    flags.push("SHORT_SPIKE_WITH_WEAK_HOURLY_CONFIRMATION");
    penalty += 4;
  }
  if (volumeGrowth !== null && volumeGrowth <= -20) {
    flags.push("VOLUME_ACCELERATION_REVERSAL");
    penalty += 3;
  }
  if (transactionGrowth !== null && transactionGrowth <= -20) {
    flags.push("TRANSACTION_ACCELERATION_REVERSAL");
    penalty += 3;
  }
  if (buyRatio !== null && transactions !== null && transactions >= 20 && buyRatio < 0.45) {
    flags.push("ACTIVE_SELL_PRESSURE");
    penalty += 4;
  }

  return {
    status: flags.length ? "BREAKOUT_WEAKENING" : "NO_STRONG_FALSE_BREAKOUT_SIGNAL",
    flags,
    penalty: Math.min(12, penalty)
  };
}

function evaluateEntryTiming(token = {}) {
  const changes = token.priceChanges || {};
  const boundedPercent = value => Number.isFinite(value) && value >= -100 ? value : null;
  const m5 = boundedPercent(changes.fiveMinutes);
  const h1 = boundedPercent(changes.oneHour);
  const h6 = boundedPercent(changes.sixHours);
  const acceleration = token.marketAcceleration || {};
  const volumeGrowth = boundedPercent(acceleration.volumeGrowthPercent);
  const transactionGrowth = boundedPercent(acceleration.transactionGrowthPercent);
  const liquidityGrowth = boundedPercent(acceleration.liquidityGrowthPercent);
  const oneHour = token.activity?.oneHour || {};
  const rawBuyRatio = finite(oneHour.buyRatio);
  const buyRatio = rawBuyRatio !== null && rawBuyRatio >= 0 && rawBuyRatio <= 1
    ? rawBuyRatio : null;
  const rawTransactions = oneHour.transactions;
  const transactions = Number.isSafeInteger(rawTransactions) && rawTransactions >= 0
    ? rawTransactions : null;
  const observedMoves = [m5, h1, h6].filter(value => value !== null && value > 0);
  const largestObservedMovePercent = observedMoves.length ? Math.max(...observedMoves) : null;
  const accelerationSignals = [
    volumeGrowth !== null && volumeGrowth >= 15,
    transactionGrowth !== null && transactionGrowth >= 15,
    liquidityGrowth !== null && liquidityGrowth >= 5,
    buyRatio !== null && buyRatio >= 0.58 && transactions !== null && transactions >= 20
  ].filter(Boolean).length;
  let status = "INSUFFICIENT_OR_NEUTRAL_DATA";
  let phase = "UNKNOWN";
  let penalty = 0;
  if ((m5 !== null && m5 >= 20) || (h1 !== null && h1 >= 80) || (h6 !== null && h6 >= 180)) {
    status = "LATE_OR_EXTENDED";
    phase = "LATE";
    penalty = 10;
  } else if ((m5 !== null && m5 >= 12) || (h1 !== null && h1 >= 45) || (h6 !== null && h6 >= 100)) {
    status = "EXTENDED";
    phase = "EXTENDED";
    penalty = 5;
  } else if (accelerationSignals >= 3 && (m5 === null || m5 < 12) &&
      (h1 === null || h1 < 45) && (h6 === null || h6 < 100)) {
    status = "EARLY_MOMENTUM_CONFIRMED";
    phase = "EARLY";
  } else if (largestObservedMovePercent !== null) {
    status = "NOT_OBVIOUSLY_EXTENDED";
    phase = "DEVELOPING";
  }
  return {
    status,
    phase,
    penalty,
    accelerationSignals,
    evidence: {
      volumeGrowthPercent: volumeGrowth,
      transactionGrowthPercent: transactionGrowth,
      liquidityGrowthPercent: liquidityGrowth,
      oneHourBuyRatio: buyRatio,
      oneHourTransactions: transactions
    },
    largestObservedMovePercent: largestObservedMovePercent === null
      ? null : Number(largestObservedMovePercent.toFixed(3))
  };
}

function buildCandidateDecisionTrace({ scan = {}, preflight = {}, liveExecution = {} } = {}) {
  const byMint = new Map();
  const ensure = (mint, seed = {}) => {
    if (typeof mint !== "string" || !mint.trim()) return null;
    const key = mint.trim();
    if (!byMint.has(key)) byMint.set(key, {
      mint: key, symbol: seed.symbol || "UNKNOWN",
      scannerEligible: seed.eligible === true,
      scannerScore: finite(seed.score),
      scannerRejectionReasons: [],
      marketEvidence: {},
      portfolioStatus: "NOT_REACHED",
      portfolioReason: null,
      rejectionStage: null,
      preflightStatus: "NOT_REACHED",
      preflightReason: null,
      executionStatus: "NOT_REACHED",
      executionReason: null,
      transactionSignature: null
    });
    const item = byMint.get(key);
    if (item.symbol === "UNKNOWN" && typeof seed.symbol === "string") item.symbol = seed.symbol;
    if (typeof seed.eligible === "boolean") item.scannerEligible = seed.eligible;
    if (Number.isFinite(seed.score)) item.scannerScore = finite(seed.score);
    if (Array.isArray(seed.rejectionReasons)) {
      item.scannerRejectionReasons = [...new Set([
        ...item.scannerRejectionReasons,
        ...seed.rejectionReasons.filter(reason => typeof reason === "string").map(reason => reason.slice(0, 160))
      ])];
    }
    const numericEvidence = {
      liquidityUsd: seed.liquidity,
      volume24hUsd: seed.volume24h,
      transactions24h: seed.transactions24h,
      buyRatio24h: seed.buyRatio24h,
      priceChange5mPercent: seed.priceChanges?.fiveMinutes,
      priceChange1hPercent: seed.priceChanges?.oneHour,
      priceChange6hPercent: seed.priceChanges?.sixHours,
      ageHours: seed.ageHours
    };
    for (const [name, value] of Object.entries(numericEvidence)) {
      if (Number.isFinite(value)) item.marketEvidence[name] = value;
    }
    for (const name of ["marketAcceleration", "activity", "selectionBreakdown", "earlyEntry",
      "activityQuality", "fakeVolumeIntelligence", "microstructureIntelligence", "momentumExhaustion"]) {
      const value = seed[name];
      if (value && typeof value === "object" && !Array.isArray(value)) item.marketEvidence[name] = value;
    }
    if (typeof seed.volumeTier === "string") item.marketEvidence.volumeTier = seed.volumeTier;
    if (typeof seed.pairAgeStatus === "string") item.marketEvidence.pairAgeStatus = seed.pairAgeStatus;
    return item;
  };
  const approved = Array.isArray(scan.approved) ? scan.approved : [];
  const topCandidates = Array.isArray(scan.selectionDiagnostics?.topCandidates)
    ? scan.selectionDiagnostics.topCandidates : [];
  for (const token of [...topCandidates, ...approved]) {
    const item = ensure(token?.mint || token?.address, {
      ...token, eligible: token?.eligible === true || approved.some(candidate =>
        candidate?.address === (token?.mint || token?.address))
    });
    if (item && token?.selectionBreakdown && typeof token.selectionBreakdown === "object") {
      item.selectionBreakdown = token.selectionBreakdown;
    }
  }
  for (const token of approved) {
    const item = ensure(token?.address, { symbol: token?.symbol });
    if (item) item.portfolioStatus = "APPROVED";
  }
  for (const result of Array.isArray(scan.rejected) ? scan.rejected : []) {
    const item = ensure(result?.mint || result?.address, {
      ...result,
      symbol: result?.symbol,
      eligible: result?.eligible,
      score: result?.score,
      rejectionReasons: Array.isArray(result?.rejectionReasons) ? result.rejectionReasons :
        (result?.stage === "SCANNER_FILTER" && typeof result?.reason === "string" ? [result.reason] : [])
    });
    if (!item) continue;
    item.rejectionStage = typeof result.stage === "string" ? result.stage : "UNSPECIFIED";
    if (item.rejectionStage === "SCANNER_FILTER") {
      if (typeof result.reason === "string" && !item.scannerRejectionReasons.includes(result.reason)) {
        item.scannerRejectionReasons.push(result.reason.slice(0, 160));
      }
    } else {
      item.portfolioStatus = item.rejectionStage === "MARKET_REGIME" ? "BLOCKED_MARKET_REGIME" : "REJECTED";
      item.portfolioReason = typeof result.reason === "string" ? result.reason.slice(0, 240) : "PORTFOLIO_REJECTED";
    }
  }
  for (const result of Array.isArray(preflight.results) ? preflight.results : []) {
    const item = ensure(result?.mint, { symbol: result?.symbol });
    if (!item) continue;
    item.preflightStatus = typeof result.mode === "string" ? result.mode : "UNKNOWN";
    item.preflightReason = typeof result.reason === "string" ? result.reason.slice(0, 240) : null;
    item.quoteOnly = result.mode === "QUOTE_ONLY";
  }
  for (const result of Array.isArray(liveExecution.results) ? liveExecution.results : []) {
    const item = ensure(result?.mint, { symbol: result?.symbol });
    if (!item) continue;
    item.executionStatus = typeof result.status === "string" ? result.status : "UNKNOWN";
    item.executionReason = typeof result.reason === "string" ? result.reason.slice(0, 240) : null;
    item.transactionSignature = typeof result.signature === "string" ? result.signature : null;
  }
  const rows = [...byMint.values()];
  const reachedExecution = rows.filter(row => row.executionStatus !== "NOT_REACHED");
  return {
    candidateCount: rows.length,
    quotePreflightPassed: rows.filter(row => row.preflightStatus === "QUOTE_ONLY").length,
    executionAttemptedOrReported: reachedExecution.length,
    confirmedBuys: rows.filter(row => row.executionStatus === "SWAP_V2_BUY_CONFIRMED").length,
    candidates: rows,
    truncated: false,
    completeness: "ALL_CANDIDATES_PRESENT_IN_SCAN_REPORT",
    note: "Per-mint diagnostics are observational only. A quote pass is not a fill; only SWAP_V2_BUY_CONFIRMED with a transaction signature is reported as a confirmed buy."
  };
}

function ratio(numerator, denominator) {
  return Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0
    ? Number((numerator / denominator).toFixed(4)) : null;
}

function buildConversionFunnel({ scan = {}, preflight = {}, liveExecution = {} } = {}) {
  const selection = scan.selectionDiagnostics || {};
  const coverage = scan.marketDataCoverage || {};
  const approved = Array.isArray(scan.approved) ? scan.approved.length : 0;
  const preflightResults = Array.isArray(preflight.results) ? preflight.results : [];
  const liveResults = Array.isArray(liveExecution.results) ? liveExecution.results : [];
  const confirmed = liveResults.filter(item => item?.status === "SWAP_V2_BUY_CONFIRMED").length;
  const discovered = Number.isSafeInteger(coverage.requestedTokens) && coverage.requestedTokens >= 0 ? coverage.requestedTokens : null;
  const evaluated = Number.isSafeInteger(selection.candidatesRanked) && selection.candidatesRanked >= 0 ? selection.candidatesRanked : null;
  const eligible = Number.isSafeInteger(selection.eligibleBeforePortfolioRisk) && selection.eligibleBeforePortfolioRisk >= 0 ? selection.eligibleBeforePortfolioRisk : null;
  const preflightPassed = preflightResults.filter(item => item?.mode === "QUOTE_ONLY").length;
  const preflightRejected = preflightResults.filter(item => item?.mode === "REJECTED").length;
  const executionAttempted = liveResults.filter(item => item?.executionAttempted === true ||
    ["SWAP_V2_BUY_CONFIRMED","BUY_SUBMISSION_UNKNOWN_HOLD","BUY_CONFIRMED_FAILED","BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED"].includes(item?.status)).length;
  const executionBlocked = liveResults.filter(item => ["BUY_NOT_SUBMITTED","EXISTING_RESERVATION_HOLD"].includes(item?.status)).length;
  const executionFailed = liveResults.filter(item => /FAILED|UNKNOWN_HOLD/.test(String(item?.status || ""))).length;
  const stage = (name, value) => ({ stage: name, count: value });
  return {
    stages: [
      stage("market_data_requested", discovered), stage("candidates_evaluated", evaluated),
      stage("scanner_eligible", eligible), stage("portfolio_approved", approved),
      stage("quote_preflight_passed", preflightPassed), stage("quote_preflight_rejected", preflightRejected),
      stage("live_execution_attempted", executionAttempted),
      stage("live_execution_blocked_before_submission", executionBlocked),
      stage("live_execution_failed_or_ambiguous", executionFailed), stage("live_buy_confirmed", confirmed)
    ],
    counts: { discovered, evaluated, eligible, portfolioApproved: approved, preflightPassed,
      preflightRejected, executionAttempted, executionBlocked, executionFailedOrAmbiguous: executionFailed, confirmed },
    conversionRates: {
      evaluatedFromMarketData: ratio(evaluated, discovered),
      eligibleFromEvaluated: ratio(eligible, evaluated),
      approvedFromEligible: ratio(approved, eligible),
      preflightPassedFromApproved: ratio(preflightPassed, approved),
      executionAttemptedFromPreflightPassed: ratio(executionAttempted, preflightPassed),
      confirmedFromExecutionAttempted: ratio(confirmed, executionAttempted),
      confirmedFromPreflightPassed: ratio(confirmed, preflightPassed)
    },
    diagnostic: {
      noCandidates: discovered === 0 || evaluated === 0,
      noScannerEligibleCandidates: evaluated !== null && eligible === 0,
      noPortfolioApprovals: eligible !== null && approved === 0,
      noPreflightPasses: approved > 0 && preflightPassed === 0,
      noExecutionAttempts: preflightPassed > 0 && executionAttempted === 0,
      noConfirmedFills: executionAttempted > 0 && confirmed === 0
    },
    note: "Stage counts are observational and do not change eligibility, risk limits, or execution decisions. Null means the upstream source did not report a trustworthy denominator; a quote approval is not a confirmed fill."
  };
}

function evaluateTrailingExit({
  costUsd,
  currentValueUsd,
  highWaterValueUsd,
  activationPercent = 12,
  drawdownPercent = 8
} = {}) {
  if (![costUsd, currentValueUsd, highWaterValueUsd, activationPercent, drawdownPercent]
    .every(Number.isFinite) || costUsd <= 0 || currentValueUsd < 0 ||
    highWaterValueUsd < costUsd || activationPercent <= 0 ||
    drawdownPercent <= 0 || drawdownPercent >= 100) {
    throw new Error("TRAILING_EXIT_INPUT_INVALID");
  }
  const peakGainPercent = ((highWaterValueUsd - costUsd) / costUsd) * 100;
  const drawdownFromPeakPercent = highWaterValueUsd > 0
    ? ((highWaterValueUsd - currentValueUsd) / highWaterValueUsd) * 100 : 0;
  const activated = peakGainPercent >= activationPercent;
  return {
    activated,
    peakGainPercent: Number(peakGainPercent.toFixed(3)),
    drawdownFromPeakPercent: Number(drawdownFromPeakPercent.toFixed(3)),
    triggered: activated && drawdownFromPeakPercent >= drawdownPercent
  };
}


function evaluateAdaptiveTrailingExit({
  costUsd, currentValueUsd, highWaterValueUsd, activationPercent = 12,
  baseDrawdownPercent = 8, runnerMode = false
} = {}) {
  if (!Number.isFinite(baseDrawdownPercent) || baseDrawdownPercent <= 0 || baseDrawdownPercent >= 100) {
    throw new Error("ADAPTIVE_TRAILING_INPUT_INVALID");
  }
  // Round tiny binary floating-point errors so exact configured tier boundaries
  // (for example exactly +6%) are not accidentally treated as below-threshold.
  const peakGainPercent = costUsd > 0 && Number.isFinite(highWaterValueUsd)
    ? Number((((highWaterValueUsd - costUsd) / costUsd) * 100).toFixed(6)) : null;
  const runnerAllowance = peakGainPercent !== null && peakGainPercent >= 200 ? 25 :
    peakGainPercent !== null && peakGainPercent >= 100 ? 20 :
    peakGainPercent !== null && peakGainPercent >= 60 ? 15 :
    peakGainPercent !== null && peakGainPercent >= 30 ? 10 :
    peakGainPercent !== null && peakGainPercent >= 6 ? 4 : baseDrawdownPercent;
  // A confirmed exceptional runner gets room to breathe as gains compound.
  // If the candle adapter detects weakening momentum (<=3% base allowance),
  // retain that tighter protection rather than widening into a rollover.
  const drawdownPercent = runnerMode
    ? (baseDrawdownPercent <= 3 ? baseDrawdownPercent : runnerAllowance)
    : peakGainPercent !== null && peakGainPercent >= 100 ? Math.min(baseDrawdownPercent, 4) :
      peakGainPercent !== null && peakGainPercent >= 60 ? Math.min(baseDrawdownPercent, 5) :
      peakGainPercent !== null && peakGainPercent >= 30 ? Math.min(baseDrawdownPercent, 6) : baseDrawdownPercent;
  const result = evaluateTrailingExit({ costUsd, currentValueUsd, highWaterValueUsd, activationPercent, drawdownPercent });
  const protectionTier = runnerMode
    ? peakGainPercent >= 200 ? "RUNNER_PEAK_GAIN_200_PERCENT" :
      peakGainPercent >= 100 ? "RUNNER_PEAK_GAIN_100_PERCENT" :
      peakGainPercent >= 60 ? "RUNNER_PEAK_GAIN_60_PERCENT" :
      peakGainPercent >= 30 ? "RUNNER_PEAK_GAIN_30_PERCENT" : "RUNNER_BASE_PROTECTION"
    : drawdownPercent <= 4 ? "PEAK_GAIN_100_PERCENT" : drawdownPercent <= 5 ? "PEAK_GAIN_60_PERCENT" :
      drawdownPercent <= 6 ? "PEAK_GAIN_30_PERCENT" : "BASE_TRAILING_PROTECTION";
  return { ...result, configuredDrawdownPercent: drawdownPercent, runnerMode: runnerMode === true, protectionTier };
}
function analyzeMarketDataCoverage(coverage = {}) {
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) {
    return { status: "UNKNOWN", complete: false, integrity: "UNVERIFIED", ratios: {}, anomalies: ["COVERAGE_RECORD_MISSING"] };
  }
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const requested = count(coverage.requestedTokens), received = count(coverage.receivedPairs);
  const matched = count(coverage.matchedTokens), unresolved = count(coverage.unresolvedTokens);
  const noPair = count(coverage.noPairTokens);
  const fallbackRequested = count(coverage.fallbackRequested ?? coverage.fallbackCheckedTokens);
  const fallbackResolved = count(coverage.fallbackResolved ?? coverage.fallbackResolvedTokens);
  const fallbackNoPair = count(coverage.fallbackNoPairTokens);
  const fallbackPending = count(coverage.fallbackPendingCount), fallbackFailed = count(coverage.fallbackFailedCount);
  const failedBatches = count(coverage.failedBatchCount), recoveredBatches = count(coverage.recoveredBatchCount);
  const anomalies = [];
  if (requested !== null && received !== null && received > requested * 20) anomalies.push("PAIR_COUNT_OUTLIER");
  if (requested !== null && matched !== null && matched > requested) anomalies.push("MATCHED_EXCEEDS_REQUESTED");
  if (requested !== null && matched !== null && unresolved !== null && noPair !== null &&
      matched + unresolved + noPair !== requested) anomalies.push("REQUESTED_MINT_ACCOUNTING_MISMATCH");
  if (fallbackRequested !== null && fallbackResolved !== null && fallbackResolved > fallbackRequested) anomalies.push("FALLBACK_RESOLVED_EXCEEDS_REQUESTED");
  if (fallbackNoPair !== null && noPair !== null && fallbackNoPair > noPair) {
    anomalies.push("FALLBACK_NO_PAIR_EXCEEDS_GLOBAL_NO_PAIR");
  }
  if (coverage.fallbackAccountingConsistent === false) anomalies.push("FALLBACK_ACCOUNTING_INCONSISTENT");
  const ratio = (n, d) => n !== null && d !== null && d > 0 ? Number((n / d).toFixed(4)) : null;
  const complete = coverage.complete === true && anomalies.length === 0 &&
    (unresolved === null || unresolved === 0) && (fallbackPending === null || fallbackPending === 0) &&
    (fallbackFailed === null || fallbackFailed === 0);
  const status = !complete ? "INCOMPLETE" : (failedBatches > 0 || (recoveredBatches || 0) > 0 ? "COMPLETE_WITH_RECOVERY" : "COMPLETE");
  return {
    status, complete, integrity: anomalies.length ? "ANOMALOUS" : "CONSISTENT",
    requestedTokens: requested, receivedPairs: received, matchedTokens: matched, noPairTokens: noPair, unresolvedTokens: unresolved,
    failedBatches, recoveredBatches, fallbackRequested, fallbackResolved, fallbackNoPair, fallbackPending, fallbackFailed,
    malformedPairCount: count(coverage.malformedPairCount),
    ratios: { pairRowsPerRequestedToken: ratio(received, requested),
      matchedFromRequested: ratio(matched, requested), fallbackResolution: ratio(fallbackResolved, fallbackRequested) },
    anomalies
  };
}


function analyzeProviderHealth({ scannerHealth = null, discoveryDiagnostics = [], marketDataCoverage = null } = {}) {
  const feeds = Array.isArray(discoveryDiagnostics) ? discoveryDiagnostics : [];
  const failedFeeds = feeds.filter(item => item?.ok === false || item?.success === false ||
    item?.status === "FAILED" || typeof item?.error === "string");
  const skippedFeeds = feeds.filter(item => String(item?.status || "").startsWith("SKIPPED") ||
    item?.status === "DISABLED");
  const coverageComplete = marketDataCoverage?.complete === true;
  const failedDiscoveryFeeds = Number.isSafeInteger(scannerHealth?.discoveryFeedFailures)
    ? scannerHealth.discoveryFeedFailures : failedFeeds.length;
  const failedMarketBatches = Number.isSafeInteger(scannerHealth?.failedMarketBatches)
    ? scannerHealth.failedMarketBatches
    : Number.isSafeInteger(marketDataCoverage?.failedBatchCount) ? marketDataCoverage.failedBatchCount : null;
  const malformedPairs = Number.isSafeInteger(scannerHealth?.malformedPairs)
    ? scannerHealth.malformedPairs
    : Number.isSafeInteger(marketDataCoverage?.malformedPairCount) ? marketDataCoverage.malformedPairCount : null;
  const hasEvidence = Boolean(scannerHealth || feeds.length || marketDataCoverage);
  const degraded = failedDiscoveryFeeds > 0 || (failedMarketBatches !== null && failedMarketBatches > 0) ||
    (malformedPairs !== null && malformedPairs > 0) || !coverageComplete;
  return {
    status: !hasEvidence ? "UNKNOWN" : degraded ? "DEGRADED" :
      skippedFeeds.length ? "HEALTHY_WITH_SKIPPED_SOURCES" : "HEALTHY",
    coverageComplete, discoveryFeedCount: feeds.length, failedDiscoveryFeeds,
    skippedDiscoveryFeeds: skippedFeeds.length, failedMarketBatches, malformedPairs,
    providerCrossCheckStatus: typeof scannerHealth?.providerCrossCheckStatus === "string"
      ? scannerHealth.providerCrossCheckStatus : null,
    entryPolicy: "INCOMPLETE_MARKET_DATA_BLOCKS_NEW_ENTRIES; POSITION_EXITS_CONTINUE",
    note: "Reported health does not prove provider data is accurate or complete."
  };
}

function analyzeLiveExecutionHealth(liveExecution = {}) {
  const execution = liveExecution && typeof liveExecution === "object" && !Array.isArray(liveExecution)
    ? liveExecution : {};
  const results = Array.isArray(execution.results) ? execution.results.filter(item =>
    item && typeof item === "object" && !Array.isArray(item)) : [];
  const statuses = results.map(item => typeof item.status === "string" ? item.status.trim() : "")
    .filter(Boolean);
  const confirmed = statuses.filter(status => status === "SWAP_V2_BUY_CONFIRMED" || status === "SWAP_V2_SELL_CONFIRMED").length;
  const failed = statuses.filter(status => /FAILED/.test(status)).length;
  const ambiguous = statuses.filter(status => /UNKNOWN|AMBIGUOUS/.test(status)).length;
  // "BUY_NOT_SUBMITTED" contains "SUBMITTED", but is a pre-submission block.
  const pending = statuses.filter(status =>
    status === "PENDING" || status === "SUBMITTED" ||
    status.endsWith("_PENDING") ||
    (status.endsWith("_SUBMITTED") && !status.endsWith("_NOT_SUBMITTED"))
  ).length;
  const slippage = results.map(item => item.executionSlippagePercent)
    .filter(value => Number.isFinite(value) && value >= 0);
  const latency = results.map(item => item.latencyMs ?? item.executionDurationMs ?? item.confirmationLatencyMs)
    .filter(value => Number.isFinite(value) && value >= 0);
  const providerStats = type => {
    const samples = results.map(item => item[type + "Telemetry"]).filter(item => item && typeof item === "object" && !Array.isArray(item));
    const durations = samples.map(item => item.durationMs).filter(value => Number.isFinite(value) && value >= 0);
    const statuses = samples.map(item => item.httpStatus).filter(value => Number.isInteger(value) && value >= 100 && value <= 599);
    return { samples: samples.length,
      averageLatencyMs: durations.length ? Number((durations.reduce((sum, value) => sum + value, 0) / durations.length).toFixed(2)) : null,
      failedHttpResponses: statuses.filter(status => status >= 400).length,
      httpStatusCounts: statuses.reduce((counts, status) => { const key = String(status); counts[key] = (counts[key] || 0) + 1; return counts; }, {}) };
  };
  const average = values => values.length
    ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
  const submitted = Number.isSafeInteger(execution.submitted) && execution.submitted >= 0
    ? execution.submitted : null;
  const submissionEvidence = (submitted || 0) > 0 || confirmed + failed + ambiguous + pending > 0;
  const state = ambiguous > 0 ? "DEGRADED_AMBIGUOUS_OUTCOMES"
    : failed > 0 ? "DEGRADED_FAILURES"
    : pending > 0 ? "AWAITING_CONFIRMATION"
    : confirmed > 0 ? "HEALTHY_CONFIRMED_ACTIVITY"
    : submissionEvidence ? "SUBMISSION_REPORTED_WITHOUT_RESULT"
    : "NO_EXECUTION_ACTIVITY";
  return {
    state,
    resultCount: results.length,
    submitted,
    confirmed,
    failed,
    ambiguous,
    pending,
    submissionEvidence,
    measuredSlippageSamples: slippage.length,
    averageSlippagePercent: average(slippage),
    worstSlippagePercent: slippage.length ? Number(Math.max(...slippage).toFixed(4)) : null,
    measuredLatencySamples: latency.length,
    averageLatencyMs: average(latency),
    worstLatencyMs: latency.length ? Math.max(...latency) : null,
    providerTelemetry: { quote: providerStats("quote"), execute: providerStats("execution") },
    retryPolicy: "NO_AUTOMATIC_RETRY_AFTER_SUBMISSION"
  };
}


function buildTradeAutopsy({ costUsd, proceedsUsd, openedAt, closedAt = new Date().toISOString(), partial = false, learningPrediction, learningConfidence } = {}) {
  if (![costUsd, proceedsUsd].every(value => Number.isFinite(value) && value >= 0) ||
      costUsd <= 0 || !Number.isFinite(Date.parse(openedAt)) || !Number.isFinite(Date.parse(closedAt))) {
    throw new Error("TRADE_AUTOPSY_INPUT_INVALID");
  }
  const realizedPnlUsd = proceedsUsd - costUsd;
  const returnPercent = realizedPnlUsd / costUsd * 100;
  const predictionAvailable = Number.isFinite(learningPrediction);
  return {
    outcome: realizedPnlUsd > 0.005 ? "WIN" : realizedPnlUsd < -0.005 ? "LOSS" : "FLAT",
    realizedPnlUsd: Number(realizedPnlUsd.toFixed(6)),
    realizedReturnPercent: Number(returnPercent.toFixed(4)),
    heldMinutes: Math.max(0, Math.round((Date.parse(closedAt) - Date.parse(openedAt)) / 60000)),
    partial: partial === true,
    predictionAvailable,
    predictionDirectionCorrect: predictionAvailable && Math.abs(learningPrediction) >= 0.02
      ? (learningPrediction > 0) === (realizedPnlUsd > 0) : null,
    confidenceAtEntry: Number.isFinite(learningConfidence) ? learningConfidence : null,
    evidence: "CONFIRMED_FILL_ONLY"
  };
}

function evaluatePortfolioCorrelation(candidate = {}, positions = [], threshold = 0.85) {
  // Correlation is a risk gate: invalid configuration or malformed evidence
  // must never be interpreted as proof that a candidate is diversified.
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    return {
      blocked: true,
      threshold: null,
      correlatedOpenPositions: [],
      status: "INVALID_CORRELATION_THRESHOLD"
    };
  }
  const evidence = Array.isArray(candidate.correlationSignals) ? candidate.correlationSignals : [];
  const openMints = new Set(positions.map(position => position?.mint)
    .filter(mint => typeof mint === "string" && mint.trim()));
  const relevant = evidence.filter(item => item && openMints.has(item.mint));
  const invalidEvidence = relevant.some(item =>
    !Number.isFinite(item.coefficient) || Math.abs(item.coefficient) > 1);
  if (invalidEvidence) {
    return {
      blocked: true,
      threshold,
      correlatedOpenPositions: [],
      status: "INVALID_CORRELATION_EVIDENCE"
    };
  }
  const overlaps = relevant.filter(item => Math.abs(item.coefficient) >= threshold);
  return {
    blocked: overlaps.length > 0,
    threshold,
    correlatedOpenPositions: overlaps.map(item => ({
      mint: item.mint,
      coefficient: Number(item.coefficient.toFixed(4))
    })),
    status: overlaps.length ? "HIGH_CORRELATION_WITH_OPEN_POSITION" :
      evidence.length ? "NO_HIGH_CORRELATION_FOUND" : "CORRELATION_DATA_UNAVAILABLE"
  };
}

function evaluateLiquidityShock({ previousValueUsd, currentValueUsd, priceImpactPercent,
  dropThresholdPercent = 25, impactThresholdPercent = 2 } = {}) {
  const thresholdsValid = Number.isFinite(dropThresholdPercent) &&
    dropThresholdPercent > 0 && dropThresholdPercent <= 100 &&
    Number.isFinite(impactThresholdPercent) && impactThresholdPercent > 0 &&
    impactThresholdPercent <= 100;
  if (!thresholdsValid) {
    return { triggered: false, status: "INVALID_LIQUIDITY_THRESHOLDS", dropPercent: null };
  }
  const evidenceValid = [previousValueUsd, currentValueUsd, priceImpactPercent].every(Number.isFinite) &&
    previousValueUsd > 0 && currentValueUsd > 0 &&
    priceImpactPercent >= 0 && priceImpactPercent <= 100;
  if (!evidenceValid) {
    return { triggered: false, status: "INSUFFICIENT_LIQUIDITY_EVIDENCE", dropPercent: null };
  }
  // Divide before multiplying to keep the percentage bounded and avoid overflow
  // when executable quote values are unusually large.
  const dropFraction = 1 - currentValueUsd / previousValueUsd;
  if (!Number.isFinite(dropFraction)) {
    return { triggered: false, status: "INSUFFICIENT_LIQUIDITY_EVIDENCE", dropPercent: null };
  }
  const dropPercent = Math.max(0, Math.min(100, dropFraction * 100));
  const triggered = dropPercent >= dropThresholdPercent &&
    priceImpactPercent >= impactThresholdPercent;
  return {
    triggered,
    status: triggered ? "LIQUIDITY_SHOCK" : "NO_LIQUIDITY_SHOCK",
    dropPercent: Number(dropPercent.toFixed(3)),
    priceImpactPercent
  };
}


function evaluateMomentumAcceleration(token = {}) {
  const acceleration = token.marketAcceleration || {};
  const activity = token.activity?.oneHour || {};
  const changes = token.priceChanges || {};
  // Growth rates and price returns cannot be below -100%; buyer ratios are
  // fractions, and transaction counts must be non-negative safe integers.
  // Invalid fields are excluded rather than allowed to create bullish signals.
  const boundedPercent = value => Number.isFinite(value) && value >= -100 ? value : null;
  const volumeGrowth = boundedPercent(acceleration.volumeGrowthPercent);
  const transactionGrowth = boundedPercent(acceleration.transactionGrowthPercent);
  const rawBuyRatio = finite(activity.buyRatio);
  const buyRatio = rawBuyRatio !== null && rawBuyRatio >= 0 && rawBuyRatio <= 1
    ? rawBuyRatio : null;
  const rawTransactions = activity.transactions;
  const transactions = Number.isSafeInteger(rawTransactions) && rawTransactions >= 0
    ? rawTransactions : null;
  const m5 = boundedPercent(changes.fiveMinutes);
  const h1 = boundedPercent(changes.oneHour);
  const signals = [
    volumeGrowth !== null && volumeGrowth >= 15,
    transactionGrowth !== null && transactionGrowth >= 15,
    buyRatio !== null && buyRatio >= 0.56 && transactions !== null && transactions >= 20,
    m5 !== null && h1 !== null && m5 > 0 && h1 > 0,
    m5 !== null && h1 !== null && m5 > 0 && h1 >= 0 && m5 > h1 / 12 * 1.5
  ].filter(Boolean).length;
  const earlyBreakout = volumeGrowth !== null && volumeGrowth >= 25 &&
    transactionGrowth !== null && transactionGrowth >= 20 &&
    buyRatio !== null && buyRatio >= 0.58 && transactions !== null && transactions >= 25 &&
    m5 !== null && m5 >= 0 && m5 < 8 && h1 !== null && h1 >= 0 && h1 < 35;
  return {
    status: earlyBreakout ? "EARLY_BREAKOUT_BUILDING" :
      signals >= 3 ? "MOMENTUM_ACCELERATING" :
      signals >= 1 ? "MOMENTUM_DEVELOPING" : "NO_CONFIRMED_ACCELERATION",
    score: Math.min(8, signals * 2),
    signals,
    evidence: { volumeGrowthPercent: volumeGrowth, transactionGrowthPercent: transactionGrowth,
      oneHourBuyRatio: buyRatio, oneHourTransactions: transactions,
      fiveMinuteChangePercent: m5, oneHourChangePercent: h1 }
  };
}

function evaluateProfitVelocity({ previousValueUsd, currentValueUsd, previousAt, currentAt } = {}) {
  const previousMs = Date.parse(previousAt);
  const currentMs = Date.parse(currentAt);
  if (![previousValueUsd, currentValueUsd].every(value => Number.isFinite(value) && value > 0) ||
      !Number.isFinite(previousMs) || !Number.isFinite(currentMs) || currentMs <= previousMs) {
    return { status: "INSUFFICIENT_MARK_HISTORY", dollarsPerHour: null, percentPerHour: null, elapsedMinutes: null };
  }
  const elapsedMs = currentMs - previousMs;
  const elapsedHours = elapsedMs / 3600000;
  const deltaUsd = currentValueUsd - previousValueUsd;
  const percentChange = deltaUsd / previousValueUsd * 100;
  const dollarsPerHour = deltaUsd / elapsedHours;
  const percentPerHour = percentChange / elapsedHours;
  const elapsedMinutes = elapsedMs / 60000;
  if (![elapsedMs, elapsedHours, deltaUsd, percentChange, dollarsPerHour, percentPerHour, elapsedMinutes]
    .every(Number.isFinite) || elapsedHours <= 0) {
    return { status: "INVALID_MARK_VELOCITY", dollarsPerHour: null,
      percentPerHour: null, elapsedMinutes: null };
  }
  return {
    status: deltaUsd > 0.000001 ? "GAINING" : deltaUsd < -0.000001 ? "LOSING" : "FLAT",
    dollarsPerHour: Number(dollarsPerHour.toFixed(6)),
    percentPerHour: Number(percentPerHour.toFixed(4)),
    elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
    evidence: "CONSECUTIVE_EXECUTABLE_SWAP_V2_MARKS"
  };
}

module.exports = {
  evaluateAdaptiveTrailingExit,
  evaluateMomentumAcceleration,
  evaluateProfitVelocity,
  evaluateFalseBreakout,
  evaluateEntryTiming,
  buildConversionFunnel,
  buildCandidateDecisionTrace,
  analyzeMarketDataCoverage,
  analyzeProviderHealth,
  analyzeLiveExecutionHealth,
  evaluateTrailingExit,
  buildTradeAutopsy,
  evaluatePortfolioCorrelation,
  evaluateLiquidityShock
};
