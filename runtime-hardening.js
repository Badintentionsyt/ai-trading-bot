"use strict";

function createBoundedTtlCache({ maxEntries = 1_000, ttlMs = 15_000, now = () => Date.now() } = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 100_000 ||
      !Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > 30 * 24 * 60 * 60 * 1000 ||
      typeof now !== "function") {
    throw new Error("BOUNDED_CACHE_OPTIONS_INVALID");
  }
  const entries = new Map();
  function readClock() {
    const at = now();
    if (!Number.isFinite(at)) throw new Error("BOUNDED_CACHE_CLOCK_INVALID");
    return at;
  }
  function prune(at = readClock()) {
    if (!Number.isFinite(at)) throw new Error("BOUNDED_CACHE_CLOCK_INVALID");
    for (const [key, entry] of entries) {
      if (at - entry.at >= ttlMs) entries.delete(key);
    }
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }
  return Object.freeze({
    has(key) {
      if (typeof key !== "string" || !key) return false;
      const entry = entries.get(key);
      if (!entry) return false;
      const at = readClock();
      if (at - entry.at >= ttlMs) {
        entries.delete(key);
        return false;
      }
      entries.delete(key);
      entries.set(key, entry);
      return true;
    },
    get(key) {
      if (!this.has(key)) return undefined;
      return entries.get(key).value;
    },
    set(key, value) {
      if (typeof key !== "string" || !key) throw new Error("BOUNDED_CACHE_KEY_INVALID");
      const at = readClock();
      entries.delete(key);
      entries.set(key, { at, value });
      prune(at);
      return value;
    },
    delete(key) { return entries.delete(key); },
    clear() { entries.clear(); },
    prune,
    get size() { prune(); return entries.size; },
    snapshot() {
      prune();
      return Object.freeze({ size: entries.size, maxEntries, ttlMs });
    }
  });
}

function createCircuitBreaker({ failureThreshold = 5, cooldownMs = 30_000, now = () => Date.now() } = {}) {
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || failureThreshold > 1_000 ||
      !Number.isFinite(cooldownMs) || cooldownMs < 1 || cooldownMs > 24 * 60 * 60 * 1000 ||
      typeof now !== "function") {
    throw new Error("CIRCUIT_BREAKER_OPTIONS_INVALID");
  }
  let failures = 0;
  let openedAt = null;
  let probeInFlight = false;
  const initialNow = now();
  if (!Number.isFinite(initialNow)) throw new Error("CIRCUIT_BREAKER_CLOCK_INVALID");
  function readClock() {
    const current = now();
    if (!Number.isFinite(current)) throw new Error("CIRCUIT_BREAKER_CLOCK_INVALID");
    return current;
  }
  function state() {
    const current = readClock();
    if (openedAt === null) return "CLOSED";
    if (current - openedAt < cooldownMs) return "OPEN";
    return probeInFlight ? "HALF_OPEN_PROBE_IN_FLIGHT" : "HALF_OPEN";
  }
  return Object.freeze({
    state,
    canRequest() {
      const current = state();
      if (current === "OPEN" || current === "HALF_OPEN_PROBE_IN_FLIGHT") return false;
      if (current === "HALF_OPEN") {
        probeInFlight = true;
        return true;
      }
      return true;
    },
    recordSuccess() { failures = 0; openedAt = null; probeInFlight = false; },
    recordFailure() {
      const current = readClock();
      failures += 1;
      probeInFlight = false;
      if (failures >= failureThreshold) openedAt = current;
      return state();
    },
    snapshot() { return Object.freeze({ state: state(), failures, openedAt, failureThreshold, cooldownMs }); }
  });
}

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!Array.isArray(items) || !Number.isInteger(concurrency) || concurrency < 1 ||
      typeof mapper !== "function") throw new Error("CONCURRENT_MAP_INPUT_INVALID");
  const results = new Array(items.length);
  let next = 0;
  let stopped = false;
  let hasFailure = false;
  let firstFailure;

  async function worker() {
    while (!stopped) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        if (!hasFailure) {
          hasFailure = true;
          firstFailure = error;
        }
        stopped = true;
        return;
      }
    }
  }

  // Wait for every already-started mapper to settle before propagating failure.
  // This prevents fail-fast Promise.all from returning while sibling work continues.
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (hasFailure) throw firstFailure;
  return results;
}

function safeErrorCode(error, fallback = "UNEXPECTED_ERROR", maxLength = 120) {
  const raw = typeof error?.code === "string" && error.code.trim()
    ? error.code : typeof error?.message === "string" && error.message.trim()
      ? error.message : fallback;
  return raw.replace(/[\r\n\t]+/g, " ").replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bAuthorization\s*:\s*(?!Bearer\s+\[REDACTED\])[^;,\s}]+/gi, "Authorization: [REDACTED]")
    .replace(/(["']?(?:x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password)["']?\s*[:=]\s*["']?)[^"'&,\s}]+/gi, "$1[REDACTED]")
    .slice(0, maxLength);
}

function createRollingMetrics({ maxSamples = 500, maxMetricNames = 200, now = () => Date.now() } = {}) {
  if (!Number.isInteger(maxSamples) || maxSamples < 1 ||
      !Number.isInteger(maxMetricNames) || maxMetricNames < 1 || maxMetricNames > 10_000 ||
      typeof now !== "function") {
    throw new Error("ROLLING_METRICS_OPTIONS_INVALID");
  }
  const counters = new Map();
  const durations = new Map();
  const metricNames = new Set();
  function registerMetricName(name, errorCode) {
    if (typeof name !== "string" || !name.trim()) throw new Error(errorCode);
    if (!metricNames.has(name)) {
      if (metricNames.size >= maxMetricNames) throw new Error("METRIC_CARDINALITY_LIMIT");
      metricNames.add(name);
    }
  }
  function increment(name, amount = 1) {
    if (!Number.isFinite(amount) || amount < 0) throw new Error("METRIC_INCREMENT_INVALID");
    registerMetricName(name, "METRIC_INCREMENT_INVALID");
    if (!counters.has(name) && counters.size >= maxMetrics) {
      throw new Error("METRIC_CARDINALITY_LIMIT");
    }
    const next = (counters.get(name) || 0) + amount;
    if (!Number.isFinite(next)) throw new Error("METRIC_COUNTER_OVERFLOW");
    counters.set(name, next);
  }
  function observe(name, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error("METRIC_OBSERVATION_INVALID");
    registerMetricName(name, "METRIC_OBSERVATION_INVALID");
    if (!durations.has(name) && durations.size >= maxMetrics) {
      throw new Error("METRIC_CARDINALITY_LIMIT");
    }
    const at = now();
    if (!Number.isFinite(at)) throw new Error("METRIC_CLOCK_INVALID");
    const samples = durations.get(name) || [];
    samples.push({ at, value: durationMs });
    if (samples.length > maxSamples) samples.splice(0, samples.length - maxSamples);
    durations.set(name, samples);
  }
  function snapshot() {
    const timing = {};
    for (const [name, samples] of durations) {
      const values = samples.map(sample => sample.value).sort((a, b) => a - b);
      const at = p => values.length ? values[Math.min(values.length - 1, Math.floor((values.length - 1) * p))] : null;
      timing[name] = { count: values.length, minMs: values[0] ?? null,
        p50Ms: at(0.5), p95Ms: at(0.95), maxMs: values.at(-1) ?? null };
    }
    return Object.freeze({ counters: Object.fromEntries(counters), timing });
  }
  return Object.freeze({ increment, observe, snapshot });
}

function createTokenBucketRateLimiter({ capacity = 20, refillPerSecond = 10, now = () => Date.now() } = {}) {
  if (!Number.isFinite(capacity) || capacity <= 0 || capacity > 100_000 ||
      !Number.isFinite(refillPerSecond) || refillPerSecond <= 0 || refillPerSecond > 100_000 ||
      typeof now !== "function") {
    throw new Error("TOKEN_BUCKET_OPTIONS_INVALID");
  }
  let tokens = capacity;
  let lastRefillAt = now();
  if (!Number.isFinite(lastRefillAt)) throw new Error("TOKEN_BUCKET_CLOCK_INVALID");
  function refill() {
    const current = now();
    if (!Number.isFinite(current)) throw new Error("TOKEN_BUCKET_CLOCK_INVALID");
    const elapsedMs = Math.max(0, current - lastRefillAt);
    if (current > lastRefillAt) lastRefillAt = current;
    tokens = Math.min(capacity, tokens + elapsedMs * refillPerSecond / 1000);
  }
  function tryTake(cost = 1) {
    if (!Number.isFinite(cost) || cost <= 0 || cost > capacity) {
      throw new Error("TOKEN_BUCKET_COST_INVALID");
    }
    refill();
    if (tokens + Number.EPSILON < cost) return false;
    tokens = Math.max(0, tokens - cost);
    return true;
  }
  function timeUntilAvailable(cost = 1) {
    if (!Number.isFinite(cost) || cost <= 0 || cost > capacity) {
      throw new Error("TOKEN_BUCKET_COST_INVALID");
    }
    refill();
    return tokens >= cost ? 0 : Math.ceil((cost - tokens) * 1000 / refillPerSecond);
  }
  function reset() {
    const current = now();
    if (!Number.isFinite(current)) throw new Error("TOKEN_BUCKET_CLOCK_INVALID");
    tokens = capacity;
    lastRefillAt = current;
  }
  return Object.freeze({
    tryTake,
    timeUntilAvailable,
    reset,
    snapshot() {
      refill();
      return Object.freeze({ capacity, refillPerSecond, availableTokens: Number(tokens.toFixed(6)),
        lastRefillAt });
    }
  });
}

module.exports = { createBoundedTtlCache, createCircuitBreaker, mapWithConcurrency, safeErrorCode, createRollingMetrics, createTokenBucketRateLimiter };
