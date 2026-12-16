"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CONFIG, validateConfig, runScanner, buildRunReport, startBot } = require("../bot");
const { SETTINGS: SCANNER_SETTINGS } = require("../scanner");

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
        { address: "mint-ready", symbol: "READY", eligible: true, score: 91 }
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
  assert.equal(result.intelligence.examples, 0);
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
    marketDataFailedBatches: 2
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
    marketDataFailedBatches: 1
  });
});


test("incomplete market-data coverage blocks new-entry preflight and execution", async () => {
  const riskManager = fakeRiskManager();
  const tokens = [];
  Object.defineProperty(tokens, "marketDataCoverage", {
    value: {
      requestedTokens: 100, totalBatches: 4, completedBatches: 3,
      failedBatchCount: 1, receivedPairs: 75, complete: false
    }
  });
  let preflightCalled = false;
  let executionInput = null;
  const result = await startBot({
    riskManager,
    scanner: async () => tokens,
    candidatePreflight: async () => {
      preflightCalled = true;
      throw new Error("preflight must not run");
    },
    liveCandidateExecutor: async input => {
      executionInput = input;
      return { mode: "BLOCKED", submitted: 0, results: [], noTransactionsSubmitted: true };
    }
  });
  assert.equal(preflightCalled, false);
  assert.equal(result.preflight.mode, "SWAP_V2_PREFLIGHT_BLOCKED");
  assert.equal(result.preflight.warning, "MARKET_DATA_INCOMPLETE_NO_LIVE_ENTRIES");
  assert.equal(executionInput.preflight.results.length, 0);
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
  const riskManager = fakeRiskManager();
  riskManager.getPositions = async () => [];
  await assert.rejects(
    startBot({ riskManager, scanner: async () => [] }),
    /EXPECTED_WALLET_REQUIRED/
  );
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
  assert.deepEqual(result.positionMonitoring, {
    checked: 0, results: [], warning: "NO_OPEN_POSITIONS"
  });
  assert.equal(result.preflight.mode, "SWAP_V2_PREFLIGHT_BLOCKED");
  assert.equal((await fs.stat(path.join(dir, "latest-run-report.json"))).isFile(), true);
});
