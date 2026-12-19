"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CONFIG, validateConfig, runScanner, buildRunReport, validateScanResult, applyPositionMonitorGate, assessCandidateMarketData, writeRunReport, startBot } = require("../bot");
const { SETTINGS: SCANNER_SETTINGS } = require("../scanner");
const { evaluateEarlyEntry } = require("../early-entry");
const { scoreCandidate } = require("../trade-selection");
const { getRejectionReasons } = require("../scanner");

if (!process.env.EXPECTED_WALLET) process.env.EXPECTED_WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";

function fakeRiskManager({ rejectMint } = {}) {
  let initialized = false;
  const manager = {
    async init() {
      initialized = true;
      return manager.snapshot();
    },
    async canOpen({ mint, costUsd }) {
      assert.equal(costUsd, 20);
      return mint === rejectMint
        ? { ok: false, reason: "DAILY_LOSS_LIMIT" }
        : { ok: true };
    },
    async getPositions() { return []; },
    async updateMark() {},
    async markExitPending() {},
    async recordExitSubmissionSignature() { return { recorded: true }; },
    async recordExitFailure() { return { attemptCount: 0 }; },
    async clearExitPending() {},
    async recordClose() {},
    async recordPartialClose() {},
    snapshot() {
      return {
        openPositions: 1,
        exposureUsd: 20,
        dailyLossUsd: 0,
        tradingHalted: false
      };
    },
    get initialized() {
      return initialized;
    }
  };
  return manager;
}

test("an unavailable or ambiguous position monitor blocks new entries", () => {
  const healthy = { allowNewEntries: true, blockers: [] };
  assert.equal(applyPositionMonitorGate(healthy, { results: [{ signal: "HOLD", execution: "NOT_EXECUTED" }] }).allowNewEntries, true);
  const blocked = applyPositionMonitorGate(healthy, {
    results: [{ signal: "MARK_UNAVAILABLE", execution: "NOT_EXECUTED" }]
  });
  assert.equal(blocked.allowNewEntries, false);
  assert.ok(blocked.blockers.includes("POSITION_MONITOR_UNHEALTHY"));
  assert.equal(healthy.allowNewEntries, true);
});

test("configuration matches persistent risk limits and keeps live execution off", () => {
  assert.equal(validateConfig(), true);
  assert.equal(CONFIG.tradeSizeUSD, 20);
  assert.equal(CONFIG.maxOpenPositions, 5);
  assert.equal(CONFIG.maxDailyLossUSD, 50);
  assert.equal(SCANNER_SETTINGS.minLiquidity, CONFIG.minLiquidity);
  assert.equal(SCANNER_SETTINGS.minVolume24h, CONFIG.minVolume24h);
  assert.equal(SCANNER_SETTINGS.minTransactions24h, CONFIG.minTransactions24h);
  assert.equal(CONFIG.liveTradingEnabled, false);
  assert.equal(CONFIG.autoBuy, false);
  assert.equal(CONFIG.autoSell, false);
});

test("mixed regime ranking applies a penalty but does not veto an otherwise eligible candidate", async () => {
  const riskManager=fakeRiskManager();
  const tokens=Array.from({length:24},(_,i)=>({address:"mint-"+i,symbol:"T"+i,eligible:true,score:80,
    liquidity:i===0?50000:500000,volumeLiquidityRatio:i===0?10:2,buyRatio24h:.5,
    priceChanges:{oneHour:-1,sixHours:1}}));
  const result=await runScanner({riskManager,scanner:async()=>tokens});
  const weak=result.approved.find(token=>token.address==="mint-0");
  assert.ok(weak);
  assert.equal(weak.regimeRankingPenalty,6);
});

test("scanner wires read-only advanced intelligence feeds and reports provider failures", async () => {
  const riskManager = fakeRiskManager();
  const provider = { collect: async () => ({
    walletNetwork: { wallets: [{ address: "holder-a" }], edges: [] },
    onChainEvents: [{ type: "LARGE_HOLDER_TRANSFER", timestamp: Date.now(), mint: "mint-a" }],
    correlationPairs: [{ assetA: "mint-a", assetB: "mint-b", correlation: 0.82 }],
    providerHealth: { status: "PARTIAL", providers: { solanaRpc: { status: "AVAILABLE" } } }
  }) };
  const result = await runScanner({ riskManager, scanner: async () => [],
    advancedIntelligenceProvider: provider });
  assert.equal(result.walletNetwork.wallets.length, 1);
  assert.equal(result.onChainEvents.length, 1);
  assert.equal(result.correlationPairs[0].correlation, 0.82);
  assert.equal(result.advancedProviderHealth.status, "PARTIAL");

  const failed = await runScanner({ riskManager: fakeRiskManager(), scanner: async () => [],
    advancedIntelligenceProvider: { collect: async () => { throw new Error("provider unavailable"); } } });
  assert.equal(failed.advancedProviderHealth.status, "FAILED");
  assert.match(failed.advancedProviderHealth.reason, /provider unavailable/);

  const incomplete = await runScanner({ riskManager: fakeRiskManager(), scanner: async () => [],
    advancedIntelligenceProvider: { collect: async () => ({}) } });
  assert.equal(incomplete.advancedProviderHealth.status, "INVALID_PROVIDER_HEALTH");
  assert.deepEqual(incomplete.walletNetwork, { wallets: [], edges: [] });

  const disabled = await runScanner({ riskManager: fakeRiskManager(), scanner: async () => [],
    advancedIntelligenceProvider: null });
  assert.equal(disabled.advancedProviderHealth.status, "UNAVAILABLE");
});

test("scanner only approves eligible tokens that pass persistent risk checks", async () => {
  const riskManager = fakeRiskManager({ rejectMint: "mint-blocked" });
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { address: "mint-good", symbol: "GOOD", eligible: true, score: 90 },
      { address: "mint-blocked", symbol: "BLOCK", eligible: true, score: 95 },
      { address: "mint-bad", symbol: "BAD", eligible: false, rejectionReasons: ["LOW_LIQUIDITY"] }
    ]
  });

  assert.deepEqual(result.approved.map(token => token.address), ["mint-good"]);
  assert.equal(result.approved[0].suggestedPositionSize, 20);
  assert.equal(result.approved[0].executionStatus, "NOT_EXECUTED");
  assert.equal(result.rejected.length, 2);
  assert.match(result.rejected[0].reason, /DAILY_LOSS_LIMIT/);
  assert.match(result.rejected[1].reason, /LOW_LIQUIDITY/);
});



test("early-entry classification does not block scanner and portfolio-approved candidates", async () => {
  const riskManager = fakeRiskManager();
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { address: "mint-no-metadata", symbol: "UNKNOWN", eligible: true, score: 99 },
      { address: "mint-qualified", symbol: "QUALIFIED", eligible: true, score: 90,
        earlyEntry: { eligible: true, reasons: [] } },
      { address: "mint-standard", symbol: "STANDARD", eligible: true, score: 80,
        earlyEntry: { eligible: false, reasons: ["EARLY_ENTRY_PAIR_AGE_OVER_48H_OR_UNKNOWN"] } }
    ]
  });

  assert.deepEqual(result.entryCandidates.map(token => token.address), [
    "mint-no-metadata", "mint-qualified", "mint-standard"
  ]);
  assert.deepEqual(result.earlyEntryQualifiedCandidates.map(token => token.address), [
    "mint-qualified"
  ]);
  assert.deepEqual(result.earlyEntryNotQualified.map(item => item.reason), [
    "EARLY_ENTRY_METADATA_MISSING",
    "EARLY_ENTRY_NOT_QUALIFIED"
  ]);
  assert.deepEqual(result.entryGateRejected, []);
});

test("startup safely uses initialized state when optional risk-manager APIs are absent", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-minimal-risk-manager-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const initialState = {
    openPositions: 0,
    exposureUsd: 0,
    dailyLossUsd: 0,
    tradingHalted: false
  };
  const riskManager = {
    async init() { return initialState; },
    async canOpen() { return { ok: true }; }
  };
  let preflightCalled = false;
  let executorCalled = false;
  const tokens = [];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: { complete: true, requestedTokens: 0, totalBatches: 0, completedBatches: 0 }
  });

  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    reportPath: path.join(dir, "report.json"),
    candidatePreflight: async input => {
      preflightCalled = true;
      assert.deepEqual(input.candidates, []);
      return { mode: "EMPTY_CANDIDATE_SET", checked: 0, results: [] };
    },
    liveCandidateExecutor: async input => {
      executorCalled = true;
      assert.deepEqual(input.candidates, []);
      return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [] };
    }
  });

  assert.equal(preflightCalled, true);
  assert.equal(executorCalled, true);
  assert.deepEqual(result.report.risk, initialState);
  assert.equal(result.report.positions.warning, "POSITION_MONITOR_NOT_RUN");
});

test("startup initializes persistent risk state before scanning", async () => {
  const riskManager = fakeRiskManager();
  let scanCalled = false;
  const result = await startBot({
    riskManager,
    scanner: async () => {
      assert.equal(riskManager.initialized, true);
      scanCalled = true;
      return [];
    }
  });

  assert.equal(scanCalled, true);
  assert.equal(result.approved.length, 0);
  assert.equal(result.state.openPositions, 1);
});


test("startup sends risk-approved scanner candidates through the quote preflight", async () => {
  const riskManager = fakeRiskManager();
  let preflightInput = null;
  const result = await startBot({
    riskManager,
    scanner: async () => {
      const tokens = [
        { address: "mint-ready", symbol: "READY", eligible: true, score: 91,
          earlyEntry: { eligible: true, reasons: [] } }
      ];
      Object.defineProperty(tokens, "marketDataCoverage", {
        value: { complete: true, requestedTokens: 1, totalBatches: 1,
          completedBatches: 1, failedBatchCount: 0 }
      });
      return tokens;
    },
    candidatePreflight: async input => {
      preflightInput = input;
      return {
        mode: "QUOTE_ONLY_PREFLIGHT",
        checked: 1,
        results: [{ mint: "mint-ready", execution: "NOT_EXECUTED" }]
      };
    }
  });

  assert.deepEqual(preflightInput.candidates.map(token => token.address), ["mint-ready"]);
  assert.equal(preflightInput.riskManager, riskManager);
  assert.ok(preflightInput.executor);
  assert.ok(preflightInput.mintSafetyChecker);
  assert.equal(result.preflight.mode, "QUOTE_ONLY_PREFLIGHT");
  assert.equal(result.preflight.results[0].execution, "NOT_EXECUTED");
});


test("run report records sanitized quote-only outcomes and explicitly records no execution", () => {
  const { buildRunReport } = require("../bot");
  const report = buildRunReport({
    scan: {
      approved: [{ address: "mint-a" }],
      rejected: [{ symbol: "BAD" }]
    },
    preflight: {
      mode: "SWAP_V2_QUOTE_PREFLIGHT",
      checked: 1,
      skipped: 0,
      results: [{
        mint: "mint-a",
        symbol: "GOOD",
        mode: "QUOTE_ONLY",
        estimatedTokenOut: "12345",
        estimatedUsdcBack: 19.4,
        roundTripLossPercent: 3,
        execution: "NOT_EXECUTED"
      }]
    },
    positionMonitoring: { checked: 0, results: [] },
    state: { openPositions: 0, dailyLossUsd: 0, tradingHalted: false },
    timestamp: "2026-12-16T00:00:00.000Z"
  });

  assert.equal(report.mode, "SWAP_V2_QUOTE_PREFLIGHT");
  assert.equal(report.scan.scanned, 2);
  assert.equal(report.preflight.results[0].execution, "NOT_EXECUTED");
  assert.equal(report.safety.transactionsSubmitted, false);
  assert.equal(report.safety.swapTransactionsSubmitted, false);
  assert.equal(JSON.stringify(report).includes("planHash"), false);
});


test("run report exposes auditable recent performance and mark-quality metrics", () => {
  const { buildRunReport } = require("../bot");
  const report = buildRunReport({
    scan: { approved: [], rejected: [] },
    preflight: { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, skipped: 0, results: [] },
    positionMonitoring: { checked: 1, results: [] },
    liveExecution: { submitted: 0, results: [] },
    state: {
      openPositions: 1,
      dailyLossUsd: 1,
      tradingHalted: false,
      trackedRealizedPnlUsd: -2.5,
      trackedRealizedPnlBaselineAt: "2026-12-16T00:00:00.000Z",
      totalClosedTradeCount: 3,
      recentClosedTrades: [
        { realizedPnlUsd: 2 },
        { realizedPnlUsd: -1 }
      ],
      openCostUsd: 20,
      unrealizedPnlUsd: -0.5,
      dailyRealizedPlusUnrealizedPnlUsd: -1,
      staleMarkCount: 0,
      oldestMarkAgeSeconds: 12,
      worstOpenPositionDrawdownPercent: 8.5
    }
  });
  assert.equal(report.performance.trackedRealizedPnlUsd, -2.5);
  assert.equal(report.performance.totalClosedTradeCount, 3);
  assert.equal(report.performance.recentClosedTradeSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeWinRate, 0.5);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 1);
  assert.equal(report.performance.worstOpenPositionDrawdownPercent, 8.5);
  assert.equal(report.performance.staleMarkCount, 0);
});

test("scanner run reports the adaptive intelligence state without changing safety gates", async () => {
  const riskManager = fakeRiskManager();
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { address: "ranked", symbol: "RANK", eligible: true, score: 80, liquidity: 50000,
        volumeLiquidityRatio: 1, buyRatio24h: 0.6, transactions24h: 500, pairQuality: 70,
        priceChanges: { fiveMinutes: 1, oneHour: 3 }, activity: { oneHour: { buyRatio: 0.6 } } }
    ]
  });
  assert.equal(result.approved.length, 1);
  assert.ok(result.approved[0].learningFeatures);
  assert.ok(Number.isFinite(result.approved[0].brainScore));
  assert.ok(Number.isSafeInteger(result.intelligence.examples) && result.intelligence.examples >= 0);
});


test("run report summarizes round-trip quote quality without changing execution decisions", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: {
      mode: "QUOTE_ONLY", checked: 2, skipped: 0,
      results: [
        { mode: "QUOTE_ONLY", roundTripLossPercent: 1.25 },
        { mode: "REJECTED", reason: "ROUND_TRIP_QUOTE_COST_EXCEEDS_5_PERCENT", roundTripLossPercent: 5.5 }
      ]
    },
    liveExecution: { results: [], submitted: 0 },
    state: {}
  });
  assert.equal(report.preflight.quoteQuality.resultCount, 2);
  assert.equal(report.preflight.quoteQuality.roundTripLossSamples, 2);
  assert.equal(report.preflight.quoteQuality.averageRoundTripLossPercent, 3.375);
  assert.equal(report.preflight.quoteQuality.worstRoundTripLossPercent, 5.5);
  assert.equal(report.preflight.quoteQuality.quoteRejections, 1);
  assert.equal(report.preflight.quoteQuality.roundTripRejected, 1);
});

test("run report exposes bounded candidate-memory and acceleration diagnostics", () => {
  const report = buildRunReport({
    scan: {
      approved: [{
        marketAcceleration: {
          sampleAgeSeconds: 60,
          volumeGrowthPercent: 25,
          transactionGrowthPercent: 50,
          liquidityGrowthPercent: 10
        }
      }],
      rejected: [],
      memoryDiagnostics: { observed: 20, compared: 8, unchangedRejected: 4, retainedTokens: 20 }
    },
    preflight: { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, skipped: 0, results: [] },
    state: { openPositions: 0 }
  });
  assert.deepEqual(report.scan.candidateMemory, {
    observed: 20, compared: 8, unchangedRejected: 4, retainedTokens: 20
  });
  assert.deepEqual(report.scan.marketAcceleration, {
    candidatesWithHistory: 1,
    averageVolumeGrowthPercent: 25,
    averageTransactionGrowthPercent: 50,
    averageLiquidityGrowthPercent: 10
  });
});

test("run report persists a bounded near-miss diagnostic without changing approvals", () => {
  const { buildRunReport } = require("../bot");
  const nearMisses = [{
    symbol: "CLOSE",
    address: "mint-close",
    liquidityUsd: 9000,
    volume24hUsd: 8000000,
    transactions24h: 100,
    buyRatio24h: 0.6,
    fiveMinuteChangePercent: 1,
    score: 75,
    rejectionCount: 2,
    rejectionReasons: ["LOW_LIQUIDITY", "LOW_24H_VOLUME"],
    volumeVsMinimum: 0.8,
    liquidityVsMinimum: 0.9,
    transactionsVsMinimum: 2
  }];
  const report = buildRunReport({
    scan: { approved: [], rejected: [{ symbol: "CLOSE", reason: "LOW_LIQUIDITY, LOW_24H_VOLUME" }], nearMisses },
    preflight: { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, skipped: 0, results: [] },
    positionMonitoring: { checked: 0, results: [] },
    liveExecution: { submitted: 0, results: [] },
    state: { openPositions: 0, dailyLossUsd: 0, tradingHalted: false },
    timestamp: "2026-12-16T00:00:00.000Z"
  });

  assert.equal(report.scan.approved, 0);
  assert.equal(report.scan.nearMisses.length, 1);
  assert.equal(report.scan.nearMisses[0].symbol, "CLOSE");
});


test("run report exposes bounded early-entry evidence and exact rejection reasons", () => {
  const earlyEntryDiagnostics = Array.from({ length: 1_100 }, (_, index) => ({
    symbol: index === 0 ? "YOUNG" : `YOUNG-${index}`,
    mint: `mint-young-${index}`,
    pairAddress: `pair-young-${index}`,
    pairAgeStatus: "NEW_LAUNCH",
    ageHours: 2.5 + index,
    liquidityUsd: 120000,
    volume24hUsd: 45000,
    volume5mUsd: 14000,
    transactions5m: 38,
    buyRatio5m: 0.66,
    volume1hUsd: 82000,
    transactions1h: 170,
    buyRatio1h: 0.61,
    buyRatio24h: 0.59,
    fiveMinuteChangePercent: 2.1,
    oneHourChangePercent: 8.4,
    sixHourChangePercent: 18,
    earlyEntryEligible: false,
    earlyEntryScore: 0,
    scannerScore: 78,
    eligible: false,
    rejectionReasons: ["LOW_24H_VOLUME", "EARLY_ENTRY_1H_VOLUME_BELOW_100000"],
    earlyEntryRejectionReasons: ["EARLY_ENTRY_1H_VOLUME_BELOW_100000"]
  }));
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      selectionDiagnostics: { earlyEntryCandidates: earlyEntryDiagnostics },
      earlyEntryDiagnostics
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.equal(report.scan.earlyEntryDiagnostics.length, 1_000);
  assert.equal(report.scan.earlyEntryDiagnostics[999].symbol, "YOUNG-999");
  assert.equal(report.scan.earlyEntryDiagnostics[0].volume5mUsd, 14000);
  assert.equal(report.scan.earlyEntryDiagnostics[0].transactions5m, 38);
  assert.equal(report.scan.earlyEntryDiagnostics[0].earlyEntryRejectionReasons[0],
    "EARLY_ENTRY_1H_VOLUME_BELOW_100000");
  assert.equal(report.scan.selectionDiagnostics.earlyEntryCandidates.length, 1_100);
  assert.equal(report.scan.selectionDiagnostics.earlyEntryCandidates[0].symbol, "YOUNG");
});

test("scanner selection diagnostics retain 1000 early-entry candidates", async () => {
  const tokens = Array.from({ length: 1_100 }, (_, index) => ({
    address: `mint-${index}`,
    symbol: `TOKEN-${index}`,
    eligible: false,
    score: 300 - index,
    liquidity: 100000,
    volume24h: 50000,
    earlyEntry: {
      eligible: false,
      score: 0,
      ageHours: index + 1,
      evidence: { volume5mUsd: 3000, transactions5m: 12, buyRatio5m: 0.6 },
      reasons: ["EARLY_ENTRY_TEST_REJECTION"]
    }
  }));
  const originalLog = console.log;
  let result;
  try {
    console.log = () => {};
    result = await runScanner({ riskManager: fakeRiskManager(), scanner: async () => tokens });
  } finally {
    console.log = originalLog;
  }
  assert.equal(result.selectionDiagnostics.earlyEntryCandidates.length, 1_000);
  assert.equal(new Set(result.selectionDiagnostics.earlyEntryCandidates.map(item => item.mint)).size, 1_000);
});

test("zero-token scans preserve discovery coverage through the run report", async () => {
  const { emptyScanResult } = require("../scanner");
  const { buildRunReport } = require("../bot");
  const coverage = {
    target: 1000, rawEntries: 0, uniqueBeforeCap: 0,
    selectedUnique: 0, shortfall: 1000, capReached: false, sources: []
  };
  const result = await runScanner({
    riskManager: fakeRiskManager(),
    scanner: async () => emptyScanResult(coverage)
  });
  assert.deepEqual(result.discoveryCoverage, coverage);
  const report = buildRunReport({
    scan: result,
    preflight: { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, skipped: 0, results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: { openPositions: 0 }
  });
  assert.deepEqual(report.scan.discoveryCoverage, coverage);
});


test("run report preserves discovery feed diagnostics and market-data batch coverage", async () => {
  const { buildRunReport } = require("../bot");
  const tokens = [];
  const discoveryCoverage = { target: 1000, selectedUnique: 0, shortfall: 1000 };
  const discoveryDiagnostics = [
    { source: "JUPITER_TOPTRADED_1H", status: "SUCCESS", count: 100, error: null },
    { source: "JUPITER_TOPTRADING_5M", status: "FAILED", count: 0, error: "HTTP 503" }
  ];
  const marketDataCoverage = {
    requestedTokens: 1000, totalBatches: 34, completedBatches: 32,
    failedBatchCount: 2, receivedPairs: 812, complete: false
  };
  Object.defineProperties(tokens, {
    discoveryCoverage: { value: discoveryCoverage },
    discoveryDiagnostics: { value: discoveryDiagnostics },
    marketDataCoverage: { value: marketDataCoverage }
  });
  const result = await runScanner({
    riskManager: fakeRiskManager(),
    scanner: async () => tokens
  });
  assert.deepEqual(result.discoveryDiagnostics, discoveryDiagnostics);
  assert.deepEqual(result.marketDataCoverage, marketDataCoverage);
  const report = buildRunReport({
    scan: result,
    preflight: { mode: "SWAP_V2_QUOTE_PREFLIGHT", checked: 0, skipped: 0, results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: { openPositions: 0 }
  });
  assert.deepEqual(report.scan.discoveryDiagnostics, discoveryDiagnostics);
  assert.deepEqual(report.scan.marketDataCoverage, marketDataCoverage);
  assert.deepEqual(report.dataQuality, {
    discoverySourcesReported: 2,
    failedDiscoverySources: 1,
    invalidDiscoverySources: 0,
    partialDiscoverySources: 0,
    skippedDiscoverySources: 0,
    marketDataComplete: false,
    marketCoverageIntelligence: {
      status: "INCOMPLETE", complete: false, integrity: "CONSISTENT",
      requestedTokens: 1000, receivedPairs: 812, matchedTokens: null, noPairTokens: null, unresolvedTokens: null,
      failedBatches: 2, recoveredBatches: null, fallbackRequested: null, fallbackResolved: null, fallbackNoPair: null,
      fallbackPending: null, fallbackFailed: null, malformedPairCount: null,
      ratios: { pairRowsPerRequestedToken: 0.812, matchedFromRequested: null, fallbackResolution: null },
      anomalies: []
    },
    marketDataFailedBatches: 2,
    candidateUniverseRegime: "UNKNOWN",
    regimeEntryGateApplied: false,
    invalidMarketMetricCandidates: 0,
    pendingEntriesByStatus: null,
    pendingEntriesRequiringReconciliation: null,
    stalePendingEntryCount: null,
    oldestPendingEntryAgeSeconds: null
  });
});


test("run report surfaces discovery and market-data quality failures explicitly", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      discoveryDiagnostics: [
        { source: "DEX_LATEST", status: "FAILED", count: 0, error: "HTTP 503" },
        { source: "JUPITER_RECENT", status: "SKIPPED_NO_API_KEY", count: 0, error: null },
        { source: "TRENDING_META", status: "PARTIAL", count: 4, error: "1 meta detail request failed" },
        { source: "JUPITER_TOP", status: "INVALID_RESPONSE", count: 0, error: "unexpected payload" }
      ],
      marketDataCoverage: {
        requestedTokens: 100,
        totalBatches: 4,
        completedBatches: 3,
        failedBatchCount: 1,
        complete: false
      }
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.deepEqual(report.dataQuality, {
    discoverySourcesReported: 4,
    failedDiscoverySources: 1,
    invalidDiscoverySources: 1,
    partialDiscoverySources: 1,
    skippedDiscoverySources: 1,
    marketDataComplete: false,
    marketCoverageIntelligence: {
      status: "INCOMPLETE", complete: false, integrity: "CONSISTENT",
      requestedTokens: 100, receivedPairs: null, matchedTokens: null, noPairTokens: null, unresolvedTokens: null,
      failedBatches: 1, recoveredBatches: null, fallbackRequested: null, fallbackResolved: null, fallbackNoPair: null,
      fallbackPending: null, fallbackFailed: null, malformedPairCount: null,
      ratios: { pairRowsPerRequestedToken: null, matchedFromRequested: null, fallbackResolution: null },
      anomalies: []
    },
    marketDataFailedBatches: 1,
    candidateUniverseRegime: "UNKNOWN",
    regimeEntryGateApplied: false,
    invalidMarketMetricCandidates: null,
    pendingEntriesByStatus: null,
    pendingEntriesRequiringReconciliation: null,
    stalePendingEntryCount: null,
    oldestPendingEntryAgeSeconds: null
  });
});


test("incomplete market-data coverage blocks new-entry preflight and execution", async () => {
  const riskManager = fakeRiskManager();
  const tokens = [];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: {
      requestedTokens: 100, totalBatches: 4, completedBatches: 3,
      failedBatchCount: 1, fallbackFailedCount: 0, receivedPairs: 75, complete: false
    }
  });
  let preflightCalled = false;
  let liveExecutorCalled = false;
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    candidatePreflight: async () => {
      preflightCalled = true;
      throw new Error("preflight must not run");
    },
    liveCandidateExecutor: async () => {
      liveExecutorCalled = true;
      return { mode: "BLOCKED", submitted: 0, results: [], noTransactionsSubmitted: true };
    }
  });
  assert.equal(preflightCalled, false);
  assert.equal(liveExecutorCalled, false);
  assert.equal(result.preflight.mode, "SWAP_V2_PREFLIGHT_BLOCKED");
  assert.equal(result.preflight.warning, "PREDATOR_EMERGENCY_SHIELD_BLOCKED");
  assert.ok(result.liveExecution.blockers.includes("MARKET_DATA_PROVIDER_FAILURE"));
  assert.equal(result.liveExecution.mode, "LIVE_EXECUTION_BLOCKED_EMERGENCY_SHIELD");
  assert.equal(result.liveExecution.submitted, 0);
  assert.equal(result.liveExecution.noTransactionsSubmitted, true);
});


test("partial global coverage allows only candidates with verified pair and short-window data", () => {
  const verified = {
    address: "mint-verified",
    pairAddress: "pool-verified",
    price: 0.001,
    liquidityMetricsValid: true,
    marketMetricsValid: true,
    activity: {
      fiveMinutes: { valid: true, volume: 500, transactions: 8 },
      oneHour: { valid: true, volume: 3000, transactions: 40 }
    }
  };
  const unverified = {
    address: "mint-unverified",
    pairAddress: "pool-unverified",
    price: 0.001,
    liquidityMetricsValid: false,
    marketMetricsValid: false,
    activity: {
      fiveMinutes: { valid: false },
      oneHour: { valid: true }
    }
  };
  const gate = assessCandidateMarketData([verified, unverified], {
    complete: false,
    requestedTokens: 1300,
    unresolvedTokens: 79,
    failedBatchCount: 0,
    fallbackFailedCount: 0
  });
  assert.equal(gate.allowNewEntries, true);
  assert.equal(gate.status, "CANDIDATE_SCOPED_PARTIAL");
  assert.deepEqual(gate.candidates, [verified]);
  assert.equal(gate.rejected.length, 1);
  assert.equal(gate.rejected[0].reason, "CANDIDATE_MARKET_DATA_UNVERIFIED");
});

test("partial coverage with verified candidates reaches quote preflight and live executor", async () => {
  const riskManager = fakeRiskManager();
  const tokens = [{
    address: "mint-verified",
    pairAddress: "pool-verified",
    symbol: "VERIFIED",
    price: 0.001,
    liquidityMetricsValid: true,
    marketMetricsValid: true,
    activity: {
      fiveMinutes: { valid: true, volume: 500, transactions: 8 },
      oneHour: { valid: true, volume: 3000, transactions: 40 }
    },
    eligible: true,
    score: 90
  }];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: {
      complete: false,
      requestedTokens: 1300,
      unresolvedTokens: 79,
      failedBatchCount: 0,
      fallbackFailedCount: 0
    }
  });
  Object.defineProperty(tokens, "scannerHealth", {
    value: {
      marketDataComplete: false,
      failedMarketBatches: 0,
      fallbackFailures: 0,
      durationMs: 1000,
      discoveryFeedCount: 10,
      discoveryFeedFailures: 0
    }
  });
  let preflightMints = [];
  let executionMints = [];
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    candidatePreflight: async input => {
      preflightMints = input.candidates.map(item => item.address);
      return {
        mode: "QUOTE_ONLY_PREFLIGHT",
        checked: input.candidates.length,
        results: input.candidates.map(item => ({
          mint: item.address, mode: "QUOTE_ONLY", execution: "NOT_EXECUTED"
        }))
      };
    },
    liveCandidateExecutor: async input => {
      executionMints = input.candidates.map(item => item.address);
      return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [] };
    }
  });
  assert.deepEqual(preflightMints, ["mint-verified"]);
  assert.deepEqual(executionMints, ["mint-verified"]);
  assert.equal(result.marketDataCandidateGate.status, "CANDIDATE_SCOPED_PARTIAL");
  assert.equal(result.preflight.checked, 1);
  assert.equal(result.liveExecution.submitted, 0);
});

test("run report separates successful, failed and ambiguous submitted transactions", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [] },
    preflight: { results: [] },
    liveExecution: {
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_CONFIRMED_FAILED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" }
      ]
    },
    positionMonitoring: {
      checked: 1,
      results: [{ execution: "SWAP_V2_SELL_CONFIRMED" }]
    },
    state: {}
  });
  assert.equal(report.safety.transactionsSubmitted, true);
  assert.equal(report.safety.swapTransactionsSubmitted, true);
  assert.equal(report.safety.successfulTransactions, 2);
  assert.equal(report.safety.failedTransactions, 1);
  assert.equal(report.safety.ambiguousTransactions, 1);
});


test("startup refuses persistent position monitoring without an explicitly expected wallet", async () => {
  const previousWallet = process.env.EXPECTED_WALLET;
  delete process.env.EXPECTED_WALLET;
  try {
    const riskManager = fakeRiskManager();
    riskManager.getPositions = async () => [];
    await assert.rejects(
      startBot({ riskManager, scanner: async () => [] }),
      /EXPECTED_WALLET_REQUIRED/
    );
  } finally {
    if (previousWallet === undefined) delete process.env.EXPECTED_WALLET;
    else process.env.EXPECTED_WALLET = previousWallet;
  }
});


test("startup monitors existing positions before a read-only scan when a wallet is configured", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-bot-monitor-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const previousWallet = process.env.EXPECTED_WALLET;
  process.env.EXPECTED_WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
  t.after(() => {
    if (previousWallet === undefined) delete process.env.EXPECTED_WALLET;
    else process.env.EXPECTED_WALLET = previousWallet;
  });

  const riskManager = fakeRiskManager();
  riskManager.getPositions = async () => [];
  riskManager.updateMark = async () => {};
  riskManager.markExitPending = async () => {};
  riskManager.clearExitPending = async () => {};
  riskManager.recordClose = async () => {};
  const tokens = [];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: { requestedTokens: 0, totalBatches: 0, completedBatches: 0, failedBatchCount: 0, complete: false }
  });
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    reportPath: path.join(dir, "latest-run-report.json"),
    liveCandidateExecutor: async () => ({
      mode: "READ_ONLY_DISABLED", submitted: 0, results: [], noTransactionsSubmitted: true
    })
  });
  assert.equal(result.positionMonitoring.checked, 0);
  assert.deepEqual(result.positionMonitoring.results, []);
  assert.equal(result.positionMonitoring.warning, "NO_OPEN_POSITIONS");
  assert.equal(result.positionMonitoring.sellOperations.status, "HEALTHY");
  assert.equal(result.preflight.mode, "SWAP_V2_PREFLIGHT_BLOCKED");
  assert.equal((await fs.stat(path.join(dir, "latest-run-report.json"))).isFile(), true);
});


test("scanner handles optional ledger APIs and malformed or rejected candidates without approving them", async () => {
  const riskManager = {
    async canOpen({ mint }) {
      if (mint === "risk-null") return null;
      return { ok: false, reason: "" };
    }
  };
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { symbol: "NO_ADDRESS", eligible: true, volume24h: "bad", liquidity: null, activity: {} },
      { address: "NOT_ELIGIBLE", symbol: "", eligible: false, rejectionReasons: [], activity: {} },
      { address: "risk-null", eligible: true, volumeTier: "", score: "bad", activity: {} },
      { address: "RISK_FALSE", eligible: true, volumeTier: "QUALIFIED", transactions24h: 0, activity: {} }
    ]
  });
  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 4);
  assert.equal(result.rejected[0].symbol, "NO_ADDRESS");
  assert.deepEqual(result.rejected.map(item => item.reason).sort(), [
    "PERSISTENT_RISK_REJECTED",
    "PERSISTENT_RISK_REJECTED",
    "SCANNER_REJECTED",
    "SCANNER_REJECTED"
  ].sort());
  assert.equal(result.state, null);
});

test("run report exercises safe defaults for absent optional diagnostics and malformed optional arrays", () => {
  const report = buildRunReport({
    scan: {
      approved: [
        { volumeTier: "PREMIUM" },
        { volumeTier: "QUALIFIED" },
        { volumeTier: "EXPLORATORY" }
      ],
      rejected: [
        {},
        { reason: "" },
        { reason: "LOW_LIQUIDITY, , LOW_VOLUME" }
      ],
      discoveryDiagnostics: "not-an-array",
      nearMisses: "not-an-array",
      marketDataCoverage: null
    },
    preflight: { results: "not-an-array", checked: -1, skipped: -1 },
    positionMonitoring: null,
    liveExecution: null,
    state: null
  });
  assert.deepEqual(report.scan.approvedByTier, { premium: 1, qualified: 1, exploratory: 1 });
  assert.deepEqual(report.scan.nearMisses, []);
  assert.deepEqual(report.scan.discoveryDiagnostics, []);
  assert.deepEqual(report.scan.rejectionReasonCounts, [
    ["UNKNOWN_REJECTION", 2],
    ["LOW_LIQUIDITY", 1],
    ["LOW_VOLUME", 1]
  ]);
  assert.equal(report.preflight.mode, "NOT_RUN");
  assert.equal(report.preflight.checked, 0);
  assert.equal(report.preflight.skipped, 0);
  assert.deepEqual(report.preflight.results, []);
  assert.deepEqual(report.positions, { checked: 0, results: [], warning: "POSITION_MONITOR_NOT_RUN" });
  assert.equal(report.liveOrders.mode, "LIVE_EXECUTION_DISABLED");
  assert.equal(report.dataQuality.marketDataComplete, null);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
  assert.equal(report.performance.trackedRealizedPnlUsd, null);
  assert.equal(report.risk, null);
  assert.equal(report.safety.transactionsSubmitted, false);
});

test("run report sanitizes partial preflight records and classifies all safety outcomes", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ volumeTier: "OTHER" }],
      rejected: [{ reason: "A, B" }],
      tierCounts: { premium: 2, qualified: 3, exploratory: 4 },
      discoveryDiagnostics: [
        { status: "DISABLED" },
        { status: "SKIPPED_RATE_LIMIT" },
        { status: "SUCCESS" }
      ],
      marketDataCoverage: { complete: true, failedBatchCount: "unknown" },
      nearMisses: Array.from({ length: 25 }, (_, i) => ({ i }))
    },
    preflight: {
      mode: "", checked: 0, skipped: 0,
      results: [{
        mint: "", symbol: "", mode: "", reason: "",
        estimatedTokenOut: "", estimatedUsdcBack: "19",
        roundTripLossPercent: NaN, entryTiming: null, rugRisk: null, execution: ""
      }]
    },
    liveExecution: {
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED" },
        { status: "SELL_CONFIRMED_FAILED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" },
        { status: 123 }
      ]
    },
    positionMonitoring: {
      results: [
        { execution: "SWAP_V2_SELL_CONFIRMED" },
        { execution: "SELL_OUTCOME_UNKNOWN_HOLD" }
      ]
    },
    state: {
      totalClosedTradeCount: 2,
      recentClosedTrades: [{ realizedPnlUsd: "bad" }, { realizedPnlUsd: 3 }],
      trackedRealizedPnlUsd: "bad",
      openCostUsd: "bad",
      unrealizedPnlUsd: 1,
      dailyRealizedPlusUnrealizedPnlUsd: "bad",
      staleMarkCount: 1.5,
      oldestMarkAgeSeconds: "bad",
      worstOpenPositionDrawdownPercent: "bad"
    }
  });
  assert.equal(report.scan.approvedByTier.premium, 2);
  assert.equal(report.scan.nearMisses.length, 20);
  assert.equal(report.preflight.mode, "NOT_RUN");
  assert.equal(report.preflight.results[0].symbol, "UNKNOWN");
  assert.equal(report.preflight.results[0].estimatedUsdcBack, null);
  assert.equal(report.preflight.results[0].roundTripLossPercent, null);
  assert.equal(report.dataQuality.skippedDiscoverySources, 2);
  assert.equal(report.dataQuality.marketDataFailedBatches, null);
  assert.equal(report.performance.recentClosedTradeWinRate, 1);
  assert.equal(report.performance.recentClosedTradeSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 1);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 1);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 3);
  assert.equal(report.performance.recentClosedTradeSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 1);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 1);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 3);
  assert.equal(report.performance.trackedRealizedPnlUsd, null);
  assert.equal(report.performance.staleMarkCount, null);
  assert.equal(report.safety.successfulTransactions, 2);
  assert.equal(report.safety.failedTransactions, 2);
  assert.equal(report.safety.ambiguousTransactions, 2);
});

test("writeRunReport creates parent directories and atomically writes a private report", async t => {
  const { writeRunReport } = require("../bot");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-report-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "nested", "reports", "run.json");
  const returned = await writeRunReport({ safe: true }, target);
  assert.equal(returned, target);
  assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { safe: true });
  const stat = await fs.stat(target);
  assert.equal(stat.isFile(), true);
  await assert.rejects(fs.stat(target + ".tmp"), { code: "ENOENT" });
});

test("writeRunReport isolates concurrent temporary files and leaves one complete report", async t => {
  const { writeRunReport } = require("../bot");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-report-concurrent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "run.json");
  const reports = Array.from({ length: 12 }, (_, index) => ({
    writer: index,
    payload: "x".repeat(20_000 + index)
  }));
  const returned = await Promise.all(reports.map(report => writeRunReport(report, target)));
  assert.deepEqual(returned, reports.map(() => target));
  const saved = JSON.parse(await fs.readFile(target, "utf8"));
  assert.ok(reports.some(report => JSON.stringify(report) === JSON.stringify(saved)));
  const files = await fs.readdir(dir);
  assert.deepEqual(files, ["run.json"]);
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
});


test("force-exit-only startup writes its report and never invokes scanner or buy preflight", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-exit-only-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "run.json");
  const script = `
    const { startBot } = require("./bot");
    const riskManager = {
      async init() { return this.snapshot(); },
      snapshot() { return { openPositions: 0, exposureUsd: 0, dailyLossUsd: 0, tradingHalted: false }; }
    };
    startBot({
      riskManager,
      scanner: async () => { throw new Error("SCANNER_MUST_NOT_RUN"); },
      candidatePreflight: async () => { throw new Error("BUY_PREFLIGHT_MUST_NOT_RUN"); },
      reportPath: process.env.REPORT_PATH
    }).then(result => {
      console.log("FORCE_EXIT_RESULT=" + JSON.stringify({
        approved: result.approved.length,
        rejected: result.rejected.length,
        preflightMode: result.preflight.mode,
        liveMode: result.liveExecution.mode,
        noTransactionsSubmitted: result.liveExecution.noTransactionsSubmitted,
        reportSaved: result.report.scan.scanned === 0
      }));
    }).catch(error => {
      console.error(error.stack || error.message);
      process.exitCode = 1;
    });
  `;
  const child = spawnSync(process.execPath, ["-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      PREDATOR_X_FORCE_EXIT_ALL: "true",
      PREDATOR_X_LIVE_TRADING_ENABLED: "false",
      PREDATOR_X_LIVE_CONFIRMATION: "",
      EXPECTED_WALLET: "",
      REPORT_PATH: reportPath
    }
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const marker = child.stdout.split(/[\r\n]+/).find(line => line.startsWith("FORCE_EXIT_RESULT="));
  assert.ok(marker, child.stdout);
  assert.deepEqual(JSON.parse(marker.slice("FORCE_EXIT_RESULT=".length)), {
    approved: 0,
    rejected: 0,
    preflightMode: "EXIT_ALL_ONLY",
    liveMode: "EXIT_ALL_ONLY_NO_BUYS",
    noTransactionsSubmitted: true,
    reportSaved: true
  });
  const report = JSON.parse(await fs.readFile(reportPath, "utf8"));
  assert.equal(report.liveOrders.mode, "EXIT_ALL_ONLY_NO_BUYS");
  assert.equal(report.safety.transactionsSubmitted, false);
});


test("configuration validation exercises each fail-closed limit and confirmation guard", () => {
  const base = { ...CONFIG };
  assert.throws(() => validateConfig({
    config: { ...base, bankrollUSD: 0 }
  }), /Invalid bankroll or trade size/);
  assert.throws(() => validateConfig({
    config: { ...base, tradeSizeUSD: 101 }
  }), /Trade size exceeds bankroll/);
  assert.throws(() => validateConfig({
    config: { ...base, stopLossPercent: 0 }
  }), /Invalid exit thresholds/);
  assert.throws(() => validateConfig({
    config: { ...base, minLiquidity: base.minLiquidity + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minVolume24h: base.minVolume24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minQualifiedVolume24h: base.minQualifiedVolume24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minQualifiedLiquidity: base.minQualifiedLiquidity + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minQualifiedTransactions24h: base.minQualifiedTransactions24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minExploratoryVolume24h: base.minExploratoryVolume24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minExploratoryLiquidity: base.minExploratoryLiquidity + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minExploratoryTransactions24h: base.minExploratoryTransactions24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, minTransactions24h: base.minTransactions24h + 1 }
  }), /Bot and scanner eligibility thresholds do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, tradeSizeUSD: base.tradeSizeUSD - 1, maxOpenPositions: 1 }
  }), /Bot and persistent risk-manager limits do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, tradeSizeUSD: base.tradeSizeUSD - 4, maxOpenPositions: base.maxOpenPositions + 1 }
  }), /Bot and persistent risk-manager limits do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, maxDailyLossUSD: base.maxDailyLossUSD + 1 }
  }), /Bot and persistent risk-manager limits do not match/);
  assert.throws(() => validateConfig({
    config: { ...base, liveTradingEnabled: true },
    env: {}
  }), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/);
});

test("scanner and startup propagate scanner, initialization, and report persistence failures without continuing", async t => {
  await assert.rejects(runScanner({ scanner: async () => [], riskManager: null }),
    /Persistent risk manager is required/);

  const initFailure = {
    async init() { throw new Error("ledger initialization failed"); }
  };
  await assert.rejects(startBot({ riskManager: initFailure }),
    /ledger initialization failed/);

  const riskManager = fakeRiskManager();
  let preflightCalled = false;
  let executionCalled = false;
  await assert.rejects(startBot({
    riskManager,
    scanner: async () => { throw new Error("provider scan failed"); },
    candidatePreflight: async () => { preflightCalled = true; return { results: [] }; },
    liveCandidateExecutor: async () => { executionCalled = true; return { results: [] }; }
  }), /provider scan failed/);
  assert.equal(preflightCalled, false);
  assert.equal(executionCalled, false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-report-failure-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "not-a-directory");
  await fs.writeFile(filePath, "block directory creation");
  const reportFailureManager = fakeRiskManager();
  await assert.rejects(startBot({
    riskManager: reportFailureManager,
    scanner: async () => [],
    reportPath: path.join(filePath, "report.json"),
    liveCandidateExecutor: async () => ({
      mode: "READ_ONLY_DISABLED", submitted: 0, results: [], noTransactionsSubmitted: true
    })
  }), /EEXIST|ENOTDIR/);
});


test("writeRunReport removes its temporary file when the final rename fails", async t => {
  const { writeRunReport } = require("../bot");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-report-rename-failure-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const targetDirectory = path.join(dir, "existing-directory");
  await fs.mkdir(targetDirectory);
  await assert.rejects(writeRunReport({ safe: true }, targetDirectory));
  assert.deepEqual(await fs.readdir(dir), ["existing-directory"]);
  assert.deepEqual(await fs.readdir(targetDirectory), []);
});

test("direct bot entrypoint reports startup errors and exits unsuccessfully", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-bot-entrypoint-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const scriptPath = path.join(__dirname, "..", "bot.js");
  const child = spawnSync(process.execPath, [scriptPath], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      EXPECTED_WALLET: "",
      PREDATOR_X_LIVE_TRADING_ENABLED: "false",
      PREDATOR_X_FORCE_EXIT_ALL: "false",
      PREDATOR_X_LIVE_CONFIRMATION: ""
    }
  });
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stderr, /PREDATOR X ERROR: EXPECTED_WALLET_REQUIRED/);
});


test("cross-sectional risk-off regime blocks new candidate approvals without weakening risk checks", async () => {
  let riskChecks = 0;
  const riskManager = fakeRiskManager();
  riskManager.canOpen = async () => { riskChecks += 1; return { ok: true }; };
  const tokens = Array.from({ length: 20 }, (_, index) => ({
    address: "risk-off-" + index,
    symbol: "WEAK" + index,
    eligible: true,
    score: 80 - index,
    liquidity: 100000,
    volume24h: 3000000,
    transactions24h: 500,
    buyRatio24h: 0.42,
    priceChanges: { oneHour: -7 - (index % 3), sixHours: -11 - (index % 4) }
  }));

  const result = await runScanner({ riskManager, scanner: async () => tokens });
  assert.equal(result.marketRegime.status, "RISK_OFF");
  assert.equal(result.marketRegime.gateApplied, true);
  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 20);
  assert.ok(result.rejected.every(item => item.reason === "MARKET_REGIME_RISK_OFF"));
  assert.equal(riskChecks, 0);
});

test("run report exposes candidate-universe regime diagnostics and whether the entry gate applied", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      marketRegime: {
        status: "RISK_OFF",
        entryAllowed: false,
        gateApplied: true,
        reason: "BROAD_CANDIDATE_UNIVERSE_WEAKNESS",
        sampleSize: 24,
        sampleCoverage: 0.96,
        medianOneHourChangePercent: -7,
        medianSixHourChangePercent: -12,
        medianBuyRatio24h: 0.42,
        negativeOneHourBreadth: 0.83,
        negativeSixHourBreadth: 0.79
      }
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.equal(report.scan.marketRegime.status, "RISK_OFF");
  assert.equal(report.dataQuality.candidateUniverseRegime, "RISK_OFF");
  assert.equal(report.dataQuality.regimeEntryGateApplied, true);
});


test("run report builds a stage-by-stage candidate funnel without inventing missing counts", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ address: "a" }, { address: "b" }, { address: "c" }],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: 100,
        eligibleBeforePortfolioRisk: 20,
        rejectedByScanner: 80
      },
      marketDataCoverage: { complete: true },
      scannerHealth: { durationMs: 100, discoveredTokens: 20, marketDataComplete: true },
      marketRegime: { status: "CONSTRUCTIVE", entryAllowed: true }
    },
    preflight: {
      checked: 3,
      skipped: 0,
      results: [
        { mode: "QUOTE_ONLY" },
        { mode: "QUOTE_ONLY" },
        { mode: "REJECTED" }
      ]
    },
    liveExecution: {
      submitted: 2,
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" },
        { status: "BUY_CONFIRMED_FAILED" }
      ]
    },
    positionMonitoring: { checked: 4, results: [] },
    state: { tradingHalted: false, staleMarkCount: 0 }
  });
  assert.deepEqual(report.pipelineFunnel, {
    rankedCandidates: 100,
    scannerEligible: 20,
    scannerRejected: 80,
    riskApproved: 3,
    riskRejected: 17,
    earlyEntryQualified: null,
    earlyEntryRejected: null,
    earlyEntryNotQualified: null,
    earlyEntryMetadataMissing: null,
    marketRegimeBlocked: 0,
    quotePreflightChecked: 3,
    quotePreflightPassed: 2,
    quotePreflightRejected: 1,
    quotePreflightSkipped: 0,
    liveBuyConfirmed: 1,
    liveBuyFailed: 1,
    liveBuyAmbiguous: 1,
    positionChecks: 4
  });
  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.deepEqual(report.readiness.blockers, []);
  assert.equal(report.readiness.liveAutomationConfigured, false);
});

test("run report names every known entry-readiness blocker without implying live permission", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      marketDataCoverage: { complete: false },
      marketRegime: { status: "RISK_OFF", entryAllowed: false }
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: { tradingHalted: true, staleMarkCount: 2 }
  });
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, [
    "MARKET_DATA_INCOMPLETE",
    "MARKET_REGIME_RISK_OFF",
    "RISK_MANAGER_HALTED",
    "STALE_POSITION_MARKS"
  ]);
  assert.equal(report.readiness.scope, "NEW_ENTRIES_ONLY");
  assert.equal(report.readiness.liveAutomationConfigured, false);
});

test("run report marks unknown market-data coverage as blocked rather than ready", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [] },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.equal(report.readiness.marketDataComplete, false);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, ["MARKET_DATA_INCOMPLETE"]);
});


test("run report highlights unknown, submitted and stale pending-entry reconciliation backlog", () => {
  const { buildRunReport } = require("../bot");
  const report = buildRunReport({
    scan: { approved: [], rejected: [] },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {
      pendingEntries: 3,
      pendingEntriesByStatus: { reserved: 1, submissionUnknown: 1, submitted: 1 },
      pendingEntriesRequiringReconciliation: 2,
      stalePendingEntryCount: 1,
      oldestPendingEntryAgeSeconds: 720
    }
  });
  assert.deepEqual(report.dataQuality.pendingEntriesByStatus, {
    reserved: 1, submissionUnknown: 1, submitted: 1
  });
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, 2);
  assert.equal(report.dataQuality.stalePendingEntryCount, 1);
  assert.equal(report.dataQuality.oldestPendingEntryAgeSeconds, 720);
});


test("risk-off regime propagates through startup, prevents quote and live entry candidates, and reports the funnel", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-regime-pipeline-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const riskManager = fakeRiskManager();
  let riskChecks = 0;
  riskManager.canOpen = async () => { riskChecks += 1; return { ok: true }; };
  const tokens = Array.from({ length: 20 }, (_, index) => ({
    address: "startup-risk-off-" + index,
    symbol: "WEAK" + index,
    eligible: true,
    score: 90 - index,
    liquidity: 100000,
    volume24h: 3000000,
    transactions24h: 500,
    buyRatio24h: 0.42,
    priceChanges: { oneHour: -7 - (index % 3), sixHours: -11 - (index % 4) }
  }));
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: { requestedTokens: 20, totalBatches: 1, completedBatches: 1,
      failedBatchCount: 0, receivedPairs: 20, complete: true }
  });
  let preflightCandidates = null;
  let liveCandidates = null;
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    reportPath: path.join(dir, "report.json"),
    candidatePreflight: async input => {
      preflightCandidates = input.candidates;
      return { mode: "EMPTY_CANDIDATE_SET", checked: 0, skipped: 0, results: [] };
    },
    liveCandidateExecutor: async input => {
      liveCandidates = input.candidates;
      return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [], noTransactionsSubmitted: true };
    }
  });

  assert.equal(result.marketRegime.status, "RISK_OFF");
  assert.equal(result.approved.length, 0);
  assert.equal(riskChecks, 0);
  assert.deepEqual(preflightCandidates, []);
  assert.deepEqual(liveCandidates, []);
  assert.deepEqual(result.report.readiness.blockers, ["MARKET_REGIME_RISK_OFF"]);
  assert.equal(result.report.pipelineFunnel.scannerEligible, 20);
  assert.equal(result.report.pipelineFunnel.riskApproved, 0);
  assert.equal(result.report.pipelineFunnel.riskRejected, 0);
  assert.equal(result.report.pipelineFunnel.marketRegimeBlocked, 20);
  assert.equal(result.report.safety.transactionsSubmitted, false);
});


test("run report blocks new-entry readiness while pending orders require reconciliation", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {
      pendingEntriesByStatus: { reserved: 1, submissionUnknown: 1, submitted: 1 },
      pendingEntriesRequiringReconciliation: 2,
      stalePendingEntryCount: 1,
      oldestPendingEntryAgeSeconds: 720
    }
  });
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, [
    "PENDING_ORDER_RECONCILIATION",
    "STALE_PENDING_ENTRY"
  ]);
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, 2);
  assert.equal(report.dataQuality.stalePendingEntryCount, 1);
  assert.equal(report.dataQuality.oldestPendingEntryAgeSeconds, 720);
});


test("startup reconciles pending orders before scanning and blocks entries while outcomes remain uncertain", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-pending-startup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const riskManager = fakeRiskManager();
  riskManager.getPendingEntries = async () => [{
    intentId: "intent-unknown",
    mint: "mint-unknown",
    costUsd: 20,
    status: "SUBMISSION_UNKNOWN",
    createdAt: "2026-12-16T00:00:00.000Z"
  }];
  riskManager.releasePendingEntry = async () => { throw new Error("must not release unknown order"); };
  riskManager.recordOpen = async () => { throw new Error("must not invent a fill"); };
  let preflightCalled = false;
  let liveExecutorCalled = false;
  const result = await startBot({
    riskManager,
    scanner: async () => [],
    reportPath: path.join(dir, "report.json"),
    candidatePreflight: async () => { preflightCalled = true; return { results: [] }; },
    liveCandidateExecutor: async () => {
      liveExecutorCalled = true;
      return { submitted: 0, results: [] };
    }
  });
  assert.equal(preflightCalled, false);
  assert.equal(liveExecutorCalled, false);
  assert.equal(result.preflight.warning, "PENDING_ORDER_RECONCILIATION_REQUIRED");
  assert.equal(result.liveExecution.mode, "LIVE_EXECUTION_BLOCKED_PENDING_RECONCILIATION");
  assert.equal(result.report.pendingOrderReconciliation.unresolved, 1);
  assert.ok(result.report.readiness.blockers.includes("PENDING_ORDER_RECONCILIATION"));
  assert.equal(result.report.safety.transactionsSubmitted, false);
});

test("startup releases a pre-submission reservation before continuing the normal scan", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-pending-reserved-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const riskManager = fakeRiskManager();
  let released = 0;
  riskManager.getPendingEntries = async () => [{
    intentId: "intent-reserved",
    mint: "mint-reserved",
    costUsd: 20,
    status: "RESERVED",
    createdAt: "2026-12-16T00:00:00.000Z"
  }];
  riskManager.releasePendingEntry = async input => {
    assert.equal(input.reconciliationStatus, "CONFIRMED_NO_ORDER");
    released += 1;
  };
  riskManager.recordOpen = async () => {};
  const result = await startBot({
    riskManager,
    scanner: async () => [],
    reportPath: path.join(dir, "report.json"),
    candidatePreflight: async () => ({ mode: "EMPTY_CANDIDATE_SET", results: [] }),
    liveCandidateExecutor: async () => ({ mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [] })
  });
  assert.equal(released, 1);
  assert.equal(result.report.pendingOrderReconciliation.resolved, 1);
  assert.equal(result.report.pendingOrderReconciliation.entryGateBlocked, false);
});


test("run report classifies reconciliation, invalid ledger samples, and sell-side outcomes", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: 0,
        eligibleBeforePortfolioRisk: 0,
        rejectedByScanner: 0
      },
      marketDataCoverage: { complete: true },
      marketRegime: { status: "CONSTRUCTIVE", entryAllowed: true }
    },
    preflight: { checked: 0, skipped: 0, results: [] },
    liveExecution: {
      results: [
        { status: "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" }
      ]
    },
    positionMonitoring: {
      checked: 0,
      results: [
        { execution: "SELL_CONFIRMED_FAILED" },
        { execution: "SELL_OUTCOME_UNKNOWN_HOLD" }
      ]
    },
    state: {
      tradingHalted: false,
      staleMarkCount: 0,
      pendingEntriesRequiringReconciliation: 0,
      stalePendingEntryCount: 0,
      recentClosedTrades: [
        { realizedPnlUsd: "not-a-number" },
        { realizedPnlUsd: 0 },
        { realizedPnlUsd: 2 }
      ]
    },
    pendingReconciliation: {
      checked: 1,
      resolved: 0,
      unresolved: 1,
      entryGateBlocked: true,
      results: []
    }
  });

  assert.deepEqual(report.readiness.blockers, ["PENDING_ORDER_RECONCILIATION"]);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.equal(report.performance.recentClosedTradeSampleSize, 3);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 1);
  assert.equal(report.performance.recentClosedTradeWinRate, 0.5);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 2);
  assert.equal(report.pipelineFunnel.liveBuyFailed, 1);
  assert.equal(report.pipelineFunnel.liveBuyAmbiguous, 1);
  assert.equal(report.safety.failedTransactions, 2);
  assert.equal(report.safety.ambiguousTransactions, 2);
  assert.equal(report.safety.transactionsSubmitted, true);
});


test("run report safely normalizes absent optional telemetry and unknown outcome variants", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [{ reason: "" }, { reason: "ALPHA, , BETA" }],
      selectionDiagnostics: {
        candidatesRanked: "invalid",
        eligibleBeforePortfolioRisk: -1,
        rejectedByScanner: null,
        invalidMarketMetricCandidates: "invalid"
      },
      discoveryDiagnostics: [
        { status: "SKIPPED_NO_API_KEY" },
        { status: "DISABLED" },
        { status: "PARTIAL" },
        { status: "UNKNOWN" }
      ],
      marketDataCoverage: {},
      nearMisses: "not-an-array"
    },
    preflight: {
      checked: -1,
      skipped: "invalid",
      results: [{}, { mode: "QUOTE_ONLY", estimatedUsdcBack: "invalid" },
        { mode: "REJECTED", roundTripLossPercent: 2 }]
    },
    positionMonitoring: {
      checked: "invalid",
      results: [
        { execution: "SWAP_V2_SELL_CONFIRMED" },
        { execution: "SELL_CONFIRMED_FAILED" },
        { execution: "SELL_OUTCOME_UNKNOWN_HOLD" },
        { execution: "UNRECOGNIZED" }
      ]
    },
    liveExecution: {
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_CONFIRMED_FAILED" },
        { status: "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" },
        { status: "UNRECOGNIZED" }
      ]
    },
    state: {
      tradingHalted: false,
      staleMarkCount: -1,
      pendingEntriesRequiringReconciliation: -1,
      stalePendingEntryCount: 0,
      oldestPendingEntryAgeSeconds: "invalid",
      recentClosedTrades: [],
      trackedRealizedPnlUsd: "invalid",
      totalClosedTradeCount: -1,
      openCostUsd: "invalid",
      unrealizedPnlUsd: null,
      dailyRealizedPlusUnrealizedPnlUsd: "invalid",
      worstOpenPositionDrawdownPercent: "invalid"
    },
    timestamp: "2026-12-16T00:00:00.000Z"
  });

  assert.equal(report.timestamp, "2026-12-16T00:00:00.000Z");
  assert.equal(report.scan.rejectionReasonCounts[0][0], "UNKNOWN_REJECTION");
  assert.equal(report.scan.rejectionReasonCounts.some(([reason]) => reason === "ALPHA"), true);
  assert.deepEqual(report.scan.nearMisses, []);
  assert.equal(report.dataQuality.skippedDiscoverySources, 2);
  assert.equal(report.dataQuality.partialDiscoverySources, 1);
  assert.equal(report.dataQuality.marketDataComplete, false);
  assert.equal(report.dataQuality.marketDataFailedBatches, null);
  assert.equal(report.dataQuality.invalidMarketMetricCandidates, null);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
  assert.equal(report.performance.trackedRealizedPnlUsd, null);
  assert.equal(report.performance.totalClosedTradeCount, 0);
  assert.equal(report.pipelineFunnel.rankedCandidates, null);
  assert.equal(report.pipelineFunnel.scannerEligible, null);
  assert.equal(report.pipelineFunnel.scannerRejected, null);
  assert.equal(report.pipelineFunnel.riskRejected, null);
  assert.equal(report.pipelineFunnel.quotePreflightChecked, 3);
  assert.equal(report.pipelineFunnel.quotePreflightSkipped, 0);
  assert.equal(report.pipelineFunnel.positionChecks, null);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.equal(report.safety.successfulTransactions, 2);
  assert.equal(report.safety.failedTransactions, 3);
  assert.equal(report.safety.ambiguousTransactions, 2);
  assert.equal(report.safety.transactionsSubmitted, true);
});


test("configuration rejects each independent risk and eligibility drift", () => {
  const base = { ...CONFIG, liveTradingEnabled: false, autoBuy: false, autoSell: false };
  const scanner = { ...SCANNER_SETTINGS };
  const risk = { tradeSizeUsd: CONFIG.tradeSizeUSD, maxOpenPositions: CONFIG.maxOpenPositions,
    maxDailyLossUsd: CONFIG.maxDailyLossUSD };
  const env = {};
  for (const key of ["minLiquidity", "minVolume24h", "minQualifiedVolume24h",
    "minQualifiedLiquidity", "minQualifiedTransactions24h", "minExploratoryVolume24h",
    "minExploratoryLiquidity", "minExploratoryTransactions24h", "minTransactions24h"]) {
    assert.throws(() => validateConfig({
      config: { ...base, [key]: base[key] + 1 }, scannerSettings: scanner, riskConfig: risk, env
    }), /thresholds do not match/);
  }
  for (const [key, value] of [["tradeSizeUsd", risk.tradeSizeUsd + 1],
    ["maxOpenPositions", risk.maxOpenPositions + 1], ["maxDailyLossUsd", risk.maxDailyLossUsd + 1]]) {
    assert.throws(() => validateConfig({
      config: base, scannerSettings: scanner, riskConfig: { ...risk, [key]: value }, env
    }), /risk-manager limits do not match/);
  }
});

test("configuration requires the exact live confirmation for each live automation switch", () => {
  const base = { ...CONFIG, liveTradingEnabled: false, autoBuy: false, autoSell: false };
  for (const key of ["liveTradingEnabled", "autoBuy", "autoSell"]) {
    assert.throws(() => validateConfig({
      config: { ...base, [key]: true }, env: {}
    }), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/);
  }
  assert.equal(validateConfig({
    config: { ...base, autoBuy: true },
    env: { PREDATOR_X_LIVE_CONFIRMATION: require("../jupiter-executor").LIVE_CONFIRMATION }
  }), true);
});

test("scanner treats null candidates and incomplete risk responses as rejected without approving", async () => {
  const manager = fakeRiskManager();
  manager.canOpen = async () => null;
  manager.snapshot = () => null;
  const result = await runScanner({
    riskManager: manager,
    scanner: async () => [
      { address: "eligible-but-risk-unknown", eligible: true, activity: {}, score: 10 }
    ]
  });
  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, "PERSISTENT_RISK_REJECTED");
  assert.equal(result.state, null);
});

test("scanner preserves fail-closed behavior when optional risk telemetry APIs are absent", async () => {
  const manager = {
    async canOpen() {
      return { ok: false };
    }
  };
  const result = await runScanner({
    riskManager: manager,
    scanner: async () => [
      {
        address: "ineligible-no-address-metrics",
        symbol: "INELIGIBLE_NO_METRICS",
        eligible: false,
        activity: {},
        rejectionReasons: [],
        score: 0,
        volume24h: null,
        liquidity: 0,
        transactions24h: "invalid"
      },
      {
        address: "eligible-risk-unavailable",
        symbol: "ELIGIBLE_RISK_UNAVAILABLE",
        eligible: true,
        activity: {},
        score: 0,
        volumeTier: ""
      }
    ]
  });

  assert.equal(result.state, null);
  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 2);
  const ineligible = result.rejected.find(token => token.symbol === "INELIGIBLE_NO_METRICS");
  const riskRejected = result.rejected.find(token => token.symbol === "ELIGIBLE_RISK_UNAVAILABLE");
  assert.ok(ineligible);
  assert.equal(ineligible.reason, "SCANNER_REJECTED");
  assert.equal(ineligible.volume24h, 0);
  assert.equal(ineligible.liquidity, 0);
  assert.equal(ineligible.transactions24h, 0);
  assert.ok(riskRejected);
  assert.equal(riskRejected.reason, "PERSISTENT_RISK_REJECTED");
});


test("run report activates each independent readiness blocker and computes the funnel safely", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ volumeTier: "PREMIUM" }],
      rejected: [{ reason: "MARKET_REGIME_RISK_OFF" }, { reason: "RISK_LIMIT" }],
      selectionDiagnostics: {
        candidatesRanked: 8,
        eligibleBeforePortfolioRisk: 4,
        rejectedByScanner: 4,
        invalidMarketMetricCandidates: 2
      },
      marketDataCoverage: { complete: false, failedBatchCount: 2 },
      marketRegime: { status: "RISK_OFF", entryAllowed: false, gateApplied: true },
      discoveryDiagnostics: [{ status: "SKIPPED_NO_API_KEY" }]
    },
    preflight: {
      checked: -1, skipped: -1,
      results: [{ mode: "QUOTE_ONLY" }, { mode: "REJECTED" }, {}]
    },
    liveExecution: {
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" }
      ]
    },
    positionMonitoring: { checked: 3, results: [] },
    pendingReconciliation: { unresolved: 1 },
    state: {
      tradingHalted: true,
      staleMarkCount: 2,
      pendingEntriesRequiringReconciliation: 1,
      stalePendingEntryCount: 1,
      pendingEntriesByStatus: { RESERVED: 1 },
      oldestPendingEntryAgeSeconds: 900
    }
  });
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, [
    "MARKET_DATA_INCOMPLETE",
    "MARKET_REGIME_RISK_OFF",
    "RISK_MANAGER_HALTED",
    "STALE_POSITION_MARKS",
    "PENDING_ORDER_RECONCILIATION",
    "STALE_PENDING_ENTRY"
  ]);
  assert.equal(report.pipelineFunnel.rankedCandidates, 8);
  assert.equal(report.pipelineFunnel.scannerEligible, 4);
  assert.equal(report.pipelineFunnel.scannerRejected, 4);
  assert.equal(report.pipelineFunnel.riskApproved, 1);
  assert.equal(report.pipelineFunnel.riskRejected, 2);
  assert.equal(report.pipelineFunnel.quotePreflightChecked, 3);
  assert.equal(report.pipelineFunnel.quotePreflightSkipped, 0);
  assert.equal(report.pipelineFunnel.quotePreflightPassed, 1);
  assert.equal(report.pipelineFunnel.quotePreflightRejected, 1);
  assert.equal(report.pipelineFunnel.liveBuyConfirmed, 1);
  assert.equal(report.pipelineFunnel.liveBuyFailed, 1);
  assert.equal(report.pipelineFunnel.liveBuyAmbiguous, 1);
  assert.equal(report.pipelineFunnel.positionChecks, 3);
  assert.equal(report.dataQuality.regimeEntryGateApplied, true);
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, 1);
  assert.equal(report.safety.transactionsSubmitted, true);
});


test("run report takes the ready path when every entry-readiness prerequisite is clean", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: 0,
        eligibleBeforePortfolioRisk: 0,
        rejectedByScanner: 0,
        invalidMarketMetricCandidates: 0
      },
      marketDataCoverage: { complete: true, failedBatchCount: 0 },
      marketRegime: { status: "NORMAL", entryAllowed: true, gateApplied: false },
      discoveryDiagnostics: []
    },
    preflight: { checked: 0, skipped: 0, results: [] },
    positionMonitoring: { checked: 0, results: [] },
    liveExecution: { submitted: 0, results: [] },
    pendingReconciliation: { checked: 0, resolved: 0, unresolved: 0, entryGateBlocked: false, results: [] },
    state: {
      tradingHalted: false,
      staleMarkCount: 0,
      pendingEntriesRequiringReconciliation: 0,
      stalePendingEntryCount: 0,
      oldestPendingEntryAgeSeconds: 0,
      recentClosedTrades: []
    }
  });

  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.deepEqual(report.readiness.blockers, []);
  assert.equal(report.pipelineFunnel.riskRejected, 0);
  assert.equal(report.pipelineFunnel.positionChecks, 0);
  assert.equal(report.safety.transactionsSubmitted, false);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
});


test("run report validates tier telemetry and falls back to candidate-derived counts", () => {
  const fallback = buildRunReport({
    scan: {
      approved: [
        { volumeTier: "PREMIUM" },
        { volumeTier: "QUALIFIED" },
        { volumeTier: "EXPLORATORY" },
        null
      ],
      rejected: [],
      tierCounts: { premium: -1, qualified: "1", exploratory: 1.5 },
      marketDataCoverage: { complete: true }
    },
    preflight: { results: [] },
    state: {}
  });
  assert.deepEqual(fallback.scan.approvedByTier, {
    premium: 1, qualified: 1, exploratory: 1
  });

  const trusted = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      tierCounts: { premium: 2, qualified: 3, exploratory: 4 },
      marketDataCoverage: { complete: true }
    },
    preflight: { results: [] },
    state: {}
  });
  assert.deepEqual(trusted.scan.approvedByTier, {
    premium: 2, qualified: 3, exploratory: 4
  });
});

test("run report safely normalizes malformed scan candidate collections", () => {
  const report = buildRunReport({
    scan: { approved: null, rejected: "not-an-array" },
    preflight: { results: [] },
    state: {}
  });
  assert.equal(report.scan.approved, 0);
  assert.equal(report.scan.rejected, 0);
  assert.equal(report.scan.scanned, 0);
  assert.deepEqual(report.scan.rejectionReasonCounts, []);
});


test("run report safely accounts for null candidate, rejection and preflight rows", () => {
  const report = buildRunReport({
    scan: {
      approved: [null],
      rejected: [null, { reason: "MARKET_REGIME_RISK_OFF" }],
      discoveryDiagnostics: [null, { status: "FAILED" }],
      selectionDiagnostics: null,
      marketDataCoverage: { complete: true }
    },
    preflight: { results: [null, { mode: "QUOTE_ONLY", estimatedUsdcBack: 2 }] },
    state: {}
  });
  assert.equal(report.scan.approved, 1);
  assert.equal(report.scan.rejected, 2);
  assert.equal(report.scan.rejectionReasonCounts.find(([reason]) => reason === "UNKNOWN_REJECTION")[1], 1);
  assert.equal(report.scan.rejectionReasonCounts.find(([reason]) => reason === "MARKET_REGIME_RISK_OFF")[1], 1);
  assert.equal(report.preflight.results[0].symbol, "UNKNOWN");
  assert.equal(report.preflight.results[1].estimatedUsdcBack, 2);
  assert.equal(report.dataQuality.failedDiscoverySources, 1);
});


test("run report blocks entries when reconciliation reports unresolved orders even if ledger counters lag", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      marketDataCoverage: { complete: true },
      marketRegime: { status: "CONSTRUCTIVE", entryAllowed: true }
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {
      tradingHalted: false,
      pendingEntriesRequiringReconciliation: 0,
      stalePendingEntryCount: 0
    },
    pendingReconciliation: {
      checked: 2,
      resolved: 1,
      unresolved: 1,
      entryGateBlocked: true,
      results: [{ status: "UNRESOLVED" }]
    }
  });

  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, ["PENDING_ORDER_RECONCILIATION"]);
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, 0);
  assert.equal(report.pendingOrderReconciliation.unresolved, 1);
});

test("run report leaves unavailable funnel counts unknown and clamps inconsistent risk rejection counts", () => {
  const unknown = buildRunReport({
    scan: { approved: [], rejected: [] },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.equal(unknown.pipelineFunnel.rankedCandidates, null);
  assert.equal(unknown.pipelineFunnel.scannerEligible, null);
  assert.equal(unknown.pipelineFunnel.scannerRejected, null);
  assert.equal(unknown.pipelineFunnel.riskRejected, null);

  const inconsistent = buildRunReport({
    scan: {
      approved: [{ address: "approved" }, { address: "also-approved" }],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: 1,
        eligibleBeforePortfolioRisk: 1,
        rejectedByScanner: 0
      },
      marketDataCoverage: { complete: true }
    },
    preflight: { results: [] },
    positionMonitoring: { checked: 0, results: [] },
    state: {}
  });
  assert.equal(inconsistent.pipelineFunnel.riskRejected, 0);
});


test("run report supplies safe defaults when every optional subsystem result is absent", () => {
  const { buildRunReport } = require("../bot");
  const report = buildRunReport({
    scan: null,
    preflight: null,
    positionMonitoring: null,
    liveExecution: null,
    pendingReconciliation: null,
    state: null
  });

  assert.equal(report.scan.approved, 0);
  assert.equal(report.scan.rejected, 0);
  assert.equal(report.preflight.mode, "NOT_RUN");
  assert.deepEqual(report.preflight.results, []);
  assert.deepEqual(report.positions, {
    checked: 0, results: [], warning: "POSITION_MONITOR_NOT_RUN"
  });
  assert.equal(report.liveOrders.mode, "LIVE_EXECUTION_DISABLED");
  assert.equal(report.pendingOrderReconciliation.unresolved, 0);
  assert.equal(report.dataQuality.marketDataComplete, null);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
  assert.equal(report.risk, null);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, ["MARKET_DATA_INCOMPLETE"]);
  assert.equal(report.safety.transactionsSubmitted, false);
});


test("run report aggregates every independent readiness blocker and execution outcome", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ volumeTier: "PREMIUM" }],
      rejected: [{ reason: "MARKET_REGIME_RISK_OFF" }],
      selectionDiagnostics: {
        candidatesRanked: 2,
        eligibleBeforePortfolioRisk: 2,
        rejectedByScanner: 0
      },
      marketDataCoverage: { complete: true, failedBatchCount: 0 },
      marketRegime: { status: "RISK_OFF", entryAllowed: false }
    },
    preflight: {
      checked: -1,
      skipped: -1,
      results: [{ mode: "QUOTE_ONLY" }, { mode: "REJECTED" }]
    },
    liveExecution: {
      results: [
        { status: "SWAP_V2_BUY_CONFIRMED" },
        { status: "BUY_CONFIRMED_FAILED" },
        { status: "BUY_SUBMISSION_UNKNOWN_HOLD" }
      ]
    },
    positionMonitoring: {
      checked: 1,
      results: [{ execution: "SWAP_V2_SELL_CONFIRMED" }]
    },
    pendingReconciliation: { unresolved: 1 },
    state: {
      tradingHalted: true,
      staleMarkCount: 2,
      pendingEntriesRequiringReconciliation: 1,
      stalePendingEntryCount: 1,
      recentClosedTrades: [
        { realizedPnlUsd: 5 },
        { realizedPnlUsd: -2 },
        { realizedPnlUsd: "invalid" }
      ]
    }
  });

  assert.deepEqual(report.readiness.blockers, [
    "MARKET_REGIME_RISK_OFF",
    "RISK_MANAGER_HALTED",
    "STALE_POSITION_MARKS",
    "PENDING_ORDER_RECONCILIATION",
    "STALE_PENDING_ENTRY"
  ]);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.equal(report.pipelineFunnel.quotePreflightChecked, 2);
  assert.equal(report.pipelineFunnel.quotePreflightSkipped, 0);
  assert.equal(report.pipelineFunnel.liveBuyConfirmed, 1);
  assert.equal(report.pipelineFunnel.liveBuyFailed, 1);
  assert.equal(report.pipelineFunnel.liveBuyAmbiguous, 1);
  assert.equal(report.safety.successfulTransactions, 2);
  assert.equal(report.safety.failedTransactions, 1);
  assert.equal(report.safety.ambiguousTransactions, 1);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 1);
});


test("configuration rejects each independent bankroll, threshold, risk-limit and live-confirmation mismatch", () => {
  assert.throws(() => validateConfig({ config: { ...CONFIG, bankrollUSD: 0 } }), /Invalid bankroll or trade size/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, tradeSizeUSD: CONFIG.bankrollUSD + 1 } }), /Trade size exceeds bankroll/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, stopLossPercent: 0 } }), /Invalid exit thresholds/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, takeProfitPercent: 0 } }), /Invalid exit thresholds/);

  for (const key of [
    "minLiquidity", "minVolume24h", "minQualifiedVolume24h",
    "minQualifiedLiquidity", "minQualifiedTransactions24h",
    "minExploratoryVolume24h", "minExploratoryLiquidity",
    "minExploratoryTransactions24h", "minTransactions24h"
  ]) {
    assert.throws(() => validateConfig({
      scannerSettings: { ...SCANNER_SETTINGS, [key]: SCANNER_SETTINGS[key] + 1 }
    }), /eligibility thresholds do not match/, key);
  }

  for (const [key, value] of [
    ["tradeSizeUsd", CONFIG.tradeSizeUSD + 1],
    ["maxOpenPositions", CONFIG.maxOpenPositions + 1],
    ["maxDailyLossUsd", CONFIG.maxDailyLossUSD + 1]
  ]) {
    assert.throws(() => validateConfig({
      riskConfig: {
        tradeSizeUsd: CONFIG.tradeSizeUSD,
        maxOpenPositions: CONFIG.maxOpenPositions,
        maxDailyLossUsd: CONFIG.maxDailyLossUSD,
        [key]: value
      }
    }), /persistent risk-manager limits do not match/, key);
  }

  for (const key of ["liveTradingEnabled", "autoBuy", "autoSell"]) {
    assert.throws(() => validateConfig({
      config: { ...CONFIG, [key]: true },
      env: {}
    }), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/, key);
  }
});


test("run report treats malformed numeric telemetry as unknown instead of inventing blockers", () => {
  const report = buildRunReport({
    scan: {
      approved: [], rejected: [],
      marketDataCoverage: { complete: true },
      selectionDiagnostics: {}
    },
    state: {
      tradingHalted: false,
      staleMarkCount: "1",
      pendingEntriesRequiringReconciliation: "2",
      stalePendingEntryCount: "3",
      recentClosedTrades: [{ realizedPnlUsd: "not-a-number" }]
    },
    pendingReconciliation: { unresolved: "4" }
  });
  assert.deepEqual(report.readiness.blockers, []);
  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.equal(report.readiness.staleMarkCount, null);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 1);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
});


test("run report combines independent readiness blockers and reconciles pending-order telemetry", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [{ reason: "MARKET_REGIME_RISK_OFF" }],
      selectionDiagnostics: {
        candidatesRanked: 4,
        eligibleBeforePortfolioRisk: 3,
        rejectedByScanner: 1,
        invalidMarketMetricCandidates: 2
      },
      marketRegime: { status: "RISK_OFF", entryAllowed: false, gateApplied: true },
      marketDataCoverage: { complete: true, failedBatchCount: 0 }
    },
    preflight: { checked: 0, skipped: 0, results: [] },
    pendingReconciliation: { checked: 2, resolved: 1, unresolved: 1, entryGateBlocked: true, results: [] },
    state: {
      tradingHalted: true,
      staleMarkCount: 2,
      pendingEntriesRequiringReconciliation: 0,
      stalePendingEntryCount: 3,
      pendingEntriesByStatus: { SUBMISSION_UNKNOWN: 1 },
      oldestPendingEntryAgeSeconds: 120
    }
  });

  assert.deepEqual(report.readiness.blockers, [
    "MARKET_REGIME_RISK_OFF",
    "RISK_MANAGER_HALTED",
    "STALE_POSITION_MARKS",
    "PENDING_ORDER_RECONCILIATION",
    "STALE_PENDING_ENTRY"
  ]);
  assert.equal(report.readiness.status, "BLOCKED");
  assert.equal(report.pipelineFunnel.rankedCandidates, 4);
  assert.equal(report.pipelineFunnel.scannerEligible, 3);
  assert.equal(report.pipelineFunnel.scannerRejected, 1);
  assert.equal(report.pipelineFunnel.marketRegimeBlocked, 1);
  assert.equal(report.pipelineFunnel.riskRejected, 2);
  assert.equal(report.dataQuality.regimeEntryGateApplied, true);
  assert.equal(report.dataQuality.invalidMarketMetricCandidates, 2);
  assert.deepEqual(report.dataQuality.pendingEntriesByStatus, { SUBMISSION_UNKNOWN: 1 });
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, 0);
  assert.equal(report.dataQuality.stalePendingEntryCount, 3);
  assert.equal(report.dataQuality.oldestPendingEntryAgeSeconds, 120);
  assert.deepEqual(report.pendingOrderReconciliation, {
    checked: 2, resolved: 1, unresolved: 1, entryGateBlocked: true, results: []
  });
});

test("run report permits preflight readiness when all independent safety blockers are clear", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ volumeTier: "PREMIUM" }],
      rejected: [],
      marketDataCoverage: { complete: true },
      marketRegime: { status: "NORMAL", entryAllowed: true }
    },
    preflight: { checked: 1, skipped: 0, results: [{ mode: "QUOTE_ONLY" }] },
    pendingReconciliation: { checked: 0, resolved: 0, unresolved: 0, entryGateBlocked: false, results: [] },
    state: {
      tradingHalted: false,
      staleMarkCount: 0,
      pendingEntriesRequiringReconciliation: 0,
      stalePendingEntryCount: 0
    }
  });

  assert.deepEqual(report.readiness.blockers, []);
  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.equal(report.pipelineFunnel.riskRejected, null);
  assert.equal(report.pipelineFunnel.quotePreflightPassed, 1);
  assert.equal(report.safety.transactionsSubmitted, false);
});


test("configuration enforces a consistent maximum portfolio exposure envelope", () => {
  assert.equal(CONFIG.maxPositionExposureUSD, 100);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxPositionExposureUSD: 0 } }),
    /Invalid maximum portfolio exposure/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxPositionExposureUSD: 101 } }),
    /Invalid maximum portfolio exposure/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxPositionExposureUSD: 19 } }),
    /Invalid maximum portfolio exposure/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxOpenPositions: 6 } }),
    /Invalid maximum portfolio exposure/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxDailyLossUSD: 101 } }),
    /Daily loss limit exceeds bankroll/);
  assert.throws(() => validateConfig({
    riskConfig: { ...require("../risk-manager").CONFIG, maxPositionExposureUsd: 99 }
  }), /persistent risk-manager limits do not match/);
});

test("configuration rejects non-finite, zero and fractional portfolio limits", () => {
  assert.throws(() => validateConfig({ config: { ...CONFIG, bankrollUSD: Number.NaN } }), /Invalid bankroll or trade size/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, tradeSizeUSD: 0 } }), /Invalid bankroll or trade size/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxOpenPositions: 1.5 } }), /maxOpenPositions/);
});

test("runScanner rejects a malformed scanner collection with a stable error", async () => {
  await assert.rejects(
    runScanner({ riskManager: fakeRiskManager(), scanner: async () => ({ tokens: [] }) }),
    /SCANNER_TOKEN_COLLECTION_INVALID/
  );
});

test("runScanner only risk-checks and approves the first ranked instance of a mint", async () => {
  let checks = 0;
  const riskManager = fakeRiskManager();
  const originalCanOpen = riskManager.canOpen;
  riskManager.canOpen = async input => {
    checks++;
    return originalCanOpen.call(riskManager, input);
  };
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { address: "duplicate-mint", symbol: "FIRST", eligible: true, score: 95 },
      { address: "duplicate-mint", symbol: "SECOND", eligible: true, score: 90 }
    ]
  });
  assert.equal(checks, 1);
  assert.equal(result.approved.length, 1);
  assert.equal(result.approved[0].symbol, "FIRST");
  assert.equal(result.rejected[0].reason, "DUPLICATE_MINT_IN_SCANNER_OUTPUT");
});


test("configuration rejects malformed dependency shapes and non-positive portfolio limits", () => {
  assert.throws(() => validateConfig({ config: null }), /Invalid bot configuration shape/);
  assert.throws(() => validateConfig({ config: [] }), /Invalid bot configuration shape/);
  assert.throws(() => validateConfig({ scannerSettings: null }), /Invalid bot configuration shape/);
  assert.throws(() => validateConfig({ riskConfig: null }), /Invalid bot configuration shape/);
  assert.throws(() => validateConfig({ env: null }), /Invalid bot configuration shape/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxOpenPositions: 0 } }), /Invalid positive bot limit/);
  assert.throws(() => validateConfig({ config: { ...CONFIG, maxDailyLossUSD: 0 } }), /Invalid positive bot limit/);
});

test("runScanner fails closed when the learning ranker returns a malformed collection", async () => {
  const { PredatorBrain } = require("../learning-brain");
  const original = PredatorBrain.prototype.rankCandidates;
  PredatorBrain.prototype.rankCandidates = () => ({ candidates: [] });
  try {
    await assert.rejects(
      runScanner({ riskManager: fakeRiskManager(), scanner: async () => [] }),
      /RANKED_TOKEN_COLLECTION_INVALID/
    );
  } finally {
    PredatorBrain.prototype.rankCandidates = original;
  }
});


test("runScanner uses one trimmed mint identity for risk checks and approved candidates", async () => {
  const checkedMints = [];
  const riskManager = fakeRiskManager();
  riskManager.canOpen = async ({ mint }) => {
    checkedMints.push(mint);
    return { ok: true };
  };
  const result = await runScanner({
    riskManager,
    scanner: async () => [
      { address: "  canonical-mint  ", symbol: "FIRST", eligible: true, score: 95 },
      { address: "canonical-mint", symbol: "DUPLICATE", eligible: true, score: 90 }
    ]
  });
  assert.deepEqual(checkedMints, ["canonical-mint"]);
  assert.equal(result.approved.length, 1);
  assert.equal(result.approved[0].address, "canonical-mint");
  assert.equal(result.rejected[0].reason, "DUPLICATE_MINT_IN_SCANNER_OUTPUT");
});


test("run report excludes null and blank realized PnL instead of counting them as zero outcomes", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: { results: [] },
    state: {
      recentClosedTrades: [
        { realizedPnlUsd: 5 },
        { realizedPnlUsd: "-2" },
        { realizedPnlUsd: null },
        { realizedPnlUsd: "" },
        { realizedPnlUsd: "   " },
        { realizedPnlUsd: "not-a-number" }
      ]
    }
  });
  assert.equal(report.performance.recentClosedTradeSampleSize, 6);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 4);
  assert.equal(report.performance.recentClosedTradeWinRate, 0.5);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 3);
});


test("run report handles zero PnL, invalid live statuses and non-array optional telemetry", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ volumeTier: "UNKNOWN" }],
      rejected: [{ reason: ",," }, { reason: null }],
      tierCounts: { premium: -1, qualified: 1.5, exploratory: 0 },
      discoveryDiagnostics: "invalid",
      nearMisses: "invalid",
      marketDataCoverage: { complete: true, failedBatchCount: "unknown" }
    },
    preflight: { checked: 0, skipped: 0, results: [null, { mode: "OTHER" }] },
    liveExecution: { results: [null, { status: "UNRECOGNIZED" }] },
    positionMonitoring: { checked: -1, results: [null, { execution: "UNRECOGNIZED" }] },
    state: {
      recentClosedTrades: [{ realizedPnlUsd: 0 }],
      trackedRealizedPnlUsd: NaN,
      totalClosedTradeCount: -1,
      staleMarkCount: -1,
      oldestMarkAgeSeconds: Infinity
    }
  });
  assert.deepEqual(report.scan.approvedByTier, { premium: 0, qualified: 0, exploratory: 0 });
  assert.deepEqual(report.scan.rejectionReasonCounts, [["UNKNOWN_REJECTION", 1]]);
  assert.deepEqual(report.scan.discoveryDiagnostics, []);
  assert.deepEqual(report.scan.nearMisses, []);
  assert.equal(report.dataQuality.marketDataFailedBatches, null);
  assert.equal(report.preflight.checked, 0);
  assert.equal(report.preflight.skipped, 0);
  assert.equal(report.pipelineFunnel.positionChecks, null);
  assert.equal(report.performance.recentClosedTradeWinRate, 0);
  assert.equal(report.performance.trackedRealizedPnlUsd, null);
  assert.equal(report.performance.totalClosedTradeCount, 0);
  assert.equal(report.safety.transactionsSubmitted, false);
});


test("run report rejects negative funnel, coverage and ledger counters without fabricating values", () => {
  const report = buildRunReport({
    scan: {
      approved: [],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: -1,
        eligibleBeforePortfolioRisk: -2,
        rejectedByScanner: -3,
        invalidMarketMetricCandidates: -4
      },
      marketDataCoverage: { complete: true, failedBatchCount: -5 }
    },
    positionMonitoring: { checked: -6, results: [] },
    state: {
      tradingHalted: false,
      staleMarkCount: -7,
      oldestMarkAgeSeconds: -8,
      pendingEntriesRequiringReconciliation: -9,
      stalePendingEntryCount: -10,
      oldestPendingEntryAgeSeconds: -11
    }
  });

  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.deepEqual(report.readiness.blockers, []);
  assert.equal(report.readiness.staleMarkCount, null);
  assert.equal(report.pipelineFunnel.rankedCandidates, null);
  assert.equal(report.pipelineFunnel.scannerEligible, null);
  assert.equal(report.pipelineFunnel.scannerRejected, null);
  assert.equal(report.pipelineFunnel.riskRejected, null);
  assert.equal(report.pipelineFunnel.positionChecks, null);
  assert.equal(report.dataQuality.marketDataFailedBatches, null);
  assert.equal(report.dataQuality.invalidMarketMetricCandidates, null);
  assert.equal(report.dataQuality.pendingEntriesRequiringReconciliation, null);
  assert.equal(report.dataQuality.stalePendingEntryCount, null);
  assert.equal(report.dataQuality.oldestPendingEntryAgeSeconds, null);
  assert.equal(report.performance.staleMarkCount, null);
  assert.equal(report.performance.oldestMarkAgeSeconds, null);
});

test("run report counters reject unsafe integers without triggering fabricated readiness blockers", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], tierCounts: {
      premium: Number.MAX_SAFE_INTEGER + 1, qualified: 2.5, exploratory: 0
    }, marketDataCoverage: { complete: true } },
    preflight: { checked: Number.MAX_SAFE_INTEGER + 1, skipped: 2.5, results: [{}] },
    state: { tradingHalted: false, staleMarkCount: Number.MAX_SAFE_INTEGER + 1,
      pendingEntriesRequiringReconciliation: 1.5, stalePendingEntryCount: 2.5,
      totalClosedTradeCount: Number.MAX_SAFE_INTEGER + 1 }
  });
  assert.deepEqual(report.scan.approvedByTier, { premium: 0, qualified: 0, exploratory: 0 });
  assert.equal(report.preflight.checked, 1);
  assert.equal(report.preflight.skipped, 0);
  assert.equal(report.performance.totalClosedTradeCount, 0);
  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.deepEqual(report.readiness.blockers, []);
});

test("run report writer atomically persists concurrent reports with private file permissions", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "predator-report-"));
  const reportPath = path.join(root, "nested", "latest-run-report.json");
  try {
    const results = await Promise.all([
      writeRunReport({ run: "first" }, reportPath),
      writeRunReport({ run: "second" }, reportPath)
    ]);
    assert.deepEqual(results, [reportPath, reportPath]);
    const persisted = JSON.parse(await fs.readFile(reportPath, "utf8"));
    assert.ok(["first", "second"].includes(persisted.run));
    assert.equal((await fs.stat(reportPath)).mode & 0o777, 0o600);
    assert.deepEqual(await fs.readdir(path.dirname(reportPath)), ["latest-run-report.json"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("run report rejects unsafe preflight counters and falls back to measured result count", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: {
      checked: Number.MAX_SAFE_INTEGER + 1,
      skipped: 2.5,
      results: [{ mode: "QUOTE_ONLY" }]
    }
  });
  assert.equal(report.preflight.checked, 1);
  assert.equal(report.preflight.skipped, 0);
  assert.equal(report.pipelineFunnel.quotePreflightChecked, 1);
  assert.equal(report.pipelineFunnel.quotePreflightSkipped, 0);
});

test("run report derives tier counts when provider tier telemetry is not a plain object", () => {
  const report = buildRunReport({
    scan: {
      approved: [
        { volumeTier: "PREMIUM" },
        { volumeTier: "QUALIFIED" },
        { volumeTier: "PREMIUM" }
      ],
      rejected: [],
      tierCounts: ["malformed"],
      marketDataCoverage: { complete: true }
    }
  });
  assert.deepEqual(report.scan.approvedByTier, {
    premium: 2, qualified: 1, exploratory: 0
  });
});

test("run report treats malformed closed-trade collections as an empty sample", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    state: { recentClosedTrades: { realizedPnlUsd: 50 } }
  });
  assert.equal(report.performance.recentClosedTradeSampleSize, 0);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 0);
  assert.equal(report.performance.recentClosedTradeWinRate, null);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 0);
});

test("runScanner supports risk managers without optional snapshot or learning-ledger APIs", async () => {
  const riskManager = {
    async canOpen() { return { ok: true }; }
  };
  const result = await runScanner({
    riskManager,
    scanner: async () => []
  });
  assert.deepEqual(result.approved, []);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.state, null);
  assert.equal(result.selectionDiagnostics.scoreRange, null);
});


test("run report safely defaults malformed top-level inputs and preserves a blocked readiness state", () => {
  const report = buildRunReport({
    scan: null,
    preflight: { results: [null, { mode: "UNKNOWN" }] },
    positionMonitoring: null,
    liveExecution: { results: [null, { status: 4 }] },
    state: null,
    pendingReconciliation: { unresolved: 1 }
  });
  assert.equal(report.scan.scanned, 0);
  assert.equal(report.preflight.results[0].mode, "UNKNOWN");
  assert.equal(report.positions.warning, "POSITION_MONITOR_NOT_RUN");
  assert.equal(report.safety.transactionsSubmitted, false);
  assert.deepEqual(report.readiness.blockers, ["MARKET_DATA_INCOMPLETE", "PENDING_ORDER_RECONCILIATION"]);
});

test("run report classifies all discovery status families and rejects malformed diagnostics", () => {
  const report = buildRunReport({
    scan: {
      approved: [], rejected: [],
      discoveryDiagnostics: [
        { status: "FAILED" }, { status: "INVALID_RESPONSE" },
        { status: "PARTIAL" }, { status: "SKIPPED_NO_API_KEY" },
        { status: "DISABLED" }, null, { status: 9 }
      ],
      marketDataCoverage: { complete: true, failedBatchCount: -1 },
      selectionDiagnostics: { invalidMarketMetricCandidates: Number.MAX_SAFE_INTEGER + 1 }
    },
    preflight: { results: [] }, state: { oldestPendingEntryAgeSeconds: -1 }
  });
  assert.equal(report.dataQuality.discoverySourcesReported, 7);
  assert.equal(report.dataQuality.failedDiscoverySources, 1);
  assert.equal(report.dataQuality.invalidDiscoverySources, 1);
  assert.equal(report.dataQuality.partialDiscoverySources, 1);
  assert.equal(report.dataQuality.skippedDiscoverySources, 2);
  assert.equal(report.dataQuality.marketDataFailedBatches, null);
  assert.equal(report.dataQuality.invalidMarketMetricCandidates, null);
  assert.equal(report.dataQuality.oldestPendingEntryAgeSeconds, null);
});

test("run report falls back to observed tier counts and bounds near-miss diagnostics", () => {
  const nearMisses = Array.from({ length: 25 }, (_, index) => ({ symbol: "N" + index }));
  const report = buildRunReport({
    scan: {
      approved: [
        { volumeTier: "PREMIUM" }, { volumeTier: "PREMIUM" },
        { volumeTier: "QUALIFIED" }, { volumeTier: "EXPLORATORY" }
      ],
      rejected: [{ reason: "LOW_LIQUIDITY, LOW_VOLUME" }, {}, null],
      tierCounts: { premium: -1, qualified: "2", exploratory: 0 },
      nearMisses,
      marketDataCoverage: { complete: true }
    },
    preflight: { results: [] }, state: {}
  });
  assert.deepEqual(report.scan.approvedByTier, { premium: 2, qualified: 1, exploratory: 0 });
  assert.deepEqual(report.scan.rejectionReasonCounts, [
    ["UNKNOWN_REJECTION", 2], ["LOW_LIQUIDITY", 1], ["LOW_VOLUME", 1]
  ]);
  assert.equal(report.scan.nearMisses.length, 20);
});

test("run report excludes absent, blank and non-finite PnL while retaining numeric strings", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: { results: [] },
    state: {
      recentClosedTrades: [
        { realizedPnlUsd: "2.5" }, { realizedPnlUsd: "-1" },
        { realizedPnlUsd: null }, { realizedPnlUsd: "" },
        { realizedPnlUsd: "not-number" }, { realizedPnlUsd: Infinity }
      ]
    }
  });
  assert.equal(report.performance.recentClosedTradeSampleSize, 6);
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeInvalidSampleCount, 4);
  assert.equal(report.performance.recentClosedTradeWinRate, 0.5);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, 1.5);
});


test("run report blocks entries when reconciliation explicitly closes the entry gate", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    pendingReconciliation: { checked: 0, unresolved: 0, entryGateBlocked: true }
  });
  assert.equal(report.readiness.status, "BLOCKED");
  assert.deepEqual(report.readiness.blockers, ["PENDING_ORDER_RECONCILIATION"]);
});

test("run report treats a positive submitted counter as evidence of transaction submission", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    liveExecution: { submitted: 2, results: [] }
  });
  assert.equal(report.safety.transactionsSubmitted, true);
  assert.equal(report.safety.swapTransactionsSubmitted, true);
});

test("run report preserves unknown PnL when finite ledger values overflow in aggregate", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    state: { recentClosedTrades: [
      { realizedPnlUsd: Number.MAX_VALUE }, { realizedPnlUsd: Number.MAX_VALUE }
    ] }
  });
  assert.equal(report.performance.recentClosedTradeValidSampleSize, 2);
  assert.equal(report.performance.recentClosedTradeRealizedPnlUsd, null);
});

test("run report does not treat a negative submitted counter as transaction evidence", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    liveExecution: { submitted: -1, results: [] }
  });
  assert.equal(report.safety.transactionsSubmitted, false);
});

test("run report keeps readiness clear when reconciliation gate and unresolved count are clear", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    pendingReconciliation: { checked: 0, unresolved: 0, entryGateBlocked: false },
    state: { tradingHalted: false, staleMarkCount: 0, stalePendingEntryCount: 0 }
  });
  assert.equal(report.readiness.status, "READY_FOR_PREFLIGHT");
  assert.deepEqual(report.readiness.blockers, []);
});


test("run report normalizes malformed records and bounds untrusted scalar telemetry", () => {
  const report = buildRunReport({
    scan: {
      approved: [null, { volumeTier: "PREMIUM" }],
      rejected: [null, { reason: "  LOW_LIQUIDITY  " }],
      tierCounts: [],
      selectionDiagnostics: [],
      marketDataCoverage: { complete: true },
      discoveryDiagnostics: [null, { status: "FAILED" }]
    },
    preflight: {
      mode: "  QUOTE_ONLY  ",
      results: [null, {
        mint: {}, symbol: "  TEST  ", mode: "  REJECTED  ",
        reason: "  BAD_DATA  ", estimatedTokenOut: { amount: 10 },
        entryTiming: [], rugRisk: {}, execution: "  NOT_EXECUTED  "
      }]
    },
    positionMonitoring: [],
    liveExecution: [],
    state: { pendingEntriesByStatus: [] },
    pendingReconciliation: [],
    timestamp: "   "
  });
  assert.equal(report.timestamp.length > 0, true);
  assert.equal(report.scan.approvedByTier.premium, 1);
  assert.equal(report.preflight.results[0].mint, null);
  assert.equal(report.preflight.results[0].symbol, "UNKNOWN");
  assert.equal(report.preflight.results[0].estimatedTokenOut, null);
  assert.equal(report.preflight.results[0].entryTiming, null);
  assert.equal(report.preflight.results[0].rugRisk, null);
  assert.equal(report.positions.warning, "POSITION_MONITOR_NOT_RUN");
  assert.equal(report.liveOrders.mode, "LIVE_EXECUTION_DISABLED");
  assert.equal(report.dataQuality.pendingEntriesByStatus, null);
});

test("run report trims execution status labels and uses safe fallback for invalid timestamps", () => {
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    liveExecution: { submitted: 1, results: [{ status: " SWAP_V2_BUY_CONFIRMED " }] },
    timestamp: {}
  });
  assert.equal(report.timestamp.length > 0, true);
  assert.equal(report.safety.successfulTransactions, 1);
  assert.equal(report.safety.transactionsSubmitted, true);
});

test("writeRunReport rejects malformed report inputs and invalid paths before filesystem work", async () => {
  await assert.rejects(writeRunReport([], path.join(os.tmpdir(), "bad-report.json")), /RUN_REPORT_INVALID/);
  await assert.rejects(writeRunReport({ safe: true }, ""), /RUN_REPORT_PATH_INVALID/);
});



test("startup rejects malformed risk-manager and dependency contracts before initialization", async () => {
  await assert.rejects(startBot({ riskManager: null }), /PERSISTENT_RISK_MANAGER_INVALID/);
  const riskManager = fakeRiskManager();
  await assert.rejects(startBot({ riskManager, scanner: null }), /BOT_DEPENDENCY_INVALID/);
  await assert.rejects(startBot({ riskManager, candidatePreflight: null }), /BOT_DEPENDENCY_INVALID/);
  await assert.rejects(startBot({ riskManager, liveCandidateExecutor: null }), /BOT_DEPENDENCY_INVALID/);
});



test("scan result validation fails closed on malformed shapes and preserves valid results", () => {
  assert.throws(() => validateScanResult(null), /BOT_SCAN_RESULT_INVALID/);
  assert.throws(() => validateScanResult({ approved: [], rejected: null }), /BOT_SCAN_RESULT_INVALID/);
  assert.throws(() => validateScanResult({ approved: {}, rejected: [] }), /BOT_SCAN_RESULT_INVALID/);
  const valid = { approved: [], rejected: [] };
  assert.equal(validateScanResult(valid), valid);
});


test("scanner rejects a non-array provider result before ranking candidates", async () => {
  await assert.rejects(
    runScanner({ riskManager: fakeRiskManager(), scanner: async () => null }),
    /SCANNER_TOKEN_COLLECTION_INVALID/
  );
});

test("duplicate eligible scanner mints are rejected and missing telemetry is zero-normalized", async () => {
  const result = await runScanner({
    riskManager: fakeRiskManager(),
    scanner: async () => [
      { address: "duplicate-mint", eligible: true },
      { address: "duplicate-mint", eligible: true }
    ]
  });
  const duplicate = result.rejected.find(item => item.reason === "DUPLICATE_MINT_IN_SCANNER_OUTPUT");
  assert.ok(duplicate);
  assert.equal(duplicate.symbol, "UNKNOWN");
  assert.equal(duplicate.volume24h, 0);
  assert.equal(duplicate.liquidity, 0);
  assert.equal(duplicate.transactions24h, 0);
});

test("runScanner reports optional learning and candidate intelligence fields when available", async () => {
  const riskManager = {
    async canOpen() { return { ok: true }; },
    async init() { return {}; },
    snapshot() { return { recentClosedTrades: [] }; },
    async getClosedTradesForLearning() { return []; }
  };
  const result = await runScanner({
    riskManager,
    scanner: async () => [{
      address: "intelligence-mint",
      symbol: "INTEL",
      eligible: true,
      score: 91,
      brainScore: 88,
      brainBonus: 3,
      jupiterOrganicScore: 76,
      jupiterVerified: true,
      jupiterHolderCount: 420,
      learningPrediction: 0.64,
      learningConfidence: 0.82
    }]
  });
  const candidate = result.selectionDiagnostics.topCandidates[0];
  assert.equal(result.approved[0].address, "intelligence-mint");
  assert.equal(candidate.brainScore, 91);
  assert.equal(candidate.brainBonus, 0);
  assert.equal(candidate.jupiterOrganicScore, 76);
  assert.equal(candidate.jupiterVerified, true);
  assert.equal(candidate.jupiterHolderCount, 420);
  assert.ok(Number.isFinite(candidate.learningPrediction));
  assert.ok(Number.isFinite(candidate.learningConfidence));
  assert.ok(candidate.learningConfidence >= 0 && candidate.learningConfidence <= 1);
});

test("run report preserves validated numeric quote telemetry and structured entry timing", () => {
  const entryTiming = { status: "FAVORABLE", confidence: 0.9 };
  const report = buildRunReport({
    scan: { approved: [], rejected: [], marketDataCoverage: { complete: true } },
    preflight: {
      results: [{
        estimatedTokenOut: 12345,
        estimatedUsdcBack: 19.4,
        roundTripLossPercent: 3,
        entryTiming
      }]
    }
  });
  assert.equal(report.preflight.results[0].estimatedTokenOut, 12345);
  assert.equal(report.preflight.results[0].estimatedUsdcBack, 19.4);
  assert.equal(report.preflight.results[0].roundTripLossPercent, 3);
  assert.deepEqual(report.preflight.results[0].entryTiming, entryTiming);
});


test("emergency shield blocks new preflight and live-entry attempts when discovery feeds degrade", async () => {
  const riskManager = fakeRiskManager();
  let preflightCalled = false;
  let liveExecutorCalled = false;
  const tokens = [];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: { complete: true, requestedTokens: 0, totalBatches: 0, completedBatches: 0 }
  });
  Object.defineProperty(tokens, "scannerHealth", {
    value: { marketDataComplete: true, durationMs: 1000, discoveryFeedCount: 4, discoveryFeedFailures: 3 }
  });
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    candidatePreflight: async () => {
      preflightCalled = true;
      return { mode: "QUOTE_ONLY_PREFLIGHT", checked: 0, results: [] };
    },
    liveCandidateExecutor: async () => {
      liveExecutorCalled = true;
      return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [] };
    }
  });
  assert.equal(preflightCalled, false);
  assert.equal(liveExecutorCalled, false);
  assert.equal(result.preflight.warning, "PREDATOR_EMERGENCY_SHIELD_BLOCKED");
  assert.equal(result.emergencyShield.allowNewEntries, false);
  assert.ok(result.emergencyShield.blockers.includes("DISCOVERY_FEEDS_DEGRADED"));
});


test("run report publishes all six advanced intelligence diagnostics without bypassing safety", () => {
  const now = Date.now();
  const report = buildRunReport({
    scan: {
      approved: [{ address: "mint-a", symbol: "A" }],
      rejected: [],
      walletNetwork: {
        wallets: ["a", "b", "c"].map(address => ({ address })),
        edges: [{ from: "a", to: "b", type: "SHARED_FUNDER" },
          { from: "b", to: "c", type: "CO_TRADING" }]
      },
      portfolioPositions: [{ valueUsd: 100, exposureGroup: "meme" }],
      portfolioExposureCandidates: [{ proposedExposureUsd: 20, exposureGroup: "meme" }],
      correlationPairs: [{ assetA: "A", assetB: "B", correlation: 0.8 }],
      onChainEvents: [{ type: "MINT_AUTHORITY_ENABLED", timestamp: now - 1000 }],
      signalOutcomes: Array.from({ length: 20 }, (_, index) => ({
        signal: "EARLY_VOLUME", profitable: index < 12, pnlPercent: index < 12 ? 5 : -3
      }))
    },
    preflight: { results: [{
      mint: "mint-a", roundTripLossPercent: 1,
      routeOptions: [{ routeId: "route-a", outAmountUsd: 20, feeUsd: 0.1, latencyMs: 100,
        priceImpactPercent: 0.2, successRate: 0.99 }]
    }] },
    liveExecution: { results: [{
      mint: "mint-a", status: "SWAP_V2_BUY_CONFIRMED",
      executionSlippagePercent: 0.8, realizedPnlPercent: 2
    }] },
    state: {}
  });
  const intelligence = report.advancedIntelligence;
  assert.equal(intelligence.walletNetwork.clusterCount, 1);
  assert.equal(intelligence.portfolioExposure.combinedExposureUsd, 120);
  assert.equal(intelligence.onChainEvents.level, "HIGH");
  assert.equal(intelligence.signalCalibration.status, "CALIBRATED");
  assert.equal(intelligence.executionRoutes.selectedRouteId, "route-a");
  assert.equal(intelligence.tradeAutopsies[0].outcome, "PROFITABLE");
  assert.equal(report.safety.transactionsSubmitted, true);
  assert.equal(report.liveExecution, false);
});


test("early-entry qualification admits only young liquid pairs with confirmed short-window buying", () => {
  const token = {
    marketMetricsValid: true, liquidityMetricsValid: true,
    address: "early-mint", pairAddress: "early-pair", pairAgeStatus: "NEW_LAUNCH",
    ageHours: 2, price: 0.00001, liquidity: 180_000, volume24h: 120_000,
    transactions24h: 500, buyRatio24h: 0.62,
    priceChanges: { fiveMinutes: 3, oneHour: 12, sixHours: 25, twentyFourHours: 30 },
    activity: {
      fiveMinutes: { volume: 35_000, transactions: 80, buyRatio: 0.68 },
      oneHour: { volume: 250_000, transactions: 450, buyRatio: 0.64 },
      sixHours: { volume: 500_000, transactions: 900, buyRatio: 0.61 }
    }
  };
  assert.deepEqual(getRejectionReasons(token), []);
  token.earlyEntry = evaluateEarlyEntry(token);
  assert.equal(token.earlyEntry.eligible, true);
  assert.ok(scoreCandidate(token).earlyEntryScore > 0);
});

test("early-entry-qualified launches bypass established ACTIVE-tier depth and pressure floors", () => {
  const token = {
    marketMetricsValid: true,
    liquidityMetricsValid: true,
    address: "peerswap-mint",
    pairAddress: "peerswap-pair",
    pairAgeStatus: "NEW_LAUNCH",
    ageHours: 3.2,
    price: 0.00001,
    liquidity: 15_240.76,
    volume24h: 314_767.12,
    transactions24h: 2_000,
    buyRatio24h: 0.5782,
    priceChanges: {
      fiveMinutes: 6.64,
      oneHour: 8.17,
      sixHours: -20.05,
      twentyFourHours: -20.05
    },
    activity: {
      fiveMinutes: { volume: 593.71, transactions: 21, buyRatio: 0.8571 },
      oneHour: { volume: 20_249.57, transactions: 569, buyRatio: 0.6309 },
      sixHours: { volume: 100_000, transactions: 1_000, buyRatio: 0.55 }
    }
  };

  const earlyEntry = evaluateEarlyEntry(token);
  assert.equal(earlyEntry.eligible, true);
  assert.deepEqual(getRejectionReasons(token), []);
});

test("early-entry qualification rejects stale, thin, weakly bought, or extended pairs", () => {
  const base = {
    marketMetricsValid: true, ageHours: 2, liquidity: 180_000, buyRatio24h: 0.62,
    priceChanges: { fiveMinutes: 3, oneHour: 12, sixHours: 25 },
    activity: {
      fiveMinutes: { volume: 35_000, transactions: 80, buyRatio: 0.68 },
      oneHour: { volume: 250_000, transactions: 450, buyRatio: 0.64 }
    }
  };
  assert.ok(evaluateEarlyEntry({ ...base, ageHours: 48.01 }).reasons.includes("EARLY_ENTRY_PAIR_AGE_OVER_48H_OR_UNKNOWN"));
  assert.ok(evaluateEarlyEntry({ ...base, liquidity: 9_999 }).reasons.includes("EARLY_ENTRY_LIQUIDITY_BELOW_10000"));
  assert.ok(evaluateEarlyEntry({ ...base, priceChanges: { ...base.priceChanges, fiveMinutes: 9 } }).reasons.includes("EARLY_ENTRY_5M_PRICE_MOVE_OUTSIDE_RANGE"));
  assert.ok(evaluateEarlyEntry({ ...base, activity: { ...base.activity, fiveMinutes: { volume: 35_000, transactions: 80, buyRatio: 0.49 } } }).reasons.includes("EARLY_ENTRY_5M_BUY_RATIO_OUTSIDE_RANGE"));
  assert.equal(evaluateEarlyEntry({ ...base, marketMetricsValid: false }).eligible, false);
});



test("all scanner and risk-approved candidates reach quote preflight regardless of early-entry classification", async () => {
  const riskManager = fakeRiskManager();
  const tokens = [
    { address: "mint-established", symbol: "EST", eligible: true, score: 95,
      earlyEntry: { eligible: false, reasons: ["EARLY_ENTRY_PAIR_AGE_OVER_48H_OR_UNKNOWN"] } },
    { address: "mint-early", symbol: "EARLY", eligible: true, score: 80,
      earlyEntry: { eligible: true, reasons: [] } }
  ];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: { complete: true, requestedTokens: 2, totalBatches: 1, completedBatches: 1, failedBatchCount: 0 }
  });
  let preflightMints = null;
  let executionMints = null;
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    candidatePreflight: async input => {
      preflightMints = input.candidates.map(item => item.address);
      return { mode: "QUOTE_ONLY_PREFLIGHT", checked: 2, skipped: 0,
        results: [
          { mint: "mint-established", mode: "QUOTE_ONLY", execution: "NOT_EXECUTED" },
          { mint: "mint-early", mode: "QUOTE_ONLY", execution: "NOT_EXECUTED" }
        ] };
    },
    liveCandidateExecutor: async input => {
      executionMints = input.candidates.map(item => item.address);
      return { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [], noTransactionsSubmitted: true };
    }
  });
  assert.deepEqual(result.approved.map(item => item.address), ["mint-established", "mint-early"]);
  assert.deepEqual(result.entryCandidates.map(item => item.address), ["mint-established", "mint-early"]);
  assert.deepEqual(result.earlyEntryQualifiedCandidates.map(item => item.address), ["mint-early"]);
  assert.deepEqual(result.earlyEntryNotQualified.map(item => item.mint), ["mint-established"]);
  assert.deepEqual(result.entryGateRejected, []);
  assert.deepEqual(preflightMints, ["mint-established", "mint-early"]);
  assert.deepEqual(executionMints, ["mint-established", "mint-early"]);
});


test("run report exposes provider health and learning validation progress", () => {
  const report = buildRunReport({
    scan: {
      approved: [], rejected: [],
      scannerHealth: { discoveryFeedFailures: 0, failedMarketBatches: 0, malformedPairs: 0 },
      discoveryDiagnostics: [{ source: "dex", status: "OK" }],
      marketDataCoverage: { complete: true },
      intelligence: {
        trained: false, examples: 12, minTrainingExamples: 20, confidence: 0.4,
        learningRateQualityFactor: 0.5,
        validation: { evaluatedPredictions: 14, directionalAccuracy: 0.6,
          balancedDirectionalAccuracy: 0.58, validationFactor: 0.52 }
      }
    },
    preflight: { results: [] },
    liveExecution: { results: [] },
    state: { recentClosedTrades: [], openPositions: 0 }
  });
  assert.equal(report.providerHealth.status, "HEALTHY");
  assert.equal(report.learningReadiness.trainingExamplesRemaining, 8);
  assert.equal(report.learningReadiness.validation.evaluatedPredictions, 14);
  assert.equal(report.learningReadiness.validation.balancedDirectionalAccuracy, 0.58);
  assert.equal(report.walletReconciliation.checked, 0);
});


test("signal calibration uses only confirmed closed trades with recorded entry predictions", async () => {
  const riskManager = fakeRiskManager();
  riskManager.getClosedTradesForLearning = async () => [
    { orderId: "confirmed-win", costUsd: 20, realizedPnlUsd: 4, learningPrediction: 0.45 },
    { orderId: "confirmed-loss", costUsd: 20, realizedPnlUsd: -2, learningPrediction: -0.3 },
    { orderId: "legacy-no-prediction", costUsd: 20, realizedPnlUsd: 3 },
    { costUsd: 20, realizedPnlUsd: 2, learningPrediction: 0.5 },
    { orderId: "bad-cost", costUsd: 0, realizedPnlUsd: 2, learningPrediction: 0.5 }
  ];
  const scan = await runScanner({ riskManager, scanner: async () => [] });
  assert.deepEqual(scan.signalOutcomes, [
    { signal: "MODEL_BULLISH", profitable: true, pnlPercent: 20 },
    { signal: "MODEL_BEARISH", profitable: false, pnlPercent: -10 }
  ]);
  const report = buildRunReport({
    scan,
    preflight: { results: [] },
    liveExecution: { results: [] },
    state: scan.state
  });
  assert.equal(report.advancedIntelligence.signalCalibration.status, "INSUFFICIENT_HISTORY");
  assert.equal(report.advancedIntelligence.signalCalibration.signals.length, 2);
  assert.equal(report.advancedIntelligence.signalCalibration.signals[0].sampleCount, 1);
  assert.equal(report.advancedIntelligence.integrationStatus.systems.signalCalibration.status, "DATA_AVAILABLE");
});

test("advanced portfolio diagnostics use authoritative persistent positions without changing entry gates", async () => {
  const riskManager = fakeRiskManager();
  riskManager.getPositions = async () => [{
    mint: "position-mint",
    symbol: "HELD",
    costUsd: 20,
    unrealizedPnlUsd: 2.5
  }];
  const scan = await runScanner({
    riskManager,
    scanner: async () => []
  });
  assert.deepEqual(scan.portfolioPositions, [{
    mint: "position-mint",
    symbol: "HELD",
    valueUsd: 22.5
  }]);
  assert.equal(scan.portfolioPositionFeedStatus, "AVAILABLE");
  assert.deepEqual(scan.portfolioExposureCandidates, []);
  const report = buildRunReport({
    scan,
    preflight: { results: [] },
    state: scan.state
  });
  assert.equal(report.advancedIntelligence.integrationStatus.systems.portfolioExposure.status, "DATA_AVAILABLE");
  assert.equal(report.advancedIntelligence.portfolioExposure.openExposureUsd, 22.5);
  assert.equal(report.advancedIntelligence.portfolioExposure.proposedExposureUsd, 0);
});


test("run report measures qualified opportunities per hour instead of raw discoveries", () => {
  const report = buildRunReport({
    scan: {
      approved: [{ address: "mint-a", symbol: "AAA" }],
      rejected: [{ mint: "mint-b", symbol: "BBB", stage: "PORTFOLIO_RISK", reason: "COOLDOWN" }],
      selectionDiagnostics: { candidatesRanked: 100, eligibleBeforePortfolioRisk: 4, rejectedByScanner: 96 },
      marketDataCoverage: { requestedTokens: 100 }
    },
    preflight: { results: [{ mint: "mint-a", mode: "QUOTE_ONLY" }] },
    liveExecution: { results: [{ mint: "mint-a", status: "SWAP_V2_BUY_CONFIRMED", signature: "confirmed-signature" }] },
    state: { tradingHalted: false },
    runDurationMs: 3_600_000
  });
  assert.equal(report.opportunityMetrics.scannerEligiblePerHour, 4);
  assert.equal(report.opportunityMetrics.portfolioApprovedPerHour, 1);
  assert.equal(report.opportunityMetrics.quotePreflightPassedPerHour, 1);
  assert.equal(report.opportunityMetrics.confirmedBuysPerHour, 1);
  assert.equal(report.rejectionStageCounts[0][0], "PORTFOLIO_RISK");
});
