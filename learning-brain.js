"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const FEATURE_KEYS = Object.freeze([
  "liquidity", "volumeLiquidityRatio", "buyRatio24h",
  "fiveMinuteMomentum", "oneHourMomentum", "oneHourBuyRatio",
  "transactions24h", "pairQuality"
]);
const LEARNING_RATE = 0.08;
const MAX_WEIGHT = 1;
const MAX_RANK_BONUS = 10;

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
    FEATURE_KEYS.every(key => Number.isFinite(features[key]) && features[key] >= -1 && features[key] <= 1);
}

function defaultState() {
  return { version: 1, examples: 0, weights: Object.fromEntries(FEATURE_KEYS.map(key => [key, 0])), processedOrderIds: [] };
}

class PredatorBrain {
  constructor(filePath = path.join(process.cwd(), "data", "learning-state.json")) {
    this.filePath = filePath;
    this.state = defaultState();
  }

  validate(state) {
    if (!state || state.version !== 1 || !Number.isInteger(state.examples) || state.examples < 0 ||
        !state.weights || !Array.isArray(state.processedOrderIds) ||
        state.processedOrderIds.some(id => typeof id !== "string")) {
      throw new Error("PREDATOR_BRAIN_STATE_INVALID");
    }
    for (const key of FEATURE_KEYS) {
      if (!Number.isFinite(state.weights[key]) || Math.abs(state.weights[key]) > MAX_WEIGHT) {
        throw new Error("PREDATOR_BRAIN_WEIGHT_INVALID");
      }
    }
    return state;
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      this.state = this.validate(JSON.parse(await fs.readFile(this.filePath, "utf8")));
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
    return FEATURE_KEYS.reduce((sum, key) => sum + this.state.weights[key] * features[key], 0);
  }

  rankCandidates(candidates) {
    return candidates.map(token => {
      const features = extractLearningFeatures(token);
      const prediction = this.predict(features);
      // Learning is ranking-only. It never changes scanner eligibility or risk limits.
      const brainBonus = this.state.examples >= 5
        ? clamp(prediction * MAX_RANK_BONUS, -MAX_RANK_BONUS, MAX_RANK_BONUS)
        : 0;
      return { ...token, learningFeatures: features, brainScore: Number((finite(token.score) + brainBonus).toFixed(2)) };
    }).sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return b.brainScore - a.brainScore || finite(b.volume24h) - finite(a.volume24h);
    });
  }

  async learnFromClosedTrades(trades) {
    if (!Array.isArray(trades)) return { learned: 0, examples: this.state.examples };
    let learned = 0;
    for (const trade of trades) {
      if (!trade || typeof trade.orderId !== "string" || this.state.processedOrderIds.includes(trade.orderId) ||
          !validFeatures(trade.learningFeatures) || !Number.isFinite(trade.costUsd) || trade.costUsd <= 0 ||
          !Number.isFinite(trade.realizedPnlUsd)) continue;
      const outcome = clamp((trade.realizedPnlUsd / trade.costUsd) / 0.15, -1, 1);
      const prediction = this.predict(trade.learningFeatures);
      const error = outcome - prediction;
      for (const key of FEATURE_KEYS) {
        this.state.weights[key] = clamp(
          this.state.weights[key] + LEARNING_RATE * error * trade.learningFeatures[key],
          -MAX_WEIGHT, MAX_WEIGHT
        );
      }
      this.state.examples += 1;
      this.state.processedOrderIds.push(trade.orderId);
      learned += 1;
    }
    if (this.state.processedOrderIds.length > 1000) {
      this.state.processedOrderIds = this.state.processedOrderIds.slice(-1000);
    }
    if (learned) await this.save();
    return { learned, examples: this.state.examples };
  }

  snapshot() {
    return {
      version: this.state.version,
      examples: this.state.examples,
      trained: this.state.examples >= 5,
      weights: { ...this.state.weights }
    };
  }
}

module.exports = { PredatorBrain, FEATURE_KEYS, extractLearningFeatures, validFeatures };
