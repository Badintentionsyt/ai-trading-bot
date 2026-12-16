"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const STATE_VERSION = 1;
const MAX_TOKENS = 5000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_COMPARISON_AGE_MS = 30 * 60 * 1000;
const MIN_COMPARISON_AGE_MS = 30 * 1000;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function stableRejectionSignature(token) {
  return [...new Set(Array.isArray(token.rejectionReasons) ? token.rejectionReasons : [])]
    .filter(value => typeof value === "string")
    .sort()
    .join("|");
}

function fallbackPriority(token) {
  const metadata = token?.jupiterMetadata && typeof token.jupiterMetadata === "object"
    ? token.jupiterMetadata : {};
  const verified = metadata.isVerified === true ? 1_000 : 0;
  const organicScore = Number.isFinite(metadata.organicScore)
    ? Math.max(0, Math.min(100, metadata.organicScore)) * 4 : 0;
  const holderCount = Number.isSafeInteger(metadata.holderCount) && metadata.holderCount >= 0
    ? Math.min(100_000, metadata.holderCount) / 100 : 0;
  const sourceCount = Array.isArray(token?.discoverySources)
    ? Math.min(20, new Set(token.discoverySources.filter(value => typeof value === "string")).size) * 25
    : 0;
  return verified + organicScore + holderCount + sourceCount;
}

function marketSnapshot(token, now) {
  return {
    at: now,
    liquidity: finite(token.liquidity),
    volume1h: finite(token.activity?.oneHour?.volume),
    transactions1h: finite(token.activity?.oneHour?.transactions),
    price5m: typeof token.priceChanges?.fiveMinutes === "number" &&
      Number.isFinite(token.priceChanges.fiveMinutes) ? token.priceChanges.fiveMinutes : null,
    rejectionSignature: stableRejectionSignature(token)
  };
}

function growthPercent(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(3));
}

function validateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state) ||
      state.version !== STATE_VERSION || !state.tokens ||
      typeof state.tokens !== "object" || Array.isArray(state.tokens) ||
      (state.fallbackCursor !== undefined &&
        (!Number.isSafeInteger(state.fallbackCursor) || state.fallbackCursor < 0))) {
    throw new Error("MARKET_MEMORY_STATE_INVALID");
  }
  for (const [mint, item] of Object.entries(state.tokens)) {
    if (!mint || !item || typeof item !== "object" ||
        !Number.isFinite(item.at) || item.at <= 0 ||
        ["liquidity", "volume1h", "transactions1h"].some(key =>
          item[key] !== null && (!Number.isFinite(item[key]) || item[key] < 0)) ||
        (item.price5m !== null && !Number.isFinite(item.price5m)) ||
        typeof item.rejectionSignature !== "string") {
      throw new Error("MARKET_MEMORY_RECORD_INVALID");
    }
  }
  return state;
}

class MarketMemory {
  constructor(filePath = path.join(process.cwd(), "data", "market-memory.json")) {
    this.filePath = filePath;
    this.state = { version: STATE_VERSION, tokens: {}, fallbackCursor: 0 };
    this.queue = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      this.state = validateState(parsed);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await this.save();
    }
    return this.state;
  }

  async save() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = this.filePath + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify(this.state, null, 2), {
        flag: "wx", mode: 0o600
      });
      await fs.rename(temporary, this.filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  selectFallbackTokens(unresolved, limit) {
    const operation = this.queue.then(async () => {
      if (!Array.isArray(unresolved) || !Number.isSafeInteger(limit) || limit < 0) {
        throw new Error("MARKET_MEMORY_FALLBACK_INPUT_INVALID");
      }
      await this.load();
      if (!unresolved.length || limit === 0) return [];
      const count = Math.min(limit, unresolved.length);
      const start = this.state.fallbackCursor % unresolved.length;
      // Rotate first so equal-priority candidates receive fair coverage over
      // repeated scans, then rank by explicit, verifiable discovery metadata.
      const rotated = Array.from({ length: unresolved.length }, (_, offset) =>
        unresolved[(start + offset) % unresolved.length]);
      const selected = rotated
        .map((token, index) => ({ token, index, priority: fallbackPriority(token) }))
        .sort((a, b) => b.priority - a.priority || a.index - b.index)
        .slice(0, count)
        .map(item => item.token);
      this.state.fallbackCursor = (start + count) % unresolved.length;
      await this.save();
      return selected;
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  observe(candidates, { now = Date.now() } = {}) {
    const operation = this.queue.then(() => this._observe(candidates, now));
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async _observe(candidates, now) {
    if (!Array.isArray(candidates) || !Number.isFinite(now) || now <= 0) {
      throw new Error("MARKET_MEMORY_INPUT_INVALID");
    }
    await this.load();
    const previousState = structuredClone(this.state);
    try {
      let compared = 0;
      let unchangedRejected = 0;
      for (const token of candidates) {
        if (!token || typeof token.address !== "string" || !token.address) continue;
        const current = marketSnapshot(token, now);
        const previous = this.state.tokens[token.address];
        const ageMs = previous ? now - previous.at : null;
        const comparable = previous && ageMs >= MIN_COMPARISON_AGE_MS &&
          ageMs <= MAX_COMPARISON_AGE_MS;
        const acceleration = comparable ? {
          sampleAgeSeconds: Number((ageMs / 1000).toFixed(1)),
          volumeGrowthPercent: growthPercent(current.volume1h, previous.volume1h),
          transactionGrowthPercent: growthPercent(current.transactions1h, previous.transactions1h),
          liquidityGrowthPercent: growthPercent(current.liquidity, previous.liquidity),
          price5mChangeDelta: current.price5m !== null && previous.price5m !== null
            ? Number((current.price5m - previous.price5m).toFixed(3)) : null
        } : {
          sampleAgeSeconds: null,
          volumeGrowthPercent: null,
          transactionGrowthPercent: null,
          liquidityGrowthPercent: null,
          price5mChangeDelta: null
        };
        const sameRejectedState = token.eligible !== true && previous &&
          current.rejectionSignature && current.rejectionSignature === previous.rejectionSignature &&
          current.liquidity === previous.liquidity &&
          current.volume1h === previous.volume1h &&
          current.transactions1h === previous.transactions1h &&
          current.price5m === previous.price5m;
        token.marketAcceleration = acceleration;
        token.candidateMemory = {
          status: sameRejectedState ? "UNCHANGED_REJECTION" : previous ? "SEEN_BEFORE" : "NEW",
          previousObservationAgeSeconds: ageMs === null ? null : Number((ageMs / 1000).toFixed(1)),
          unchangedRejection: sameRejectedState === true
        };
        if (comparable) compared += 1;
        if (sameRejectedState) unchangedRejected += 1;
        this.state.tokens[token.address] = current;
      }
      const cutoff = now - MAX_AGE_MS;
      for (const [mint, item] of Object.entries(this.state.tokens)) {
        if (item.at < cutoff) delete this.state.tokens[mint];
      }
      const entries = Object.entries(this.state.tokens).sort((a, b) => b[1].at - a[1].at);
      this.state.tokens = Object.fromEntries(entries.slice(0, MAX_TOKENS));
      await this.save();
      return {
        observed: candidates.filter(token => token && typeof token.address === "string").length,
        compared,
        unchangedRejected,
        retainedTokens: Object.keys(this.state.tokens).length,
        comparisonWindowSeconds: MAX_COMPARISON_AGE_MS / 1000
      };
    } catch (error) {
      this.state = previousState;
      throw error;
    }
  }
}

module.exports = {
  MarketMemory,
  validateState,
  fallbackPriority,
  marketSnapshot,
  growthPercent,
  MAX_TOKENS,
  MAX_AGE_MS,
  MAX_COMPARISON_AGE_MS,
  MIN_COMPARISON_AGE_MS
};
