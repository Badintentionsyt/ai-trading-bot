"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const FEATURE_KEYS = Object.freeze([
  "liquidity", "volumeLiquidityRatio", "buyRatio24h",
  "fiveMinuteMomentum", "oneHourMomentum", "oneHourBuyRatio",
  "transactions24h", "pairQuality", "sixHourMomentum",
  "sixHourBuyRatio", "oneHourTransactions", "sixHourTransactions",
  "trendAlignment", "downsideRisk", "buyPressureConsistency",
  "volumeAcceleration", "transactionAcceleration", "liquidityAcceleration"
]);
const LEGACY_FEATURE_KEYS = Object.freeze([
  "liquidity", "volumeLiquidityRatio", "buyRatio24h",
  "fiveMinuteMomentum", "oneHourMomentum", "oneHourBuyRatio",
  "transactions24h", "pairQuality"
]);

const STATE_VERSION = 4;
const MIN_TRAINING_EXAMPLES = 20;
const FULL_CONFIDENCE_EXAMPLES = 60;
const MAX_WEIGHT = 0.75;
const MAX_RANK_BONUS = 6;
const BASE_LEARNING_RATE = 0.08;
const L2_REGULARIZATION = 0.025;
const MAX_PROCESSED_IDS = 3000;
const MAX_RECENT_OUTCOMES = 100;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function finite(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractLearningFeatures(token) {
  const activity = token.activity || {};
  const oneHour = activity.oneHour || {};
  const sixHours = activity.sixHours || {};
  const changes = token.priceChanges || {};
  const liquidity = Math.max(0, finite(token.liquidity));
  const volumeLiquidityRatio = Math.max(0, finite(token.volumeLiquidityRatio));
  const dailyBuy = finite(token.buyRatio24h);
  const hourlyBuy = finite(oneHour.buyRatio);
  const sixHourBuy = finite(sixHours.buyRatio);
  const m5 = finite(changes.fiveMinutes);
  const h1 = finite(changes.oneHour);
  const h6 = finite(changes.sixHours);
  const acceleration = token.marketAcceleration || {};
  const normalizedAcceleration = value =>
    Number.isFinite(value) ? clamp(value / 100, -1, 1) : 0;
  const clampLog = (value, max) => clamp(Math.log10(Math.max(1, finite(value))) / Math.log10(max), 0, 1);

  return {
    liquidity: clamp(Math.log10(Math.max(1, liquidity)) / 6 - 1, -1, 1),
    volumeLiquidityRatio: clamp(Math.log10(Math.max(0.01, volumeLiquidityRatio)) / 2, -1, 1),
    buyRatio24h: clamp((dailyBuy - 0.5) * 2, -1, 1),
    fiveMinuteMomentum: clamp(m5 / 20, -1, 1),
    oneHourMomentum: clamp(h1 / 40, -1, 1),
    oneHourBuyRatio: clamp((hourlyBuy - 0.5) * 2, -1, 1),
    transactions24h: clampLog(token.transactions24h, 10_000),
    pairQuality: clamp(finite(token.pairQuality) / 100, 0, 1),
    sixHourMomentum: clamp(h6 / 60, -1, 1),
    sixHourBuyRatio: clamp((sixHourBuy - 0.5) * 2, -1, 1),
    oneHourTransactions: clampLog(oneHour.transactions, 2_000),
    sixHourTransactions: clampLog(sixHours.transactions, 5_000),
    trendAlignment: clamp(((m5 >= 0 && h1 >= 0) ? 0.5 : -0.5) +
      ((h1 >= 0 && h6 >= 0) ? 0.5 : -0.5), -1, 1),
    downsideRisk: clamp((Math.max(0, -m5) / 20 + Math.max(0, -h1) / 40 +
      Math.max(0, -h6) / 60) / 3, 0, 1),
    buyPressureConsistency: clamp(1 - (Math.abs(dailyBuy - hourlyBuy) +
      Math.abs(hourlyBuy - sixHourBuy)) * 2, -1, 1),
    volumeAcceleration: normalizedAcceleration(acceleration.volumeGrowthPercent),
    transactionAcceleration: normalizedAcceleration(acceleration.transactionGrowthPercent),
    liquidityAcceleration: normalizedAcceleration(acceleration.liquidityGrowthPercent)
  };
}

function validFeatures(features) {
  return !!features && typeof features === "object" && !Array.isArray(features) &&
    FEATURE_KEYS.every(key => Object.prototype.hasOwnProperty.call(features, key) &&
      Number.isFinite(features[key]) && features[key] >= -1 && features[key] <= 1);
}

function normalizeStoredFeatures(features) {
  if (validFeatures(features)) return features;
  if (!features || typeof features !== "object" || Array.isArray(features) ||
      !LEGACY_FEATURE_KEYS.every(key => Number.isFinite(features[key]) &&
        features[key] >= -1 && features[key] <= 1)) return null;
  return Object.fromEntries(FEATURE_KEYS.map(key => [
    key,
    Object.prototype.hasOwnProperty.call(features, key) && Number.isFinite(features[key]) && features[key] >= -1 && features[key] <= 1 ? features[key] : 0
  ]));
}

function defaultState() {
  return {
    version: STATE_VERSION,
    examples: 0,
    legacyExamples: 0,
    weights: Object.fromEntries(FEATURE_KEYS.map(key => [key, 0])),
    outcomeStats: { wins: 0, losses: 0, breakeven: 0, cumulativeReturnPct: 0 },
    processedOrderIds: [],
    recentOutcomes: [],
    lastTrainedAt: null
  };
}

function migrateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("PREDATOR_BRAIN_STATE_INVALID");
  }
  if (state.version === STATE_VERSION) return state;
  if (state.version === 3) {
    const priorKeys = FEATURE_KEYS.filter(key =>
      !["volumeAcceleration", "transactionAcceleration", "liquidityAcceleration"].includes(key));
    if (!state.weights || !priorKeys.every(key =>
      Number.isFinite(state.weights[key]) && Math.abs(state.weights[key]) <= MAX_WEIGHT)) {
      throw new Error("PREDATOR_BRAIN_STATE_INVALID");
    }
    return {
      ...state,
      version: STATE_VERSION,
      weights: Object.fromEntries(FEATURE_KEYS.map(key => [
        key,
        Number.isFinite(state.weights[key]) ? clamp(state.weights[key], -MAX_WEIGHT, MAX_WEIGHT) : 0
      ]))
    };
  }
  if (state.version !== 1 && state.version !== 2) {
    throw new Error("PREDATOR_BRAIN_VERSION_UNSUPPORTED");
  }
  if (!Number.isInteger(state.examples) || state.examples < 0 ||
      !state.weights || typeof state.weights !== "object" ||
      !LEGACY_FEATURE_KEYS.every(key => Number.isFinite(state.weights[key]) &&
        Math.abs(state.weights[key]) <= 1) ||
      !Array.isArray(state.processedOrderIds) ||
      state.processedOrderIds.some(id => typeof id !== "string" || !id) ||
      new Set(state.processedOrderIds).size !== state.processedOrderIds.length) {
    throw new Error("PREDATOR_BRAIN_STATE_INVALID");
  }
  const oldWeights = state.weights;
  const weights = Object.fromEntries(FEATURE_KEYS.map(key => [
    key,
    LEGACY_FEATURE_KEYS.includes(key) && Number.isFinite(oldWeights[key]) ? clamp(oldWeights[key], -MAX_WEIGHT, MAX_WEIGHT) : 0
  ]));
  return {
    version: STATE_VERSION,
    // Legacy examples remain visible for audit, but the expanded feature model
    // earns its confidence only from newly processed v4 examples.
    examples: 0,
    legacyExamples: Math.max(0, Number.isInteger(state.examples) ? state.examples : 0) +
      Math.max(0, Number.isInteger(state.legacyExamples) ? state.legacyExamples : 0),
    weights,
    outcomeStats: state.outcomeStats || { wins: 0, losses: 0, breakeven: 0, cumulativeReturnPct: 0 },
    processedOrderIds: Array.isArray(state.processedOrderIds) ? state.processedOrderIds : [],
    recentOutcomes: Array.isArray(state.recentOutcomes) ? state.recentOutcomes.slice(-MAX_RECENT_OUTCOMES) : [],
    lastTrainedAt: null
  };
}

class PredatorBrain {
  constructor(filePath = path.join(process.cwd(), "data", "learning-state.json")) {
    this.filePath = filePath;
    this.state = defaultState();
    // Serialize learning batches so rollback from a failed save cannot erase
    // mutations made by another batch that was running concurrently.
    this.learningQueue = Promise.resolve();
  }

  validate(state) {
    if (!state || state.version !== STATE_VERSION ||
        !Number.isInteger(state.examples) || state.examples < 0 ||
        !Number.isInteger(state.legacyExamples) || state.legacyExamples < 0 ||
        !state.weights || !Array.isArray(state.processedOrderIds) ||
        state.processedOrderIds.some(id => typeof id !== "string" || !id) ||
        new Set(state.processedOrderIds).size !== state.processedOrderIds.length ||
        !Array.isArray(state.recentOutcomes) || state.recentOutcomes.length > MAX_RECENT_OUTCOMES) {
      throw new Error("PREDATOR_BRAIN_STATE_INVALID");
    }
    for (const key of FEATURE_KEYS) {
      if (!Number.isFinite(state.weights[key]) || Math.abs(state.weights[key]) > MAX_WEIGHT) {
        throw new Error("PREDATOR_BRAIN_WEIGHT_INVALID");
      }
    }
    const stats = state.outcomeStats;
    if (!stats || !Number.isInteger(stats.wins) || stats.wins < 0 ||
        !Number.isInteger(stats.losses) || stats.losses < 0 ||
        !Number.isInteger(stats.breakeven) || stats.breakeven < 0 ||
        stats.wins + stats.losses + stats.breakeven > state.examples + state.legacyExamples ||
        !Number.isFinite(stats.cumulativeReturnPct)) {
      throw new Error("PREDATOR_BRAIN_OUTCOME_STATS_INVALID");
    }
    if (state.lastTrainedAt !== null &&
        (typeof state.lastTrainedAt !== "string" || !Number.isFinite(Date.parse(state.lastTrainedAt)))) {
      throw new Error("PREDATOR_BRAIN_TIMESTAMP_INVALID");
    }
    if (state.recentOutcomes.some(item => !item || typeof item !== "object" ||
        !Number.isFinite(item.returnPct) || !["WIN", "LOSS", "FLAT"].includes(item.outcome) ||
        (item.prediction !== undefined && (!Number.isFinite(item.prediction) || item.prediction < -1 || item.prediction > 1)) ||
        (item.entryConfidence !== undefined && (!Number.isFinite(item.entryConfidence) || item.entryConfidence < 0 || item.entryConfidence > 1)))) {
      throw new Error("PREDATOR_BRAIN_RECENT_OUTCOMES_INVALID");
    }
    return state;
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      const migrated = migrateState(parsed);
      this.state = this.validate(migrated);
      if (parsed.version !== STATE_VERSION) await this.save();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await this.save();
    }
    return this.snapshot();
  }

  async save() {
    // Concurrent bot runs must never share the same temporary model file.
    // Exclusive creation plus atomic rename prevents partial/colliding writes.
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(this.state, null, 2), {
        flag: "wx",
        mode: 0o600
      });
      await fs.rename(temporary, this.filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  predict(features) {
    if (!validFeatures(features)) return 0;
    const signal = FEATURE_KEYS.reduce((sum, key) =>
      sum + this.state.weights[key] * features[key], 0);
    return Math.tanh(signal / Math.sqrt(FEATURE_KEYS.length));
  }

  validationMetrics() {
    const evaluated = this.state.recentOutcomes.filter(item =>
      Number.isFinite(item.prediction) && Math.abs(item.prediction) >= 0.02 &&
      item.outcome !== "FLAT"
    );
    const wins = evaluated.filter(item => item.outcome === "WIN");
    const losses = evaluated.filter(item => item.outcome === "LOSS");
    const correctWins = wins.filter(item => item.prediction > 0).length;
    const correctLosses = losses.filter(item => item.prediction < 0).length;
    const correct = correctWins + correctLosses;
    const accuracy = evaluated.length ? correct / evaluated.length : null;
    // Balanced accuracy prevents a model that always predicts the majority
    // outcome from appearing reliable when the close sample is imbalanced.
    const winRecall = wins.length ? correctWins / wins.length : null;
    const lossRecall = losses.length ? correctLosses / losses.length : null;
    const balancedAccuracy = winRecall === null || lossRecall === null
      ? null : (winRecall + lossRecall) / 2;
    // Confidence is earned on predictions recorded at entry, before the
    // corresponding outcome existed. No re-scoring old trades with today's model.
    const validationFactor = evaluated.length < 10 || balancedAccuracy === null
      ? 0.25
      : clamp((balancedAccuracy - 0.45) / 0.25, 0, 1);
    return {
      evaluatedPredictions: evaluated.length,
      correctPredictions: correct,
      directionalAccuracy: accuracy === null ? null : Number(accuracy.toFixed(3)),
      balancedDirectionalAccuracy: balancedAccuracy === null ? null : Number(balancedAccuracy.toFixed(3)),
      validationFactor: Number(validationFactor.toFixed(3))
    };
  }

  learningRateQualityFactor() {
    const validation = this.validationMetrics();
    if (validation.evaluatedPredictions < 10 || validation.balancedDirectionalAccuracy === null) return 1;
    if (validation.balancedDirectionalAccuracy < 0.45) return 0.25;
    if (validation.balancedDirectionalAccuracy < 0.52) return 0.5;
    return 1;
  }

  confidence() {
    const sampleConfidence = clamp(
      (this.state.examples - MIN_TRAINING_EXAMPLES + 1) /
        (FULL_CONFIDENCE_EXAMPLES - MIN_TRAINING_EXAMPLES + 1),
      0, 1
    );
    const recent = this.state.recentOutcomes;
    const wins = recent.filter(item => item.outcome === "WIN").length;
    const losses = recent.filter(item => item.outcome === "LOSS").length;
    const classCoverage = Math.min(1, Math.min(wins, losses) / 5);
    const validation = this.validationMetrics();
    const outcomeBalance = 0.5 + classCoverage * 0.5;
    return sampleConfidence * outcomeBalance * validation.validationFactor;
  }

  rankCandidates(candidates) {
    if (!Array.isArray(candidates)) throw new Error("CANDIDATE_RANKING_INPUT_INVALID");
    const confidence = this.confidence();
    return candidates.map(token => {
      const features = extractLearningFeatures(token);
      const prediction = this.predict(features);
      const eligible = token?.eligible === true;
      const brainBonus = eligible
        ? clamp(prediction * MAX_RANK_BONUS * confidence, -MAX_RANK_BONUS, MAX_RANK_BONUS)
        : 0;
      return {
        ...token,
        learningFeatures: features,
        learningPrediction: Number(prediction.toFixed(4)),
        learningConfidence: Number(confidence.toFixed(3)),
        brainBonus: Number(brainBonus.toFixed(2)),
        brainScore: Number((finite(token.score) + brainBonus).toFixed(2))
      };
    }).sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return b.brainScore - a.brainScore ||
        finite(b.liquidity) - finite(a.liquidity) ||
        finite(b.volume24h) - finite(a.volume24h);
    });
  }

  learnFromClosedTrades(trades) {
    const operation = this.learningQueue.then(() => this._learnFromClosedTrades(trades));
    // Keep the queue usable after a rejected batch while returning the original
    // rejection to its caller.
    this.learningQueue = operation.catch(() => {});
    return operation;
  }

  async _learnFromClosedTrades(trades) {
    if (!Array.isArray(trades)) return { learned: 0, examples: this.state.examples };
    // Treat a learning batch as one persisted transaction. A failed disk
    // write must not leave the in-memory model ahead of durable state.
    const previousState = structuredClone(this.state);
    let learned = 0;
    try {
    for (const trade of trades) {
      const features = normalizeStoredFeatures(trade?.learningFeatures);
      if (!trade || typeof trade.orderId !== "string" || !trade.orderId ||
          this.state.processedOrderIds.includes(trade.orderId) ||
          !features || !Number.isFinite(trade.costUsd) || trade.costUsd <= 0 ||
          !Number.isFinite(trade.realizedPnlUsd)) continue;

      // Only confirmed closed-trade P&L is a label. Normalize net return smoothly
      // so one exceptional win/loss cannot dominate the online model.
      // Bound extreme or corrupted P&L ratios before both training and
      // cumulative model statistics; actual accounting remains in the risk ledger.
      const returnPct = clamp(trade.realizedPnlUsd / trade.costUsd, -10, 10);
      const target = Math.tanh(returnPct / 0.10);
      const prediction = this.predict(features);
      const error = clamp(target - prediction, -1.5, 1.5);
      const qualityFactor = this.learningRateQualityFactor();
      const rate = BASE_LEARNING_RATE * qualityFactor /
        Math.sqrt(1 + this.state.examples / 30);
      const gradientScale = 1 - prediction * prediction;
      const featureScale = Math.sqrt(FEATURE_KEYS.length);

      for (const key of FEATURE_KEYS) {
        const gradient = clamp(
          error * gradientScale * features[key] / featureScale,
          -0.25, 0.25
        );
        const update = gradient - L2_REGULARIZATION * this.state.weights[key];
        this.state.weights[key] = clamp(
          this.state.weights[key] + rate * update,
          -MAX_WEIGHT, MAX_WEIGHT
        );
      }

      const outcome = trade.realizedPnlUsd > 0.000001 ? "WIN" :
        trade.realizedPnlUsd < -0.000001 ? "LOSS" : "FLAT";
      if (outcome === "WIN") this.state.outcomeStats.wins += 1;
      else if (outcome === "LOSS") this.state.outcomeStats.losses += 1;
      else this.state.outcomeStats.breakeven += 1;
      this.state.outcomeStats.cumulativeReturnPct += returnPct * 100;
      const entryPrediction = Number.isFinite(trade.learningPrediction) &&
        trade.learningPrediction >= -1 && trade.learningPrediction <= 1
        ? trade.learningPrediction : null;
      const entryConfidence = Number.isFinite(trade.learningConfidence) &&
        trade.learningConfidence >= 0 && trade.learningConfidence <= 1
        ? trade.learningConfidence : null;
      this.state.recentOutcomes.push({
        outcome,
        returnPct: Number((returnPct * 100).toFixed(4)),
        ...(entryPrediction === null ? {} : { prediction: entryPrediction }),
        ...(entryConfidence === null ? {} : { entryConfidence })
      });
      if (this.state.recentOutcomes.length > MAX_RECENT_OUTCOMES) {
        this.state.recentOutcomes = this.state.recentOutcomes.slice(-MAX_RECENT_OUTCOMES);
      }
      this.state.examples += 1;
      this.state.processedOrderIds.push(trade.orderId);
      this.state.lastTrainedAt = new Date().toISOString();
      learned += 1;
    }

    if (this.state.processedOrderIds.length > MAX_PROCESSED_IDS) {
      this.state.processedOrderIds = this.state.processedOrderIds.slice(-MAX_PROCESSED_IDS);
    }
    if (learned) await this.save();
    return { learned, examples: this.state.examples };
    } catch (error) {
      this.state = previousState;
      throw error;
    }
  }

  snapshot() {
    const confidence = this.confidence();
    const examples = this.state.examples;
    const recent = this.state.recentOutcomes;
    const recentWins = recent.filter(item => item.outcome === "WIN").length;
    return {
      version: this.state.version,
      model: "BOUNDED_ONLINE_LINEAR_V4_QUALITY_GATED",
      examples,
      legacyExamples: this.state.legacyExamples,
      trained: examples >= MIN_TRAINING_EXAMPLES,
      confidence: Number(confidence.toFixed(3)),
      minTrainingExamples: MIN_TRAINING_EXAMPLES,
      confidenceTargetExamples: FULL_CONFIDENCE_EXAMPLES,
      maxRankingBonus: MAX_RANK_BONUS,
      outcomeStats: { ...this.state.outcomeStats },
      outcomeSamples: this.state.outcomeStats.wins + this.state.outcomeStats.losses +
        this.state.outcomeStats.breakeven,
      recentOutcomeSamples: recent.length,
      recentWinRate: recent.length ? Number((recentWins / recent.length).toFixed(3)) : null,
      validation: this.validationMetrics(),
      learningRateQualityFactor: this.learningRateQualityFactor(),
      lastTrainedAt: this.state.lastTrainedAt,
      weights: { ...this.state.weights }
    };
  }
}

module.exports = {
  PredatorBrain,
  FEATURE_KEYS,
  LEGACY_FEATURE_KEYS,
  extractLearningFeatures,
  validFeatures,
  normalizeStoredFeatures,
  MIN_TRAINING_EXAMPLES,
  FULL_CONFIDENCE_EXAMPLES
};
