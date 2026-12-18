"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { safeErrorCode } = require("./runtime-hardening");

const { scanTokens, SETTINGS: SCANNER_SETTINGS } = require("./scanner");
const { RiskManager, CONFIG: RISK_CONFIG } = require("./risk-manager");
const { JupiterExecutor } = require("./jupiter-executor");
const { SwapV2PositionMonitor } = require("./swap-v2-position-monitor");
const { ReadOnlyBalanceChecker } = require("./read-only-balance-checker");
const { JupiterTokenSafetyChecker } = require("./jupiter-token-safety");
const { runCandidatePreflight, createRateLimitedExecutor } = require("./candidate-preflight");
const { executeLiveSwapCandidates } = require("./swap-v2-live-trading");
const { LIVE_CONFIRMATION } = require("./jupiter-executor");
const { PredatorBrain } = require("./learning-brain");
const { buildStrategySuccessProfile } = require("./strategy-success-engine");
const { analyzeMarketRegime, getRegimeRankingPenalty } = require("./market-regime");
const { reconcilePendingOrders } = require("./pending-order-reconciler");
const { buildConversionFunnel, buildCandidateDecisionTrace, analyzeMarketDataCoverage, analyzeLiveExecutionHealth, analyzeProviderHealth } = require("./trade-intelligence");
const {
  analyzeWalletNetwork, assessPortfolioExposure, analyzeOnChainEvents,
  calibrateSignals, rankExecutionRoutes, buildTradeAutopsy,
  auditAdvancedIntelligenceInputs
} = require("./advanced-intelligence");
const { evaluateEmergencyShield } = require("./predator-gadgets");
const { createSolanaPendingOrderLookup } = require("./solana-pending-order-lookup");
const { createAdvancedIntelligenceProvider } = require("./advanced-intelligence-provider");
const { scoreTradeQuality, attributeClosedTrades, analyzeCoordinatedWalletActivity, ShadowTradingLab } = require("./predator-next-level");
const { optimizeEntryTiming, runStrategyTournament, analyzeExecutionQuality } = require("./predator-optimization-lab");
const { compareLiveAndShadow, detectFalsePositiveSignals, analyzeRegimePerformance } = require("./predator-evidence-lab");
const { buildPerformanceIntelligence } = require("./performance-intelligence");
const { buildSellOperationsReport, reconcilePendingSell } = require("./sell-exit-operations");
const { createRealtimeMomentumProvider } = require("./realtime-momentum-provider");
const { buildPredatorMonsterIntelligence, rankCandidatesForLiveSelection } = require("./predator-monster-intelligence");
const { evaluateFreshEntryThreats, rankPortfolioCandidates, buildSixEngineOperationalReport } = require("./predator-six-engine");
const { assessExecutionHealth } = require("./predator-four-engine-upgrade");

const EARLY_ENTRY_DIAGNOSTICS_LIMIT = 1_000;

const CONFIG = Object.freeze({
  name: "Predator X",
  network: "solana",
  bankrollUSD: 100,
  tradeSizeUSD: 20,
  maxOpenPositions: 5,
  maxPositionExposureUSD: 100,
  stopLossPercent: 15,
  takeProfitPercent: 30,
  maxDailyLossUSD: 50,
  minLiquidity: 10000,
  minVolume24h: 10_000_000,
  minQualifiedVolume24h: 2_000_000,
  minQualifiedLiquidity: 50_000,
  minQualifiedTransactions24h: 250,
  minExploratoryVolume24h: 1_000_000,
  minExploratoryLiquidity: 75_000,
  minExploratoryTransactions24h: 200,
  minTransactions24h: 50,
  autoBuy: process.env.PREDATOR_X_LIVE_TRADING_ENABLED === "true",
  autoSell: process.env.PREDATOR_X_LIVE_TRADING_ENABLED === "true",
  liveTradingEnabled: process.env.PREDATOR_X_LIVE_TRADING_ENABLED === "true",
  forceExitAllPositions: process.env.PREDATOR_X_FORCE_EXIT_ALL === "true"
});

function validateConfig({ config = CONFIG, scannerSettings = SCANNER_SETTINGS, riskConfig = RISK_CONFIG, env = process.env } = {}) {
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      !scannerSettings || typeof scannerSettings !== "object" ||
      !riskConfig || typeof riskConfig !== "object" ||
      !env || typeof env !== "object") {
    throw new Error("Invalid bot configuration shape.");
  }
  if (!Number.isFinite(config.bankrollUSD) || config.bankrollUSD <= 0 ||
      !Number.isFinite(config.tradeSizeUSD) || config.tradeSizeUSD <= 0) {
    throw new Error("Invalid bankroll or trade size: positive finite values are required.");
  }
  if (!Number.isFinite(config.stopLossPercent) || config.stopLossPercent <= 0 ||
      !Number.isFinite(config.takeProfitPercent) || config.takeProfitPercent <= 0) {
    throw new Error("Invalid exit thresholds.");
  }
  const positiveLimits = ["maxOpenPositions", "maxDailyLossUSD"];
  for (const key of positiveLimits) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) {
      throw new Error("Invalid positive bot limit: " + key);
    }
  }
  if (!Number.isInteger(config.maxOpenPositions)) {
    throw new Error("Invalid positive bot limit: maxOpenPositions");
  }
  if (config.tradeSizeUSD > config.bankrollUSD) {
    throw new Error("Trade size exceeds bankroll.");
  }
  if (!Number.isFinite(config.maxPositionExposureUSD) ||
      config.maxPositionExposureUSD < config.tradeSizeUSD ||
      config.maxPositionExposureUSD > config.bankrollUSD ||
      config.tradeSizeUSD * config.maxOpenPositions > config.maxPositionExposureUSD) {
    throw new Error("Invalid maximum portfolio exposure.");
  }
  if (config.maxDailyLossUSD > config.bankrollUSD) {
    throw new Error("Daily loss limit exceeds bankroll.");
  }
  if (
    config.minLiquidity !== scannerSettings.minLiquidity ||
    config.minVolume24h !== scannerSettings.minVolume24h ||
    config.minQualifiedVolume24h !== scannerSettings.minQualifiedVolume24h ||
    config.minQualifiedLiquidity !== scannerSettings.minQualifiedLiquidity ||
    config.minQualifiedTransactions24h !== scannerSettings.minQualifiedTransactions24h ||
    config.minExploratoryVolume24h !== scannerSettings.minExploratoryVolume24h ||
    config.minExploratoryLiquidity !== scannerSettings.minExploratoryLiquidity ||
    config.minExploratoryTransactions24h !== scannerSettings.minExploratoryTransactions24h ||
    config.minTransactions24h !== scannerSettings.minTransactions24h
  ) {
    throw new Error("Bot and scanner eligibility thresholds do not match.");
  }
  if (
    config.tradeSizeUSD !== riskConfig.tradeSizeUsd ||
    config.maxOpenPositions !== riskConfig.maxOpenPositions ||
    config.maxPositionExposureUSD !== riskConfig.maxPositionExposureUsd ||
    config.maxDailyLossUSD !== riskConfig.maxDailyLossUsd
  ) {
    throw new Error("Bot and persistent risk-manager limits do not match.");
  }
  if ((config.liveTradingEnabled || config.autoBuy || config.autoSell) &&
      env.PREDATOR_X_LIVE_CONFIRMATION !== LIVE_CONFIRMATION) {
    throw new Error("LIVE_AUTOMATION_CONFIRMATION_REQUIRED");
  }
  return true;
}

async function runScanner({ scanner = scanTokens, riskManager,
  advancedIntelligenceProvider = createAdvancedIntelligenceProvider() } = {}) {
  if (!riskManager || typeof riskManager.canOpen !== "function") {
    throw new Error("Persistent risk manager is required.");
  }

  console.log("\n================================");
  console.log("PREDATOR X: SCANNING / READ-ONLY PREFLIGHT");
  console.log("================================\n");

  const tokens = await scanner();
  if (!Array.isArray(tokens)) {
    throw new Error("SCANNER_TOKEN_COLLECTION_INVALID");
  }
  const brain = new PredatorBrain();
  await brain.init();
  const ledger = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : null;
  const learningTrades = typeof riskManager.getClosedTradesForLearning === "function"
    ? await riskManager.getClosedTradesForLearning()
    : (ledger?.recentClosedTrades || []);
  const learning = await brain.learnFromClosedTrades(learningTrades);
  const strategySuccessProfile = buildStrategySuccessProfile(learningTrades);
  // Calibrate entry-direction buckets only from confirmed closed ledger trades
  // that retained a finite entry prediction and realized outcome.
  const signalOutcomes = learningTrades
    .filter(trade => trade && typeof trade.orderId === "string" && trade.orderId.trim() &&
      Number.isFinite(trade.costUsd) && trade.costUsd > 0 &&
      Number.isFinite(trade.realizedPnlUsd) &&
      Number.isFinite(trade.learningPrediction) &&
      trade.learningPrediction >= -1 && trade.learningPrediction <= 1)
    .map(trade => ({
      signal: trade.learningPrediction >= 0.1 ? "MODEL_BULLISH" :
        trade.learningPrediction <= -0.1 ? "MODEL_BEARISH" : "MODEL_NEUTRAL",
      profitable: trade.realizedPnlUsd > 0,
      pnlPercent: Number(((trade.realizedPnlUsd / trade.costUsd) * 100).toFixed(4))
    }));
  const marketRegime = analyzeMarketRegime(tokens);
  const rawRankedTokens = brain.rankCandidates(tokens);
  if (!Array.isArray(rawRankedTokens)) {
    throw new Error("RANKED_TOKEN_COLLECTION_INVALID");
  }
  const qualityScoredTokens = rawRankedTokens.map(token => ({
    ...token,
    qualityScore: scoreTradeQuality(token, { marketRegime })
  }));
  const regimeRankedTokens = qualityScoredTokens.map(token => {
    const regimeRankingPenalty = getRegimeRankingPenalty(token, marketRegime);
    return { ...token, regimeRankingPenalty,
      brainScore: Number((Number(token.brainScore || 0) - regimeRankingPenalty).toFixed(2)) };
  });
  // Predator's early-momentum evidence now changes the real candidate order
  // used by the approval/preflight pipeline; scanner and risk gates remain mandatory.
  const rankedTokens = rankCandidatesForLiveSelection(regimeRankedTokens, { strategySuccessProfile });
  let shadowTrading = { status: "UNAVAILABLE", reason: "SHADOW_LAB_NOT_RUN",
    policy: "SHADOW_ONLY_NO_WALLET_ACCESS_NO_ORDER_SUBMISSION" };
  try {
    const shadowLab = new ShadowTradingLab();
    await shadowLab.init();
    shadowTrading = await shadowLab.observe(rankedTokens.filter(token => token?.eligible === true)
      .slice(0, 100));
  } catch (error) {
    shadowTrading = { status: "UNAVAILABLE",
      reason: safeErrorCode(error, "PROVIDER_FAILED", 120),
      policy: "SHADOW_LAB_FAILURE_DOES_NOT_CHANGE_LIVE_TRADING_GATES" };
  }
  console.log("PREDATOR INTELLIGENCE:", JSON.stringify({ ...brain.snapshot(), learnedThisRun: learning.learned }));
  const approved = [];
  const rejected = [];
  const seenEligibleMints = new Set();

  for (const token of rankedTokens) {
    if (!token || token.eligible !== true || typeof token.address !== "string" || !token.address.trim()) {
      rejected.push({
        mint: typeof token?.address === "string" ? token.address.trim() : null,
        stage: "SCANNER_FILTER",
        symbol: token?.symbol || "UNKNOWN",
        reason: Array.isArray(token?.rejectionReasons) && token.rejectionReasons.length > 0
          ? token.rejectionReasons.join(", ")
          : "SCANNER_REJECTED",
        volumeTier: token?.volumeTier || "UNKNOWN",
        volume24h: Number(token?.volume24h) || 0,
        liquidity: Number(token?.liquidity) || 0,
        transactions24h: Number(token?.transactions24h) || 0
      });
      continue;
    }

    const mint = token.address.trim();
    if (seenEligibleMints.has(mint)) {
      rejected.push({
        mint,
        stage: "PORTFOLIO_DEDUP",
        symbol: token.symbol || "UNKNOWN",
        reason: "DUPLICATE_MINT_IN_SCANNER_OUTPUT",
        volumeTier: token.volumeTier || "UNKNOWN",
        volume24h: Number(token.volume24h) || 0,
        liquidity: Number(token.liquidity) || 0,
        transactions24h: Number(token.transactions24h) || 0
      });
      continue;
    }
    seenEligibleMints.add(mint);

    if (!marketRegime.entryAllowed) {
      rejected.push({
        mint,
        stage: "MARKET_REGIME",
        symbol: token.symbol || "UNKNOWN",
        reason: "MARKET_REGIME_RISK_OFF",
        marketRegime: marketRegime.status,
        volumeTier: token.volumeTier || "UNKNOWN",
        volume24h: Number(token.volume24h) || 0,
        liquidity: Number(token.liquidity) || 0,
        transactions24h: Number(token.transactions24h) || 0
      });
      continue;
    }

    // Use the same canonical mint identity for deduplication, risk checks,
    // and downstream approval. Whitespace must never create a second ledger key.
    const risk = await riskManager.canOpen({
      mint,
      symbol: token.symbol || "UNKNOWN",
      costUsd: CONFIG.tradeSizeUSD
    });

    if (!risk || risk.ok !== true) {
      rejected.push({
        mint,
        stage: "PORTFOLIO_RISK",
        symbol: token.symbol || "UNKNOWN",
        reason: risk?.reason || "PERSISTENT_RISK_REJECTED",
        volumeTier: token.volumeTier || "UNKNOWN",
        volume24h: Number(token.volume24h) || 0,
        liquidity: Number(token.liquidity) || 0,
        transactions24h: Number(token.transactions24h) || 0
      });
      continue;
    }

    approved.push({
      ...token,
      address: mint,
      suggestedPositionSize: CONFIG.tradeSizeUSD,
      executionStatus: "NOT_EXECUTED"
    });
  }

  approved.sort((a, b) => (b.brainScore || b.score || 0) - (a.brainScore || a.score || 0));

  // Scanner eligibility already enforces either the standard volume-tier
  // requirements or the dedicated early-entry requirements. Early-entry is
  // an additional discovery lane, not a second mandatory gate for every coin.
  // Only scanner-approved AND portfolio-risk-approved candidates reach preflight.
  let entryCandidates = approved;
  const earlyEntryQualifiedCandidates = approved.filter(token =>
    isRecord(token.earlyEntry) && token.earlyEntry.eligible === true
  );
  const earlyEntryNotQualified = approved
    .filter(token => !isRecord(token.earlyEntry) || token.earlyEntry.eligible !== true)
    .map(token => ({
      symbol: token.symbol || "UNKNOWN",
      mint: token.address,
      reason: !isRecord(token.earlyEntry)
        ? "EARLY_ENTRY_METADATA_MISSING"
        : "EARLY_ENTRY_NOT_QUALIFIED",
      earlyEntryRejectionReasons: Array.isArray(token.earlyEntry?.reasons)
        ? token.earlyEntry.reasons : []
    }));
  // Retain the legacy field as an explicit zero: early-entry classification
  // no longer rejects standard-tier candidates after scanner/risk approval.
  const entryGateRejected = [];

  const state = typeof riskManager.snapshot === "function"
    ? riskManager.snapshot()
    : null;
  // Feed the advanced portfolio report from the authoritative persistent ledger.
  // This is diagnostics-only: it does not alter eligibility, sizing, or execution.
  let portfolioPositionFeedStatus = "UNAVAILABLE";
  let portfolioPositions = [];
  if (typeof riskManager.getPositions === "function") {
    try {
      const ledgerPositions = await riskManager.getPositions();
      if (Array.isArray(ledgerPositions)) {
        portfolioPositions = ledgerPositions
          .filter(position => position && typeof position.mint === "string" &&
            Number.isFinite(position.costUsd) && position.costUsd > 0)
          .map(position => ({
            mint: position.mint,
            symbol: typeof position.symbol === "string" ? position.symbol : "UNKNOWN",
            valueUsd: Math.max(0, position.costUsd +
              (Number.isFinite(position.unrealizedPnlUsd) ? position.unrealizedPnlUsd : 0))
          }));
        portfolioPositionFeedStatus = "AVAILABLE";
      } else {
        portfolioPositionFeedStatus = "INVALID_RESPONSE";
      }
    } catch {
      portfolioPositionFeedStatus = "READ_FAILED";
    }
  }
  const portfolioExposureCandidates = approved.map(candidate => ({
    mint: candidate.address,
    symbol: candidate.symbol || "UNKNOWN",
    proposedExposureUsd: CONFIG.tradeSizeUSD
  }));

  // Optional external intelligence is read-only. Provider failures are recorded
  // as unavailable data and never change scanner eligibility or execution gates.
  let advancedFeeds = {
    walletNetwork: { wallets: [], edges: [] },
    onChainEvents: [],
    correlationPairs: [],
    providerHealth: { status: "UNAVAILABLE", reason: "PROVIDER_NOT_CONFIGURED", providers: {} }
  };
  if (advancedIntelligenceProvider && typeof advancedIntelligenceProvider.collect === "function") {
    try {
      const collected = await advancedIntelligenceProvider.collect({ candidates: approved });
      if (collected && typeof collected === "object") {
        advancedFeeds = {
          walletNetwork: isRecord(collected.walletNetwork) ? collected.walletNetwork : { wallets: [], edges: [] },
          onChainEvents: Array.isArray(collected.onChainEvents) ? collected.onChainEvents : [],
          correlationPairs: Array.isArray(collected.correlationPairs) ? collected.correlationPairs : [],
          providerHealth: isRecord(collected.providerHealth) ? collected.providerHealth :
            { status: "INVALID_PROVIDER_HEALTH", providers: {} }
        };
      }
    } catch (error) {
      advancedFeeds.providerHealth = {
        status: "FAILED",
        reason: safeErrorCode(error, "PROVIDER_FAILED", 180),
        providers: {}
      };
    }
  }

  // The six-engine threat guard now consumes verified, fresh on-chain events before preflight.
  const sixEngineThreatGuard = evaluateFreshEntryThreats(
    approved, advancedFeeds.onChainEvents, Date.now()
  );
  for (const threat of sixEngineThreatGuard.blocked) {
    rejected.push({
      mint: threat.mint, symbol: threat.symbol, stage: "ONCHAIN_THREAT_GUARD",
      reason: threat.reason, verifiedEvents: threat.events
    });
  }
  // Portfolio quality/correlation affects ordering only; eligibility and RiskManager gates remain unchanged.
  entryCandidates = rankPortfolioCandidates(
    sixEngineThreatGuard.allowed, portfolioPositions, advancedFeeds.correlationPairs
  );
  const sixEngineOperational = buildSixEngineOperationalReport({
    candidates: entryCandidates,
    positions: portfolioPositions,
    events: advancedFeeds.onChainEvents,
    closedTrades: learningTrades
  });

  const profitAttribution = attributeClosedTrades(learningTrades);
  const coordinatedWalletActivity = analyzeCoordinatedWalletActivity(
    advancedFeeds.walletNetwork?.events || []
  );
  const evidenceLab = {
    liveVsShadow: compareLiveAndShadow(learningTrades, shadowTrading.recentClosed || []),
    falsePositiveSignals: detectFalsePositiveSignals(learningTrades),
    marketRegimePerformance: analyzeRegimePerformance(learningTrades)
  };
  const nextLevelIntelligence = {
    strategySuccessFeedback: strategySuccessProfile,
    tradeQuality: {
      scoredCandidates: rankedTokens.filter(token => token.qualityScore?.status === "SCORED").length,
      insufficientEvidence: rankedTokens.filter(token => token.qualityScore?.status !== "SCORED").length,
      topScores: rankedTokens.filter(token => token.qualityScore?.status === "SCORED")
        .slice(0, 25).map(token => ({ mint: token.address, symbol: token.symbol || "UNKNOWN",
          score: token.qualityScore.score, coveragePercent: token.qualityScore.coveragePercent,
          components: token.qualityScore.components }))
    },
    profitAttribution,
    shadowTrading,
    coordinatedWalletActivity,
    evidenceLab,
    optimizationResearch: {
      entryTiming: optimizeEntryTiming(learningTrades),
      strategyTournament: runStrategyTournament(learningTrades)
    },
    performanceIntelligence: buildPerformanceIntelligence({
      scan: { nextLevelIntelligence: { optimizationResearch: {
        entryTiming: optimizeEntryTiming(learningTrades),
        strategyTournament: runStrategyTournament(learningTrades)
      } } },
      state: ledger,
      liveExecution: {}
    }),
    sixEngineOperational,
    sixEngineThreatGuard,
    monsterIntelligence: buildPredatorMonsterIntelligence({
      candidates: rankedTokens,
      positions: portfolioPositions,
      correlationPairs: advancedFeeds.correlationPairs,
      onChainEvents: advancedFeeds.onChainEvents,
      closedTrades: learningTrades
    }),
    policy: "MOMENTUM_AND_PORTFOLIO_RANKING_AFFECT_LIVE_CANDIDATE_ORDER; VERIFIED_FRESH_ONCHAIN_THREATS_BLOCK_MATCHING_ENTRIES; RISK_MANAGER_REMAINS_FINAL_AUTHORITY"
  };
  console.log("Tokens scanned:", tokens.length);
  console.log("Risk-approved candidates:", approved.length);
  console.log("Early-entry-qualified candidates:", earlyEntryQualifiedCandidates.length);
  console.log("Not early-entry-qualified (standard-tier candidates remain eligible):", earlyEntryNotQualified.length);
  console.log("Rejected:", rejected.length);
  if (state) {
    console.log("Persistent open positions:", state.openPositions);
    console.log("Persistent exposure USD:", state.exposureUsd);
    console.log("Daily loss USD:", state.dailyLossUsd);
    console.log("Trading halted:", state.tradingHalted);
  }
  console.log("Live execution occurs only after quote preflight and exact risk checks.");
  console.log("\nAPPROVED CANDIDATES:");
  console.log(JSON.stringify(approved, null, 2));
  console.log("\nREJECTIONS:");
  console.log(JSON.stringify(rejected, null, 2));

  const eligibleScores = rankedTokens
    .filter(token => token?.eligible === true)
    .map(token => Number(token.score))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const medianScore = eligibleScores.length
    ? eligibleScores[Math.floor(eligibleScores.length / 2)] : null;
  const selectionDiagnostics = {
    candidatesRanked: rankedTokens.length,
    eligibleBeforePortfolioRisk: eligibleScores.length,
    rejectedByScanner: rankedTokens.length - eligibleScores.length,
    invalidMarketMetricCandidates: rankedTokens.filter(token => token?.marketMetricsValid === false).length,
    scoreRange: eligibleScores.length ? {
      min: eligibleScores[0],
      median: medianScore,
      max: eligibleScores[eligibleScores.length - 1]
    } : null,
    earlyEntryCandidates: rankedTokens
      .filter(token => token && token.earlyEntry && typeof token.earlyEntry === "object")
      .map(token => ({
        symbol: token.symbol || "UNKNOWN",
        mint: token.address || null,
        pairAddress: token.pairAddress || null,
        pairAgeStatus: token.pairAgeStatus || "UNKNOWN",
        ageHours: Number.isFinite(token.earlyEntry.ageHours) ? token.earlyEntry.ageHours : null,
        liquidityUsd: Number.isFinite(token.liquidity) ? token.liquidity : null,
        volume24hUsd: Number.isFinite(token.volume24h) ? token.volume24h : null,
        evidence: token.earlyEntry.evidence || {},
        fiveMinuteChangePercent: Number.isFinite(token.priceChanges?.fiveMinutes) ? token.priceChanges.fiveMinutes : null,
        oneHourChangePercent: Number.isFinite(token.priceChanges?.oneHour) ? token.priceChanges.oneHour : null,
        sixHourChangePercent: Number.isFinite(token.priceChanges?.sixHours) ? token.priceChanges.sixHours : null,
        twelveHourChangePercent: Number.isFinite(token.priceChanges?.twelveHours) ? token.priceChanges.twelveHours : null,
        twentyFourHourChangePercent: Number.isFinite(token.priceChanges?.twentyFourHours) ? token.priceChanges.twentyFourHours : null,
        earlyEntryEligible: token.earlyEntry.eligible === true,
        earlyEntryScore: Number.isFinite(token.earlyEntry.score) ? token.earlyEntry.score : 0,
        scannerScore: Number.isFinite(token.score) ? token.score : 0,
        eligible: token.eligible === true,
        rejectionReasons: Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [],
        earlyEntryRejectionReasons: Array.isArray(token.earlyEntry.reasons) ? token.earlyEntry.reasons : []
      }))
      .sort((a, b) => Number(b.earlyEntryEligible) - Number(a.earlyEntryEligible) ||
        b.earlyEntryScore - a.earlyEntryScore || b.scannerScore - a.scannerScore)
      .slice(0, EARLY_ENTRY_DIAGNOSTICS_LIMIT),
    topCandidates: rankedTokens.slice(0, 10).map(token => ({
      mint: token.address || null,
      symbol: token.symbol || "UNKNOWN",
      eligible: token.eligible === true,
      volumeTier: token.volumeTier || "UNKNOWN",
      score: Number.isFinite(token.score) ? token.score : null,
      brainScore: Number.isFinite(token.brainScore) ? token.brainScore : null,
      brainBonus: Number.isFinite(token.brainBonus) ? token.brainBonus : 0,
      jupiterOrganicScore: Number.isFinite(token.jupiterOrganicScore) ? token.jupiterOrganicScore : null,
      jupiterVerified: typeof token.jupiterVerified === "boolean" ? token.jupiterVerified : null,
      jupiterHolderCount: Number.isFinite(token.jupiterHolderCount) ? token.jupiterHolderCount : null,
      liquidityUsd: Number.isFinite(token.liquidity) ? token.liquidity : null,
      volume24hUsd: Number.isFinite(token.volume24h) ? token.volume24h : null,
      transactions24h: Number.isFinite(token.transactions24h) ? token.transactions24h : null,
      priceChanges: {
        fiveMinutes: Number.isFinite(token.priceChanges?.fiveMinutes) ? token.priceChanges.fiveMinutes : null,
        oneHour: Number.isFinite(token.priceChanges?.oneHour) ? token.priceChanges.oneHour : null,
        sixHours: Number.isFinite(token.priceChanges?.sixHours) ? token.priceChanges.sixHours : null,
        twelveHours: Number.isFinite(token.priceChanges?.twelveHours) ? token.priceChanges.twelveHours : null,
        twentyFourHours: Number.isFinite(token.priceChanges?.twentyFourHours) ? token.priceChanges.twentyFourHours : null
      },
      selectionBreakdown: token.selectionBreakdown || null,
      learningPrediction: Number.isFinite(token.learningPrediction) ? token.learningPrediction : null,
      learningConfidence: Number.isFinite(token.learningConfidence) ? token.learningConfidence : null,
      rejectionReasons: Array.isArray(token.rejectionReasons) ? token.rejectionReasons : []
    }))
  };

  const rankedTokenAudit = rankedTokens.map(token => ({
    mint: typeof token?.address === "string" ? token.address.trim() : null,
    symbol: reportText(token?.symbol, "UNKNOWN", 48),
    name: reportText(token?.name, null, 100),
    pairAddress: reportText(token?.pairAddress, null, 80),
    eligible: token?.eligible === true,
    volumeTier: reportText(token?.volumeTier, "UNKNOWN", 32),
    score: Number.isFinite(token?.score) ? token.score : null,
    brainScore: Number.isFinite(token?.brainScore) ? token.brainScore : null,
    qualityScore: Number.isFinite(token?.qualityScore?.score) ? token.qualityScore.score : null,
    liquidityUsd: Number.isFinite(token?.liquidity) ? token.liquidity : null,
    volume24hUsd: Number.isFinite(token?.volume24h) ? token.volume24h : null,
    transactions24h: Number.isFinite(token?.transactions24h) ? token.transactions24h : null,
    buyRatio24h: Number.isFinite(token?.buyRatio24h) ? token.buyRatio24h : null,
    marketCapUsd: Number.isFinite(token?.marketCap) ? token.marketCap : null,
    priceUsd: Number.isFinite(token?.priceUsd) ? token.priceUsd : null,
    priceChanges: {
      fiveMinutes: Number.isFinite(token?.priceChanges?.fiveMinutes) ? token.priceChanges.fiveMinutes : null,
      oneHour: Number.isFinite(token?.priceChanges?.oneHour) ? token.priceChanges.oneHour : null,
      sixHours: Number.isFinite(token?.priceChanges?.sixHours) ? token.priceChanges.sixHours : null,
      twelveHours: Number.isFinite(token?.priceChanges?.twelveHours) ? token.priceChanges.twelveHours : null,
      twentyFourHours: Number.isFinite(token?.priceChanges?.twentyFourHours) ? token.priceChanges.twentyFourHours : null
    },
    earlyEntry: isRecord(token?.earlyEntry) ? token.earlyEntry : null,
    marketAcceleration: isRecord(token?.marketAcceleration) ? token.marketAcceleration : null,
    predatorDecision: isRecord(token?.predatorDecision) ? token.predatorDecision : null,
    portfolioDecision: isRecord(token?.portfolioDecision) ? token.portfolioDecision : null,
    rejectionReasons: Array.isArray(token?.rejectionReasons) ? token.rejectionReasons : []
  }));
  return {
    approved,
    rejected,
    rankedTokenAudit,
    entryCandidates,
    earlyEntryQualifiedCandidates,
    earlyEntryNotQualified,
    entryGateRejected,
    tierCounts: {
      premium: approved.filter(token => token.volumeTier === "PREMIUM").length,
      qualified: approved.filter(token => token.volumeTier === "QUALIFIED").length,
      exploratory: approved.filter(token => token.volumeTier === "EXPLORATORY").length
    },
    selectionDiagnostics,
    state,
    portfolioPositions,
    portfolioExposureCandidates,
    portfolioPositionFeedStatus,
    signalOutcomes,
    walletNetwork: advancedFeeds.walletNetwork,
    onChainEvents: advancedFeeds.onChainEvents,
    correlationPairs: advancedFeeds.correlationPairs,
    advancedProviderHealth: advancedFeeds.providerHealth,
    intelligence: brain.snapshot(),
    nextLevelIntelligence,
    marketRegime,
    discoveryCoverage: tokens?.discoveryCoverage || null,
    discoveryDiagnostics: tokens?.discoveryDiagnostics || [],
    memoryDiagnostics: tokens?.memoryDiagnostics || null,
    scannerHealth: tokens?.scannerHealth || null,
    marketDataCoverage: tokens?.marketDataCoverage || null,
    nearMisses: tokens?.nearMisses || [],
    earlyEntryDiagnostics: tokens?.earlyEntryDiagnostics || []
  };
}

function applyPositionMonitorGate(emergencyShield, positionMonitoring, pendingReconciliation = null) {
  const results = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
  const executionHealth = assessExecutionHealth({ pendingReconciliation, positionMonitoring });
  const unhealthy = !executionHealth.allowNewEntries || results.some(result =>
    result?.signal === "MARK_UNAVAILABLE" ||
    result?.execution === "SELL_OUTCOME_UNKNOWN_HOLD" ||
    result?.execution === "HELD_NO_RETRY" ||
    result?.execution === "SELL_CONFIRMED_FAILED"
  ) || positionMonitoring?.sellOperations?.status === "ATTENTION_REQUIRED";
  if (!unhealthy) return emergencyShield;
  return {
    ...emergencyShield,
    allowNewEntries: false,
    blockers: [...new Set([
      ...(Array.isArray(emergencyShield?.blockers) ? emergencyShield.blockers : []),
      "POSITION_MONITOR_UNHEALTHY"
    ])]
  };
}

function validateScanResult(scan) {
  if (!isRecord(scan) || !Array.isArray(scan.approved) || !Array.isArray(scan.rejected)) {
    throw new Error("BOT_SCAN_RESULT_INVALID");
  }
  return scan;
}

function hasVerifiedCandidateMarketData(candidate) {
  if (!isRecord(candidate) || typeof candidate.address !== "string" ||
      !candidate.address.trim() || typeof candidate.pairAddress !== "string" ||
      !candidate.pairAddress.trim() || !Number.isFinite(candidate.price) ||
      candidate.price <= 0 || candidate.liquidityMetricsValid !== true) {
    return false;
  }
  const fiveMinutes = candidate.activity?.fiveMinutes;
  const oneHour = candidate.activity?.oneHour;
  if (!isRecord(fiveMinutes) || fiveMinutes.valid !== true ||
      !isRecord(oneHour) || oneHour.valid !== true) {
    return false;
  }
  return candidate.marketMetricsValid === true ||
    candidate.earlyEntry?.eligible === true ||
    candidate.dipRunnerIntelligence?.buyPermission === true;
}

function assessCandidateMarketData(candidates, coverage) {
  if (!Array.isArray(candidates)) throw new Error("CANDIDATE_MARKET_DATA_INPUT_INVALID");
  if (coverage?.complete === true) {
    return {
      status: "COMPLETE",
      allowNewEntries: true,
      checked: candidates.length,
      accepted: candidates.length,
      rejected: [],
      candidates
    };
  }
  const accepted = [];
  const rejected = [];
  for (const candidate of candidates) {
    if (hasVerifiedCandidateMarketData(candidate)) accepted.push(candidate);
    else rejected.push({
      mint: typeof candidate?.address === "string" ? candidate.address : null,
      symbol: typeof candidate?.symbol === "string" ? candidate.symbol : "UNKNOWN",
      reason: "CANDIDATE_MARKET_DATA_UNVERIFIED"
    });
  }
  return {
    status: candidates.length === 0 ? "NO_CANDIDATES" :
      accepted.length ? "CANDIDATE_SCOPED_PARTIAL" : "NO_VERIFIED_CANDIDATES",
    allowNewEntries: candidates.length === 0 || accepted.length > 0,
    checked: candidates.length,
    accepted: accepted.length,
    rejected,
    candidates: accepted,
    policy: "PARTIAL_GLOBAL_COVERAGE_IS_ALLOWED_ONLY_FOR_CANDIDATES_WITH_VERIFIED_PAIR_IDENTITY_LIQUIDITY_AND_SHORT_WINDOW_METRICS"
  };
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reportText(value, fallback = null, maxLength = 180) {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : fallback;
}

function reportScalar(value, maxLength = 180) {
  if (typeof value === "string") return reportText(value, null, maxLength);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function buildFullTokenAudit({ scan = {}, preflight = {}, liveExecution = {}, tradeSizeUsd = CONFIG.tradeSizeUSD } = {}) {
  const tokens = Array.isArray(scan.rankedTokenAudit) ? scan.rankedTokenAudit : [];
  const rejected = Array.isArray(scan.rejected) ? scan.rejected : [];
  const preflightResults = Array.isArray(preflight.results) ? preflight.results : [];
  const liveResults = Array.isArray(liveExecution.results) ? liveExecution.results : [];
  const rejectedByMint = new Map();
  for (const item of rejected) {
    if (typeof item?.mint === "string") {
      const rows = rejectedByMint.get(item.mint) || [];
      rows.push(item);
      rejectedByMint.set(item.mint, rows);
    }
  }
  const preflightByMint = new Map(preflightResults.filter(item => typeof item?.mint === "string")
    .map(item => [item.mint, item]));
  const liveByMint = new Map(liveResults.filter(item => typeof (item?.mint || item?.inputMint) === "string")
    .map(item => [item.mint || item.inputMint, item]));
  const rows = tokens.map(token => {
    const mint = token.mint;
    const rejectionRows = rejectedByMint.get(mint) || [];
    const preflightResult = preflightByMint.get(mint) || null;
    const liveResult = liveByMint.get(mint) || null;
    const rejection = rejectionRows[rejectionRows.length - 1] || null;
    const priceChanges = token.priceChanges || {};
    const observedMove = value => Number.isFinite(value) ? {
      marketMovePercent: value,
      hypotheticalPnlUsdOnConfiguredSize: Number((tradeSizeUsd * value / 100).toFixed(4)),
      basis: "OBSERVED_MARKET_PRICE_CHANGE_BEFORE_FEES_SLIPPAGE_AND_EXECUTION"
    } : null;
    const stage = liveResult ? "LIVE_EXECUTION_ATTEMPTED" :
      preflightResult?.mode === "QUOTE_ONLY" ? "QUOTE_PREFLIGHT_PASSED" :
      preflightResult?.mode === "REJECTED" ? "QUOTE_PREFLIGHT_REJECTED" :
      rejection ? rejection.stage || "REJECTED" :
      token.eligible ? "APPROVED_NOT_PREFLIGHTED" : "SCANNER_REJECTED";
    return {
      mint,
      symbol: token.symbol,
      name: token.name,
      pairAddress: token.pairAddress,
      stage,
      eligible: token.eligible,
      volumeTier: token.volumeTier,
      scores: { scanner: token.score, brain: token.brainScore, quality: token.qualityScore },
      market: {
        priceUsd: token.priceUsd,
        marketCapUsd: token.marketCapUsd,
        liquidityUsd: token.liquidityUsd,
        volume24hUsd: token.volume24hUsd,
        transactions24h: token.transactions24h,
        buyRatio24h: token.buyRatio24h,
        priceChangesPercent: priceChanges
      },
      hypotheticalMarketPnlOnTradeSizeUsd: {
        tradeSizeUsd,
        fiveMinutes: observedMove(priceChanges.fiveMinutes),
        oneHour: observedMove(priceChanges.oneHour),
        sixHours: observedMove(priceChanges.sixHours),
        twelveHours: observedMove(priceChanges.twelveHours),
        twentyFourHours: observedMove(priceChanges.twentyFourHours),
        warning: "Historical/current market movement is not an executable trade return or prediction."
      },
      quoteEconomics: preflightResult?.tradeEconomics || null,
      estimatedRoundTripLossPercent: Number.isFinite(preflightResult?.roundTripLossPercent)
        ? preflightResult.roundTripLossPercent : null,
      estimatedExitValueUsd: Number.isFinite(preflightResult?.estimatedUsdcBack)
        ? preflightResult.estimatedUsdcBack : null,
      quoteStatus: preflightResult?.mode || (token.eligible ? "NOT_CHECKED" : "NOT_RUN_REJECTED_BEFORE_PREFLIGHT"),
      quoteRejectionReason: preflightResult?.reason || null,
      rejection: rejection ? {
        stage: rejection.stage || null,
        reason: rejection.reason || "UNKNOWN_REJECTION",
        verifiedEvents: Array.isArray(rejection.verifiedEvents) ? rejection.verifiedEvents : []
      } : null,
      entryTiming: preflightResult?.entryTiming || token.earlyEntry || null,
      predatorDecision: token.predatorDecision || null,
      portfolioDecision: token.portfolioDecision || null,
      execution: liveResult ? {
        status: liveResult.status || liveResult.execution || "UNKNOWN",
        signature: liveResult.signature || liveResult.txid || null,
        reason: liveResult.reason || null
      } : { status: "NOT_EXECUTED" }
    };
  });
  return {
    totalTokens: rows.length,
    reportedTokens: rows.length,
    complete: rows.length === tokens.length,
    countsByStage: rows.reduce((counts, row) => {
      counts[row.stage] = (counts[row.stage] || 0) + 1;
      return counts;
    }, {}),
    rows,
    economicsPolicy: "QUOTE_BASED_NET_SCENARIOS_ONLY_WHEN_PREFLIGHT_SUCCEEDED; REJECTED_TOKENS_SHOW_OBSERVED_MARKET_MOVES_AND HYPOTHETICAL_SIZE-BASED PNL, NOT EXECUTABLE PROFIT MARGINS"
  };
}

function buildRunReport({ scan, preflight, positionMonitoring, liveExecution, state, pendingReconciliation, runDurationMs = null, timestamp = new Date().toISOString() }) {
  scan = isRecord(scan) ? scan : {};
  preflight = isRecord(preflight) ? preflight : {};
  positionMonitoring = isRecord(positionMonitoring) ? positionMonitoring : null;
  liveExecution = isRecord(liveExecution) ? liveExecution : null;
  state = isRecord(state) ? state : null;
  pendingReconciliation = isRecord(pendingReconciliation) ? pendingReconciliation : null;
  timestamp = reportText(timestamp, new Date().toISOString(), 80);
  const approvedCandidates = Array.isArray(scan.approved) ? scan.approved : [];
  const rejectedCandidates = Array.isArray(scan.rejected) ? scan.rejected : [];
  const results = Array.isArray(preflight?.results) ? preflight.results : [];
  const selection = isRecord(scan.selectionDiagnostics) ? scan.selectionDiagnostics : {};
  const liveResults = Array.isArray(liveExecution?.results) ? liveExecution.results : [];
  const liveStatuses = liveResults
    .map(item => reportText(item?.status, null, 80))
    .filter(Boolean);
  const reportedTierCounts = isRecord(scan.tierCounts) ? scan.tierCounts : {};
  const tierCount = (key, tier) => nonNegativeInteger(reportedTierCounts[key]) ??
    approvedCandidates.filter(token => token?.volumeTier === tier).length;
  const marketDataComplete = scan.marketDataCoverage?.complete === true;
  const candidateMarketDataGate = isRecord(scan.marketDataCandidateGate)
    ? scan.marketDataCandidateGate : null;
  const blockers = [];
  if (!marketDataComplete && candidateMarketDataGate?.allowNewEntries !== true) {
    blockers.push("MARKET_DATA_INCOMPLETE");
  }
  if (scan.marketRegime?.entryAllowed === false) blockers.push("MARKET_REGIME_RISK_OFF");
  if (state?.tradingHalted === true) blockers.push("RISK_MANAGER_HALTED");
  if ((nonNegativeInteger(state?.staleMarkCount) ?? 0) > 0) {
    blockers.push("STALE_POSITION_MARKS");
  }
  if (Array.isArray(scan.emergencyShield?.blockers)) blockers.push(...scan.emergencyShield.blockers);
  if (pendingReconciliation?.entryGateBlocked === true ||
      (nonNegativeInteger(state?.pendingEntriesRequiringReconciliation) ?? 0) > 0 ||
      (nonNegativeInteger(pendingReconciliation?.unresolved) ?? 0) > 0) {
    blockers.push("PENDING_ORDER_RECONCILIATION");
  }
  if ((nonNegativeInteger(state?.stalePendingEntryCount) ?? 0) > 0) {
    blockers.push("STALE_PENDING_ENTRY");
  }
  const rankedCandidates = nonNegativeInteger(selection.candidatesRanked);
  const scannerEligible = nonNegativeInteger(selection.eligibleBeforePortfolioRisk);
  const scannerRejected = nonNegativeInteger(selection.rejectedByScanner);
  const riskApproved = approvedCandidates.length;
  const marketRegimeBlocked = rejectedCandidates.filter(item => item?.reason === "MARKET_REGIME_RISK_OFF").length;
  const riskRejected = scannerEligible === null
    ? null : Math.max(0, scannerEligible - riskApproved - marketRegimeBlocked);
  const preflightChecked = nonNegativeInteger(preflight?.checked) ?? results.length;
  const preflightSkipped = nonNegativeInteger(preflight?.skipped) ?? 0;
  const preflightPassed = results.filter(result => result?.mode === "QUOTE_ONLY").length;
  const preflightRejected = results.filter(result => result?.mode === "REJECTED").length;
  const liveConfirmed = liveStatuses.filter(value => value === "SWAP_V2_BUY_CONFIRMED").length;
  const measuredDurationMs = Number.isFinite(runDurationMs) && runDurationMs > 0 ? runDurationMs : null;
  const measuredDurationHours = measuredDurationMs === null ? null : measuredDurationMs / 3_600_000;
  const perHour = count => measuredDurationHours === null ? null : Number((count / measuredDurationHours).toFixed(3));
  const liveFailed = liveStatuses.filter(value =>
    ["BUY_CONFIRMED_FAILED", "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED"].includes(value)
  ).length;
  const liveAmbiguous = liveStatuses.filter(value => value === "BUY_SUBMISSION_UNKNOWN_HOLD").length;
  return {
    version: 1,
    timestamp,
    mode: CONFIG.liveTradingEnabled ? "JUPITER_SWAP_V2_AUTOMATION" : "SWAP_V2_QUOTE_PREFLIGHT",
    liveExecution: CONFIG.liveTradingEnabled,
    riskLimits: {
      tradeSizeUsd: CONFIG.tradeSizeUSD,
      maxOpenPositions: CONFIG.maxOpenPositions,
      maxDailyLossUsd: CONFIG.maxDailyLossUSD,
      stopLossPercent: CONFIG.stopLossPercent,
      takeProfitPercent: CONFIG.takeProfitPercent
    },
    scan: {
      approved: approvedCandidates.length,
      rejected: rejectedCandidates.length,
      scanned: approvedCandidates.length + rejectedCandidates.length,
      approvedByTier: {
        premium: tierCount("premium", "PREMIUM"),
        qualified: tierCount("qualified", "QUALIFIED"),
        exploratory: tierCount("exploratory", "EXPLORATORY")
      },
      selectionDiagnostics: isRecord(scan.selectionDiagnostics) ? scan.selectionDiagnostics : null,
      qualifiedTierRules: {
        minVolume24h: SCANNER_SETTINGS.minQualifiedVolume24h,
        maxVolume24hExclusive: SCANNER_SETTINGS.minVolume24h,
        minLiquidity: SCANNER_SETTINGS.minQualifiedLiquidity,
        minTransactions24h: SCANNER_SETTINGS.minQualifiedTransactions24h,
        minBuyRatio24h: SCANNER_SETTINGS.minQualifiedBuyRatio24h,
        minOneHourTransactions: SCANNER_SETTINGS.minQualifiedOneHourTransactions,
        minOneHourBuyRatio: SCANNER_SETTINGS.minQualifiedOneHourBuyRatio,
        minSixHourTransactions: SCANNER_SETTINGS.minQualifiedSixHourTransactions,
        minSixHourBuyRatio: SCANNER_SETTINGS.minQualifiedSixHourBuyRatio
      },
      exploratoryTierRules: {
        minVolume24h: SCANNER_SETTINGS.minExploratoryVolume24h,
        maxVolume24hExclusive: SCANNER_SETTINGS.minQualifiedVolume24h,
        minLiquidity: SCANNER_SETTINGS.minExploratoryLiquidity,
        minTransactions24h: SCANNER_SETTINGS.minExploratoryTransactions24h,
        minBuyRatio24h: SCANNER_SETTINGS.minExploratoryBuyRatio24h,
        minOneHourTransactions: SCANNER_SETTINGS.minExploratoryOneHourTransactions,
        minOneHourBuyRatio: SCANNER_SETTINGS.minExploratoryOneHourBuyRatio,
        minSixHourTransactions: SCANNER_SETTINGS.minQualifiedSixHourTransactions,
        minSixHourBuyRatio: SCANNER_SETTINGS.minQualifiedSixHourBuyRatio
      },
      intelligence: scan.intelligence || null,
      marketRegime: scan.marketRegime || null,
      discoveryCoverage: scan.discoveryCoverage || null,
      discoveryDiagnostics: Array.isArray(scan.discoveryDiagnostics) ? scan.discoveryDiagnostics : [],
      scannerHealth: isRecord(scan.scannerHealth) ? scan.scannerHealth : null,
      emergencyShield: isRecord(scan.emergencyShield) ? scan.emergencyShield : null,
      candidateMemory: isRecord(scan.memoryDiagnostics) ? scan.memoryDiagnostics : null,
      marketAcceleration: (() => {
        const values = approvedCandidates.map(token => token?.marketAcceleration).filter(isRecord);
        const measurable = key => values.map(item => item[key]).filter(value => Number.isFinite(value));
        const average = key => {
          const samples = measurable(key);
          return samples.length ? Number((samples.reduce((sum, value) => sum + value, 0) / samples.length).toFixed(3)) : null;
        };
        return {
          candidatesWithHistory: values.filter(item => Number.isFinite(item.sampleAgeSeconds)).length,
          averageVolumeGrowthPercent: average("volumeGrowthPercent"),
          averageTransactionGrowthPercent: average("transactionGrowthPercent"),
          averageLiquidityGrowthPercent: average("liquidityGrowthPercent")
        };
      })(),
      marketDataCoverage: scan.marketDataCoverage || null,
      marketDataCandidateGate: candidateMarketDataGate,
      nearMisses: Array.isArray(scan.nearMisses) ? scan.nearMisses.slice(0, 20) : [],
      earlyEntryDiagnostics: Array.isArray(scan.earlyEntryDiagnostics)
        ? scan.earlyEntryDiagnostics.slice(0, EARLY_ENTRY_DIAGNOSTICS_LIMIT) : [],
      rejectionReasonCounts: Object.entries(
        rejectedCandidates.reduce((counts, item) => {
          const reasons = String(item?.reason || "UNKNOWN_REJECTION")
            .split(",").map(reason => reason.trim()).filter(Boolean);
          for (const reason of reasons) counts[reason] = (counts[reason] || 0) + 1;
          return counts;
        }, {})
      ).sort((a, b) => b[1] - a[1]).slice(0, 20)
    },
    opportunityMetrics: {
      measurement: "CURRENT_RUN_NORMALIZED_TO_ONE_HOUR",
      durationSeconds: measuredDurationMs === null ? null : Number((measuredDurationMs / 1000).toFixed(1)),
      scannerEligibleCount: scannerEligible,
      portfolioApprovedCount: riskApproved,
      quotePreflightPassedCount: preflightPassed,
      confirmedBuyCount: liveConfirmed,
      scannerEligiblePerHour: scannerEligible === null ? null : perHour(scannerEligible),
      portfolioApprovedPerHour: perHour(riskApproved),
      quotePreflightPassedPerHour: perHour(preflightPassed),
      confirmedBuysPerHour: perHour(liveConfirmed),
      note: "Raw discoveries are not counted as opportunities. Rates use only scanner-eligible, portfolio-approved, quote-passed, and confirmed-buy stages; short workflow runs are normalized to one hour."
    },
    rejectionStageCounts: Object.entries(rejectedCandidates.reduce((counts, item) => {
      const stage = typeof item?.stage === "string" ? item.stage : "UNSPECIFIED";
      counts[stage] = (counts[stage] || 0) + 1;
      return counts;
    }, {})).sort((a, b) => b[1] - a[1]),
    fullTokenAudit: buildFullTokenAudit({ scan, preflight, liveExecution: liveExecution || {}, tradeSizeUsd: CONFIG.tradeSizeUSD }),
    conversionFunnel: buildConversionFunnel({ scan, preflight, liveExecution: liveExecution || {} }),
    candidateDecisionTrace: buildCandidateDecisionTrace({ scan, preflight, liveExecution: liveExecution || {} }),
    executionQuality: analyzeExecutionQuality(liveExecution || {}),
    providerHealth: analyzeProviderHealth({
      scannerHealth: scan.scannerHealth,
      discoveryDiagnostics: scan.discoveryDiagnostics,
      marketDataCoverage: scan.marketDataCoverage
    }),
    walletReconciliation: (() => {
      const rows = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
      const diagnostics = rows.filter(item => isRecord(item?.walletBalanceDiagnostics) ||
        isRecord(item?.balanceDiagnostics)).map(item => ({
          mint: reportText(item?.mint, null, 64),
          symbol: reportText(item?.symbol, "UNKNOWN", 48),
          ...(isRecord(item?.walletBalanceDiagnostics) ? item.walletBalanceDiagnostics : item.balanceDiagnostics)
        }));
      const statuses = diagnostics.map(item => item.status);
      return {
        checked: diagnostics.length,
        exactMatches: statuses.filter(value => value === "EXACT_MATCH").length,
        walletSurplus: statuses.filter(value => value === "WALLET_SURPLUS").length,
        ledgerShortfalls: statuses.filter(value => value === "LEDGER_SHORTFALL").length,
        unavailable: rows.filter(item => item?.signal === "MARK_UNAVAILABLE" &&
          !isRecord(item?.balanceDiagnostics) && !isRecord(item?.walletBalanceDiagnostics)).length,
        results: diagnostics.slice(0, 100),
        truncated: diagnostics.length > 100,
        policy: "READ_ONLY_BALANCE_CHECKS_ONLY; MISMATCHES_BLOCK_POSITION_MARKS_AND_SELLS"
      };
    })(),
    liveExecutionHealth: analyzeLiveExecutionHealth(liveExecution || {}),
    learningReadiness: (() => {
      const intelligence = isRecord(scan.intelligence) ? scan.intelligence : {};
      const closed = Array.isArray(state?.recentClosedTrades) ? state.recentClosedTrades :
        Array.isArray(state?.closedTrades) ? state.closedTrades : [];
      const usable = closed.filter(trade => typeof trade?.orderId === "string" &&
        trade.orderId && Number.isFinite(trade.costUsd) && trade.costUsd > 0 &&
        Number.isFinite(trade.realizedPnlUsd) && isRecord(trade.learningFeatures));
      const trained = intelligence.trained === true;
      return {
        status: trained ? "TRAINED" : usable.length ? "COLLECTING_CONFIRMED_CLOSED_TRADES" :
          "WAITING_FOR_CONFIRMED_CLOSED_TRADES",
        examples: nonNegativeInteger(intelligence.examples) ?? 0,
        minTrainingExamples: nonNegativeInteger(intelligence.minTrainingExamples) ?? null,
        outcomeSamples: nonNegativeInteger(intelligence.outcomeSamples) ?? 0,
        closedTradesWithLearningFeatures: usable.length,
        trainingExamplesRemaining: Math.max(0, (nonNegativeInteger(intelligence.minTrainingExamples) ?? 0) -
          (nonNegativeInteger(intelligence.examples) ?? 0)),
        modelConfidence: Number.isFinite(intelligence.confidence) ? intelligence.confidence : null,
        learningRateQualityFactor: Number.isFinite(intelligence.learningRateQualityFactor)
          ? intelligence.learningRateQualityFactor : null,
        validation: (() => {
          const validation = isRecord(intelligence.validation) ? intelligence.validation : {};
          return {
            evaluatedPredictions: nonNegativeInteger(validation.evaluatedPredictions) ?? 0,
            directionalAccuracy: Number.isFinite(validation.directionalAccuracy) ? validation.directionalAccuracy : null,
            balancedDirectionalAccuracy: Number.isFinite(validation.balancedDirectionalAccuracy)
              ? validation.balancedDirectionalAccuracy : null,
            validationFactor: Number.isFinite(validation.validationFactor) ? validation.validationFactor : null
          };
        })(),
        openPositions: nonNegativeInteger(state?.openPositions) ?? null,
        policy: "ONLY_CONFIRMED_CLOSED_TRADES_TRAIN_THE_MODEL; RANKING_ONLY_AFTER_MINIMUM_SAMPLE"
      };
    })(),
    nextLevelIntelligence: isRecord(scan.nextLevelIntelligence) ? scan.nextLevelIntelligence : {
      status: "NOT_REPORTED", policy: "NO_LIVE_TRADING_EFFECT"
    },
    advancedIntelligence: (() => {
      const routeOptions = results.flatMap(result =>
        Array.isArray(result?.routeOptions) ? result.routeOptions : []);
      const autopsies = liveResults.filter(execution => execution && typeof execution === "object")
        .map(execution => {
        const mint = execution.mint || execution.inputMint || null;
        const preflightResult = results.find(result =>
          mint && (result?.mint === mint || result?.inputMint === mint)) || {};
        const candidate = approvedCandidates.find(item => item?.address === mint) || {};
        return buildTradeAutopsy({ candidate: { ...candidate, mint },
          preflight: preflightResult, execution,
          marketAfter: execution?.marketAfter || null });
      });
      const walletNetworkInput = isRecord(scan.walletNetwork) ? scan.walletNetwork : {};
      const portfolioPositions = Array.isArray(scan.portfolioPositions) ? scan.portfolioPositions : [];
      const portfolioExposureCandidates = Array.isArray(scan.portfolioExposureCandidates)
        ? scan.portfolioExposureCandidates : [];
      const correlationPairs = Array.isArray(scan.correlationPairs) ? scan.correlationPairs : [];
      const onChainEvents = Array.isArray(scan.onChainEvents) ? scan.onChainEvents : [];
      const signalOutcomes = Array.isArray(scan.signalOutcomes) ? scan.signalOutcomes : [];
      const executionRoutes = rankExecutionRoutes(routeOptions);
      return {
        integrationStatus: auditAdvancedIntelligenceInputs({
          walletNetwork: walletNetworkInput, portfolioPositions, portfolioExposureCandidates,
          correlationPairs, onChainEvents, signalOutcomes, routeOptions
        }),
        providerHealth: isRecord(scan.advancedProviderHealth) ? scan.advancedProviderHealth :
          { status: "NOT_REPORTED", providers: {} },
        walletNetwork: analyzeWalletNetwork(walletNetworkInput),
        portfolioExposure: assessPortfolioExposure({
          positions: portfolioPositions,
          candidates: portfolioExposureCandidates,
          correlationPairs
        }),
        onChainEvents: analyzeOnChainEvents(onChainEvents),
        signalCalibration: calibrateSignals(signalOutcomes),
        executionRoutes,
        tradeAutopsies: autopsies
      };
    })(),
    preflight: {
      mode: preflight?.mode || "NOT_RUN",
      checked: nonNegativeInteger(preflight?.checked) ?? results.length,
      skipped: nonNegativeInteger(preflight?.skipped) ?? 0,
      quoteQuality: (() => {
        const losses = results.map(result => result?.roundTripLossPercent)
          .filter(value => Number.isFinite(value) && value >= 0);
        const average = values => values.length
          ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4))
          : null;
        return {
          resultCount: results.length,
          roundTripLossSamples: losses.length,
          averageRoundTripLossPercent: average(losses),
          worstRoundTripLossPercent: losses.length ? Number(Math.max(...losses).toFixed(4)) : null,
          quoteRejections: results.filter(result => result?.mode === "REJECTED").length,
          roundTripRejected: results.filter(result =>
            /ROUND_TRIP_QUOTE_COST|QUOTE/i.test(String(result?.reason || ""))).length
        };
      })(),
      results: results.map(result => ({
        mint: reportText(result?.mint, null, 64),
        symbol: reportText(result?.symbol, "UNKNOWN", 48),
        mode: reportText(result?.mode, "UNKNOWN", 80),
        reason: reportText(result?.reason, null, 180),
        estimatedTokenOut: reportScalar(result?.estimatedTokenOut, 120),
        estimatedUsdcBack: Number.isFinite(result?.estimatedUsdcBack) ? result.estimatedUsdcBack : null,
        roundTripLossPercent: Number.isFinite(result?.roundTripLossPercent) ? result.roundTripLossPercent : null,
        tradeEconomics: isRecord(result?.tradeEconomics) ? result.tradeEconomics : null,
        entryTiming: isRecord(result?.entryTiming) ? result.entryTiming : null,
        rugRisk: isRecord(result?.rugRisk) ? result.rugRisk : null,
        execution: reportText(result?.execution, "NOT_EXECUTED", 80)
      }))
    },
    positions: positionMonitoring || { checked: 0, results: [], warning: "POSITION_MONITOR_NOT_RUN" },
    sellOperations: positionMonitoring?.sellOperations || buildSellOperationsReport({
      results: Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : []
    }),
    performanceIntelligence: buildPerformanceIntelligence({
      scan, preflight, positionMonitoring, liveExecution: liveExecution || {}, state, pendingReconciliation
    }),
    executionQuality: (() => {
      const confirmed = liveResults.filter(item => item?.status === "SWAP_V2_BUY_CONFIRMED");
      const slippage = confirmed.map(item => item?.executionSlippagePercent)
        .filter(value => Number.isFinite(value));
      const quoteMetrics = liveResults.map(item => item?.executionQuote).filter(isRecord);
      const average = values => values.length
        ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
      const deterioration = quoteMetrics.map(item => item.deteriorationPercent)
        .filter(value => Number.isFinite(value));
      const impact = quoteMetrics.map(item => item.priceImpactPercent)
        .filter(value => Number.isFinite(value));
      return {
        confirmedFills: confirmed.length,
        measuredFillSlippageSamples: slippage.length,
        averageFillSlippagePercent: average(slippage),
        worstFillSlippagePercent: slippage.length ? Number(Math.max(...slippage).toFixed(4)) : null,
        executionQuoteSamples: quoteMetrics.length,
        averageQuoteDeteriorationPercent: average(deterioration),
        averagePriceImpactPercent: average(impact)
      };
    })(),
    liveOrders: liveExecution || { mode: "LIVE_EXECUTION_DISABLED", submitted: 0, results: [] },
    pendingOrderReconciliation: pendingReconciliation || { checked: 0, resolved: 0, unresolved: 0, entryGateBlocked: false, results: [] },
    dataQuality: (() => {
      const discovery = Array.isArray(scan.discoveryDiagnostics) ? scan.discoveryDiagnostics : [];
      const market = scan.marketDataCoverage || null;
      return {
        discoverySourcesReported: discovery.length,
        failedDiscoverySources: discovery.filter(item => item?.status === "FAILED").length,
        invalidDiscoverySources: discovery.filter(item => item?.status === "INVALID_RESPONSE").length,
        partialDiscoverySources: discovery.filter(item => item?.status === "PARTIAL").length,
        skippedDiscoverySources: discovery.filter(item =>
          String(item?.status || "").startsWith("SKIPPED") ||
          item?.status === "DISABLED"
        ).length,
        marketDataComplete: market ? market.complete === true : null,
        marketCoverageIntelligence: analyzeMarketDataCoverage(market),
        marketDataFailedBatches: nonNegativeInteger(market?.failedBatchCount),
        candidateUniverseRegime: scan.marketRegime?.status || "UNKNOWN",
        regimeEntryGateApplied: scan.marketRegime?.gateApplied === true,
        invalidMarketMetricCandidates: nonNegativeInteger(scan.selectionDiagnostics?.invalidMarketMetricCandidates),
        pendingEntriesByStatus: isRecord(state?.pendingEntriesByStatus) ? state.pendingEntriesByStatus : null,
        pendingEntriesRequiringReconciliation: nonNegativeInteger(state?.pendingEntriesRequiringReconciliation),
        stalePendingEntryCount: nonNegativeInteger(state?.stalePendingEntryCount),
        oldestPendingEntryAgeSeconds: Number.isFinite(state?.oldestPendingEntryAgeSeconds) && state.oldestPendingEntryAgeSeconds >= 0
          ? state.oldestPendingEntryAgeSeconds : null
      };
    })(),
    performance: (() => {
      const closed = Array.isArray(state?.recentClosedTrades) ? state.recentClosedTrades : [];
      // Invalid ledger samples must not be silently counted as losses or poison
      // the aggregate with NaN. Report both the raw and usable sample sizes.
      const validClosed = closed.filter(trade => {
        const value = trade?.realizedPnlUsd;
        // Missing/null/blank P&L is not a zero-dollar close; only actual
        // finite numbers and non-empty numeric strings are valid samples.
        return (typeof value === "number" && Number.isFinite(value)) ||
          (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
      });
      const wins = validClosed.filter(trade => Number(trade.realizedPnlUsd) > 0).length;
      const recentPnlTotal = validClosed.reduce((sum, trade) => sum + Number(trade.realizedPnlUsd), 0);
      // Individually finite ledger values can still overflow when aggregated.
      const recentPnl = Number.isFinite(recentPnlTotal) ? Number(recentPnlTotal.toFixed(6)) : null;
      return {
        trackedRealizedPnlUsd: Number.isFinite(state?.trackedRealizedPnlUsd) ? state.trackedRealizedPnlUsd : null,
        trackedPnlBaselineAt: state?.trackedRealizedPnlBaselineAt || null,
        totalClosedTradeCount: nonNegativeInteger(state?.totalClosedTradeCount) ?? 0,
        recentClosedTradeSampleSize: closed.length,
        recentClosedTradeValidSampleSize: validClosed.length,
        recentClosedTradeInvalidSampleCount: closed.length - validClosed.length,
        recentClosedTradeWinRate: validClosed.length ? Number((wins / validClosed.length).toFixed(3)) : null,
        recentClosedTradeRealizedPnlUsd: recentPnl,
        openCostUsd: Number.isFinite(state?.openCostUsd) ? state.openCostUsd : null,
        unrealizedPnlUsd: Number.isFinite(state?.unrealizedPnlUsd) ? state.unrealizedPnlUsd : null,
        dailyRealizedPlusUnrealizedPnlUsd: Number.isFinite(state?.dailyRealizedPlusUnrealizedPnlUsd)
          ? state.dailyRealizedPlusUnrealizedPnlUsd : null,
        staleMarkCount: nonNegativeInteger(state?.staleMarkCount),
        oldestMarkAgeSeconds: Number.isFinite(state?.oldestMarkAgeSeconds) && state.oldestMarkAgeSeconds >= 0
          ? state.oldestMarkAgeSeconds : null,
        worstOpenPositionDrawdownPercent: Number.isFinite(state?.worstOpenPositionDrawdownPercent)
          ? state.worstOpenPositionDrawdownPercent : null
      };
    })(),
    pipelineFunnel: {
      rankedCandidates,
      scannerEligible,
      scannerRejected,
      riskApproved,
      riskRejected,
      earlyEntryQualified: Array.isArray(scan.earlyEntryQualifiedCandidates)
        ? scan.earlyEntryQualifiedCandidates.length : null,
      earlyEntryRejected: Array.isArray(scan.entryGateRejected) ? scan.entryGateRejected.length : null,
      earlyEntryNotQualified: Array.isArray(scan.earlyEntryNotQualified)
        ? scan.earlyEntryNotQualified.length : null,
      earlyEntryMetadataMissing: Array.isArray(scan.earlyEntryNotQualified)
        ? scan.earlyEntryNotQualified.filter(item => item?.reason === "EARLY_ENTRY_METADATA_MISSING").length
        : null,
      marketRegimeBlocked,
      quotePreflightChecked: preflightChecked,
      quotePreflightPassed: preflightPassed,
      quotePreflightRejected: preflightRejected,
      quotePreflightSkipped: preflightSkipped,
      liveBuyConfirmed: liveConfirmed,
      liveBuyFailed: liveFailed,
      liveBuyAmbiguous: liveAmbiguous,
      positionChecks: nonNegativeInteger(positionMonitoring?.checked)
    },
    readiness: {
      status: blockers.length ? "BLOCKED" : "READY_FOR_PREFLIGHT",
      scope: "NEW_ENTRIES_ONLY",
      blockers,
      marketDataComplete,
      marketRegime: scan.marketRegime?.status || "UNKNOWN",
      riskManagerHalted: state?.tradingHalted === true,
      staleMarkCount: nonNegativeInteger(state?.staleMarkCount),
      liveAutomationConfigured: CONFIG.liveTradingEnabled
    },
    risk: state || null,
    safety: (() => {
      const buyResults = Array.isArray(liveExecution?.results) ? liveExecution.results : [];
      const sellResults = Array.isArray(positionMonitoring?.results) ? positionMonitoring.results : [];
      const outcomes = [
        ...buyResults.map(item => reportText(item?.status, null, 80)),
        ...sellResults.map(item => reportText(item?.execution, null, 80))
      ].filter(Boolean);
      const successful = outcomes.filter(value =>
        ["SWAP_V2_BUY_CONFIRMED", "SWAP_V2_SELL_CONFIRMED", "SWAP_V2_PARTIAL_SELL_CONFIRMED"].includes(value)
      ).length;
      const failed = outcomes.filter(value =>
        ["BUY_CONFIRMED_FAILED", "BUY_CONFIRMED_FAILED_RECONCILIATION_REQUIRED",
          "SELL_CONFIRMED_FAILED"].includes(value)
      ).length;
      const ambiguous = outcomes.filter(value =>
        ["BUY_SUBMISSION_UNKNOWN_HOLD", "SELL_OUTCOME_UNKNOWN_HOLD"].includes(value)
      ).length;
      const reportedSubmitted = nonNegativeInteger(liveExecution?.submitted) ?? 0;
      const transactionsSubmitted = reportedSubmitted > 0 || successful + failed + ambiguous > 0;
      return {
        transactionsSubmitted,
        swapTransactionsSubmitted: transactionsSubmitted,
        successfulTransactions: successful,
        failedTransactions: failed,
        ambiguousTransactions: ambiguous,
        liveTradingEnabled: CONFIG.liveTradingEnabled
      };
    })()
  };
}

async function writeRunReport(report, reportPath = path.join(process.cwd(), "data", "latest-run-report.json")) {
  if (!isRecord(report)) throw new Error("RUN_REPORT_INVALID");
  if (typeof reportPath !== "string" || !reportPath.trim()) {
    throw new Error("RUN_REPORT_PATH_INVALID");
  }
  const serializedReport = JSON.stringify(report, null, 2);
  if (typeof serializedReport !== "string") throw new Error("RUN_REPORT_SERIALIZATION_INVALID");
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  // Concurrent bot invocations must never share a temporary report path.
  // Exclusive creation also prevents accidental reuse of an existing file.
  const temporaryPath = `${reportPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, serializedReport, {
      flag: "wx",
      mode: 0o600
    });
    await fs.rename(temporaryPath, reportPath);
    return reportPath;
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function startBot({
  scanner = scanTokens,
  riskManager = new RiskManager(),
  executor = new JupiterExecutor(),
  mintSafetyChecker = new JupiterTokenSafetyChecker(),
  candidatePreflight = runCandidatePreflight,
  liveCandidateExecutor = executeLiveSwapCandidates,
  pendingOrderLookup = createSolanaPendingOrderLookup(),
  reportPath = process.env.PREDATOR_X_RUN_REPORT_PATH || path.join(process.cwd(), "data", "latest-run-report.json"),
  positionMonitorOnly = process.env.PREDATOR_X_POSITION_MONITOR_ONLY === "true",
  marketMomentumProvider = null,
  realtimeEngine = null
} = {}) {
  const runStartedAtMs = Date.now();
  validateConfig();
  if (!isRecord(riskManager) || typeof riskManager.init !== "function") {
    throw new Error("PERSISTENT_RISK_MANAGER_INVALID");
  }
  if (typeof scanner !== "function" || typeof candidatePreflight !== "function" ||
      typeof liveCandidateExecutor !== "function") {
    throw new Error("BOT_DEPENDENCY_INVALID");
  }
  let state = await riskManager.init();
  const pendingReconciliation = typeof riskManager.getPendingEntries === "function"
    ? await reconcilePendingOrders({ riskManager, lookupOrder: pendingOrderLookup, walletAddress: process.env.EXPECTED_WALLET })
    : { checked: 0, resolved: 0, unresolved: 0, entryGateBlocked: false, results: [] };
  state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
  const walletAddress = process.env.EXPECTED_WALLET;
  if (!walletAddress && (CONFIG.liveTradingEnabled || typeof riskManager.getPositions === "function")) {
    throw new Error("EXPECTED_WALLET_REQUIRED");
  }
  const pacedExecutor = createRateLimitedExecutor(executor);
  if (marketMomentumProvider !== null && typeof marketMomentumProvider !== "function") {
    throw new Error("MARKET_MOMENTUM_PROVIDER_INVALID");
  }
  if (realtimeEngine !== null) {
    if (marketMomentumProvider !== null) throw new Error("REALTIME_MOMENTUM_PROVIDER_CONFIG_CONFLICT");
    marketMomentumProvider = createRealtimeMomentumProvider(realtimeEngine);
  }
  const readOnlyBalanceChecker = new ReadOnlyBalanceChecker();
  let externalWalletReconciliation = {
    checked: 0, externallyClosed: 0, unresolved: 0, results: []
  };
  if (typeof riskManager.getPositions === "function" &&
      typeof riskManager.recordExternalZeroBalanceClose === "function") {
    const trackedPositions = await riskManager.getPositions();
    for (const position of trackedPositions) {
      if (position.exitPending) {
        externalWalletReconciliation.unresolved += 1;
        continue;
      }
      externalWalletReconciliation.checked += 1;
      try {
        const balance = await readOnlyBalanceChecker.getTokenBalance(walletAddress, position.mint);
        if (String(balance.raw) === "0") {
          const result = await riskManager.recordExternalZeroBalanceClose({
            mint: position.mint, walletAddress, observedAt: new Date().toISOString()
          });
          if (result.closed) externalWalletReconciliation.externallyClosed += 1;
          externalWalletReconciliation.results.push({
            mint: position.mint, status: result.closed ? "EXTERNAL_CLOSE_RECONCILED" : result.reason,
            walletRaw: "0"
          });
        } else {
          externalWalletReconciliation.results.push({
            mint: position.mint, status: "STILL_HELD", walletRaw: String(balance.raw)
          });
        }
      } catch (error) {
        externalWalletReconciliation.unresolved += 1;
        externalWalletReconciliation.results.push({
          mint: position.mint, status: "BALANCE_UNAVAILABLE",
          reason: safeErrorCode(error, "BALANCE_READ_FAILED", 180)
        });
      }
    }
    state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
  }
  let positionMonitoring = null;
  if (typeof riskManager.getPositions === "function") {
    const monitor = new SwapV2PositionMonitor({
      riskManager,
      executor: pacedExecutor,
      walletAddress,
      stopLossPercent: CONFIG.stopLossPercent,
      takeProfitPercent: CONFIG.takeProfitPercent,
      autoSell: CONFIG.liveTradingEnabled,
      forceExitAll: CONFIG.forceExitAllPositions,
      confirmation: process.env.PREDATOR_X_LIVE_CONFIRMATION,
      ...(marketMomentumProvider ? { marketMomentumProvider } : {}),
      tokenBalanceProvider: ({ walletAddress: ownerAddress, mint }) =>
        readOnlyBalanceChecker.getTokenBalance(ownerAddress, mint),
      pendingExitReconciler: async ({ position, exitPending }) =>
        reconcilePendingSell({
          connection: readOnlyBalanceChecker.connection,
          readTokenBalance: (ownerAddress, mint) =>
            readOnlyBalanceChecker.getTokenBalance(ownerAddress, mint),
          walletAddress,
          position,
          exitPending
        })
    });
    let usdcBalanceBeforeRaw = null;
    try {
      const beforeBalances = await readOnlyBalanceChecker.getOwnerBalances(walletAddress);
      usdcBalanceBeforeRaw = beforeBalances.usdcRaw;
    } catch (error) {
      console.warn("SELL USDC PRE-SNAPSHOT UNAVAILABLE:", safeErrorCode(error, "BALANCE_READ_FAILED", 180));
    }
    positionMonitoring = await monitor.monitorAll();
    positionMonitoring.externalWalletReconciliation = externalWalletReconciliation;
    let usdcBalanceAfterRaw = null;
    try {
      const afterBalances = await readOnlyBalanceChecker.getOwnerBalances(walletAddress);
      usdcBalanceAfterRaw = afterBalances.usdcRaw;
    } catch (error) {
      console.warn("SELL USDC POST-SNAPSHOT UNAVAILABLE:", safeErrorCode(error, "BALANCE_READ_FAILED", 180));
    }
    positionMonitoring.sellOperations = buildSellOperationsReport({
      results: positionMonitoring.results,
      usdcBeforeRaw: usdcBalanceBeforeRaw,
      usdcAfterRaw: usdcBalanceAfterRaw
    });
    state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
    console.log("SWAP V2 POSITION MONITOR:", JSON.stringify(positionMonitoring, null, 2));
    console.log("PREDATOR X SELL OPERATIONS:", JSON.stringify(positionMonitoring.sellOperations, null, 2));
  }

  if (typeof positionMonitorOnly !== "boolean") {
    throw new Error("POSITION_MONITOR_ONLY_FLAG_INVALID");
  }
  if (positionMonitorOnly) {
    state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
    const scan = {
      approved: [],
      rejected: [],
      selectionDiagnostics: {
        candidatesRanked: 0,
        eligibleBeforePortfolioRisk: 0,
        rejectedByScanner: 0,
        invalidMarketMetricCandidates: 0
      },
      marketDataCoverage: { complete: true },
      marketRegime: { status: "NOT_RUN_POSITION_MONITOR_ONLY", entryAllowed: true }
    };
    const preflight = {
      mode: "SKIPPED_POSITION_MONITOR_ONLY",
      checked: 0,
      skipped: 0,
      results: [],
      noOrdersCreated: true
    };
    const liveExecution = {
      mode: "POSITION_MONITOR_ONLY_NO_BUYS",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true,
      reason: "POSITION_MONITOR_ONLY_MODE"
    };
    const report = buildRunReport({
      scan, preflight, positionMonitoring, liveExecution, state, pendingReconciliation,
      runDurationMs: Date.now() - runStartedAtMs
    });
    await writeRunReport(report, reportPath);
    console.log("POSITION-MONITOR-ONLY REPORT SAVED:", reportPath);
    return { ...scan, positionMonitoring, preflight, liveExecution, report };
  }

  if (CONFIG.forceExitAllPositions) {
    state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
    const scan = { approved: [], rejected: [] };
    const preflight = { mode: "EXIT_ALL_ONLY", checked: 0, skipped: 0, results: [] };
    const liveExecution = {
      mode: "EXIT_ALL_ONLY_NO_BUYS",
      submitted: 0,
      results: [],
      noTransactionsSubmitted: true,
      reason: "FORCE_EXIT_ALL_MODE"
    };
    const report = buildRunReport({ scan, preflight, positionMonitoring, liveExecution, state, pendingReconciliation,
    runDurationMs: Date.now() - runStartedAtMs });
    await writeRunReport(report, reportPath);
    console.log("EXIT-ALL-ONLY REPORT SAVED:", reportPath);
    return { ...scan, positionMonitoring, preflight, liveExecution, report };
  }

  console.log("\n================================");
  console.log("PREDATOR X INITIALIZED");
  console.log("Network: Solana");
  console.log("Bankroll reference: $" + CONFIG.bankrollUSD);
  console.log("Trade size limit: $" + CONFIG.tradeSizeUSD);
  console.log("Maximum positions: " + CONFIG.maxOpenPositions);
  console.log("Stop loss target: " + CONFIG.stopLossPercent + "%");
  console.log("Take profit target: " + CONFIG.takeProfitPercent + "%");
  console.log("Daily loss shutdown: $" + CONFIG.maxDailyLossUSD);
  console.log("Persistent open positions: " + state.openPositions);
  console.log("Mode: " + (CONFIG.liveTradingEnabled ? "LIVE JUPITER SWAP V2 AUTOMATION" : "READ-ONLY SCAN / RISK PREFLIGHT"));
  console.log("Auto buy: " + (CONFIG.autoBuy ? "ON" : "OFF") + " | Auto sell: " + (CONFIG.autoSell ? "ON (BOT-MANAGED SWAP V2)" : "OFF") + " | Live: " + (CONFIG.liveTradingEnabled ? "ON" : "OFF"));
  console.log("================================\n");

  const scan = validateScanResult(await runScanner({ scanner, riskManager }));
  const emergencyShield = applyPositionMonitorGate(evaluateEmergencyShield({
    scannerHealth: scan.scannerHealth,
    marketDataCoverage: scan.marketDataCoverage,
    riskState: state,
    pendingReconciliation
  }), positionMonitoring, pendingReconciliation);
  scan.emergencyShield = emergencyShield;
  console.log("PREDATOR EMERGENCY SHIELD:", JSON.stringify(emergencyShield));
  const preflightNow = Date.now();
  const candidatePool = scan.entryCandidates || scan.approved;
  const candidateMarketDataGate = assessCandidateMarketData(candidatePool, scan.marketDataCoverage);
  scan.marketDataCandidateGate = {
    status: candidateMarketDataGate.status,
    allowNewEntries: candidateMarketDataGate.allowNewEntries,
    checked: candidateMarketDataGate.checked,
    accepted: candidateMarketDataGate.accepted,
    rejected: candidateMarketDataGate.rejected,
    policy: candidateMarketDataGate.policy || "COMPLETE_GLOBAL_MARKET_DATA"
  };
  console.log("PREDATOR CANDIDATE MARKET-DATA GATE:", JSON.stringify(scan.marketDataCandidateGate));
  const marketDataIncomplete = !candidateMarketDataGate.allowNewEntries;
  const preflight = pendingReconciliation.entryGateBlocked
    ? {
        mode: "SWAP_V2_PREFLIGHT_BLOCKED",
        checked: 0,
        skipped: candidatePool.length,
        results: [],
        warning: "PENDING_ORDER_RECONCILIATION_REQUIRED"
      }
    : marketDataIncomplete
    ? {
        mode: "SWAP_V2_PREFLIGHT_BLOCKED",
        checked: 0,
        skipped: candidatePool.length,
        results: [],
        warning: "NO_CANDIDATES_WITH_VERIFIED_MARKET_DATA"
      }
    : !emergencyShield.allowNewEntries
    ? {
        mode: "SWAP_V2_PREFLIGHT_BLOCKED",
        checked: 0,
        skipped: candidatePool.length,
        results: [],
        warning: "PREDATOR_EMERGENCY_SHIELD_BLOCKED",
        blockers: emergencyShield.blockers
      }
    : await candidatePreflight({
        candidates: candidateMarketDataGate.candidates,
        riskManager,
        executor,
        mintSafetyChecker,
        walletAddress: process.env.EXPECTED_WALLET,
        now: preflightNow,
        stopLossPercent: CONFIG.stopLossPercent,
        takeProfitPercent: CONFIG.takeProfitPercent
      });
  if (!isRecord(preflight)) throw new Error("BOT_PREFLIGHT_RESULT_INVALID");
  console.log("QUOTE-ONLY CANDIDATE PREFLIGHT:", JSON.stringify(preflight, null, 2));
  const liveExecution = pendingReconciliation.entryGateBlocked
    ? {
        mode: "LIVE_EXECUTION_BLOCKED_PENDING_RECONCILIATION",
        submitted: 0,
        results: [],
        noTransactionsSubmitted: true,
        reason: "PENDING_ORDER_RECONCILIATION_REQUIRED"
      }
    : !emergencyShield.allowNewEntries
    ? {
        mode: "LIVE_EXECUTION_BLOCKED_EMERGENCY_SHIELD",
        submitted: 0,
        results: [],
        noTransactionsSubmitted: true,
        reason: "PREDATOR_EMERGENCY_SHIELD_BLOCKED",
        blockers: emergencyShield.blockers
      }
    : await liveCandidateExecutor({
    candidates: candidateMarketDataGate.candidates,
    preflight,
    riskManager,
    mintSafetyChecker,
    walletAddress: process.env.EXPECTED_WALLET,
    executor: pacedExecutor,
    env: process.env,
    now: preflightNow
  });
  if (!isRecord(liveExecution)) throw new Error("BOT_LIVE_EXECUTION_RESULT_INVALID");
  console.log("LIVE SWAP V2 EXECUTION:", JSON.stringify(liveExecution, null, 2));
  state = typeof riskManager.snapshot === "function" ? riskManager.snapshot() : state;
  const report = buildRunReport({ scan, preflight, positionMonitoring, liveExecution, state, pendingReconciliation });
  await writeRunReport(report, reportPath);
  console.log("RUN REPORT SAVED:", reportPath);
  return { ...scan, positionMonitoring, preflight, liveExecution, report };
}

if (require.main === module) {
  startBot().catch(error => {
    console.error("\nPREDATOR X ERROR:", safeErrorCode(error, "BOT_STARTUP_FAILED", 240));
    process.exitCode = 1;
  });
}

module.exports = {
  CONFIG,
  validateConfig,
  runScanner,
  validateScanResult,
  applyPositionMonitorGate,
  hasVerifiedCandidateMarketData,
  assessCandidateMarketData,
  buildRunReport,
  buildFullTokenAudit,
  writeRunReport,
  startBot
};