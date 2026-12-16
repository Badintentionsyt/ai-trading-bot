"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const FEATURE_KEYS = Object.freeze([
  "liquidity", "volumeLiquidityRatio", "buyRatio24h",
  "fiveMinuteMomentum", "oneHourMomentum", "oneHourBuyRatio",
  "transactions24h", "pairQuality"
]);

const STATE_VERSION = 2;
const MIN_TRAINING_EXAMPLES = 10;
const FULL_CONFIDENCE_EXAMPLES = 30;
const MAX_WEIGHT = 1;
const MAX_RANK_BONUS = 10;
const BASE_LEARNING_RATE = 0.12;
const L2_REGULARIZATION = 0.015;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function finite(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function extractLearningFeatures(token) {
  const liquidity = Math.max(0, finite(token.liquidity));
  const volumeLiquidityRatio = Math.max(0, finite(token.volumeLiquidityRatio));
  const activity = token.activity || {};
  const oneHour = activity.oneHour || {};
  const changes = token.priceChanges || {};

  return {
    liquidity: clamp(Math.log10(Math.max(1, liquidity)) / 6 - 1, -1, 1),
    volumeLiquidityRatio: clamp(Math.log10(Math.max(0.01, volumeLiquidityRatio)) / 2, -1, 1),
    buyRatio24h: clamp((finite(token.buyRatio24h) - 0.5) * 2, -1, 1),
    fiveMinuteMomentum: clamp(finite(changes.fiveMinutes) / 20, -1, 1),
    oneHourMomentum: clamp(finite(changes.oneHour) / 40, -1, 1),
    oneHourBuyRatio: clamp((finite(oneHour.buyRatio) - 0.5) * 2, -1, 1),
    transactions24h: clamp(Math.log10(Math.max(1, finite(token.transactions24h))) / 5, 0, 1),
    pairQuality: clamp(finite(token.pairQuality) / 100, 0, 1)
  };
}

function validFeatures(features) {
  return !!features && typeof features === "object" &&
    FEATURE_KEYS.every(key =>
      Object.prototype.hasOwnProperty.call(features, key) &&
      Number.isFinite(features[key]) && features[key] >= -1 && features[key] <= 1
    );
}

function defaultState() {
  return {
    version: STATE_VERSION,
    examples: 0,
    weights: Object.fromEntries(FEATURE_KEYS.map(key => [key, 0])),
    outcomeStats: { wins: 0, losses: 0, breakeven: 0, cumulativeReturnPct: 0 },
    processedOrderIds: [],
    lastTrainedAt: null
  };
}

function migrateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("PREDATOR_BRAIN_STATE_INVALID");
  }
  if (state.version === STATE_VERSION) return state;
  if (state.version !== 1) throw new Error("PREDATOR_BRAIN_VERSION_UNSUPPORTED");

  // Preserve the existing v1 weights and deduplication history; do not invent examples.
  return {
    version: STATE_VERSION,
    examples: state.examples,
    weights: state.weights,
    outcomeStats: { wins: 0, losses: 0, breakeven: 0, cumulativeReturnPct: 0 },
    processedOrderIds: state.processedOrderIds,
    lastTrainedAt: null
  };
}

class PredatorBrain {
  constructor(filePath = path.join(process.cwd(), "data", "learning-state.json")) {
    this.filePath = filePath;
    this.state = defaultState();
  }

  validate(state) {
    if (!state || state.version !== STATE_VERSION ||
        !Number.isInteger(state.examples) || state.examples < 0 ||
        !state.weights || !Array.isArray(state.processedOrderIds) ||
        state.processedOrderIds.some(id => typeof id !== "string" || !id) ||
        new Set(state.processedOrderIds).size !== state.processedOrderIds.length) {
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
        stats.wins + stats.losses + stats.breakeven > state.examples ||
        !Number.isFinite(stats.cumulativeReturnPct)) {
      throw new Error("PREDATOR_BRAIN_OUTCOME_STATS_INVALID");
    }
    if (state.lastTrainedAt !== null &&
        (typeof state.lastTrainedAt !== "string" || !Number.isFinite(Date.parse(state.lastTrainedAt)))) {
      throw new Error("PREDATOR_BRAIN_TIMESTAMP_INVALID");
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
    const temporary = this.filePath + ".tmp";
    await fs.writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  predict(features) {
    if (!validFeatures(features)) return 0;
    const weightedSignal = FEATURE_KEYS.reduce(
      (sum, key) => sum + this.state.weights[key] * features[key], 0
    );
    // Scale and squash the score so predictions remain bounded and stable.
    return Math.tanh(weightedSignal / Math.sqrt(FEATURE_KEYS.length));
  }

  confidence() {
    return clamp(
      (this.state.examples - MIN_TRAINING_EXAMPLES + 1) /
        (FULL_CONFIDENCE_EXAMPLES - MIN_TRAINING_EXAMPLES + 1),
      0,
      1
    );
  }

  rankCandidates(candidates) {
    const confidence = this.confidence();
    return candidates.map(token => {
      const features = extractLearningFeatures(token);
      const prediction = this.predict(features);
      // Learning affects ranking only. It never bypasses eligibility or risk controls.
      const brainBonus = confidence > 0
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
      return b.brainScore - a.brainScore || finite(b.volume24h) - finite(a.volume24h);
    });
  }

  async learnFromClosedTrades(trades) {
    if (!Array.isArray(trades)) return { learned: 0, examples: this.state.examples };
    let learned = 0;

    for (const trade of trades) {
      if (!trade || typeof trade.orderId !== "string" || !trade.orderId ||
          this.state.processedOrderIds.includes(trade.orderId) ||
          !validFeatures(trade.learningFeatures) ||
          !Number.isFinite(trade.costUsd) || trade.costUsd <= 0 ||
          !Number.isFinite(trade.realizedPnlUsd)) continue;

      // Use realized return on actual cost, clipped to limit the influence of outliers.
      const returnPct = trade.realizedPnlUsd / trade.costUsd;
      const outcome = clamp(returnPct / 0.15, -1, 1);
      const prediction = this.predict(trade.learningFeatures);
      const error = outcome - prediction;
      const learningRate = BASE_LEARNING_RATE / Math.sqrt(1 + this.state.examples / 25);
      const gradientScale = 1 - prediction * prediction;

      for (const key of FEATURE_KEYS) {
        const feature = trade.learningFeatures[key];
        const gradient = (error * gradientScale * feature) / Math.sqrt(FEATURE_KEYS.length);
        const regularizedUpdate = gradient - L2_REGULARIZATION * this.state.weights[key];
        this.state.weights[key] = clamp(
          this.state.weights[key] + learningRate * regularizedUpdate,
          -MAX_WEIGHT,
          MAX_WEIGHT
        );
      }

      if (trade.realizedPnlUsd > 0.000001) this.state.outcomeStats.wins += 1;
      else if (trade.realizedPnlUsd < -0.000001) this.state.outcomeStats.losses += 1;
      else this.state.outcomeStats.breakeven += 1;

      this.state.outcomeStats.cumulativeReturnPct += returnPct * 100;
      this.state.examples += 1;
      this.state.processedOrderIds.push(trade.orderId);
      this.state.lastTrainedAt = new Date().toISOString();
      learned += 1;
    }

    if (this.state.processedOrderIds.length > 2000) {
      this.state.processedOrderIds = this.state.processedOrderIds.slice(-2000);
    }
    if (learned) await this.save();
    return { learned, examples: this.state.examples };
  }

  snapshot() {
    const confidence = this.confidence();
    const examples = this.state.examples;
    return {
      version: this.state.version,
      model: "BOUNDED_ONLINE_LINEAR_V2",
      examples,
      trained: examples >= MIN_TRAINING_EXAMPLES,
      confidence: Number(confidence.toFixed(3)),
      confidenceTargetExamples: FULL_CONFIDENCE_EXAMPLES,
      maxRankingBonus: MAX_RANK_BONUS,
      outcomeStats: { ...this.state.outcomeStats },
      outcomeSamples: this.state.outcomeStats.wins + this.state.outcomeStats.losses + this.state.outcomeStats.breakeven,
      winRate: (this.state.outcomeStats.wins + this.state.outcomeStats.losses + this.state.outcomeStats.breakeven)
        ? Number((this.state.outcomeStats.wins /
          (this.state.outcomeStats.wins + this.state.outcomeStats.losses + this.state.outcomeStats.breakeven)).toFixed(3))
        : null,
      lastTrainedAt: this.state.lastTrainedAt,
      weights: { ...this.state.weights }
    };
  }
}

module.exports = {
  PredatorBrain,
  FEATURE_KEYS,
  extractLearningFeatures,
  validFeatures,
  MIN_TRAINING_EXAMPLES,
  FULL_CONFIDENCE_EXAMPLES
};
