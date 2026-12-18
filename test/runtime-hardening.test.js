"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBoundedTtlCache, createCircuitBreaker, mapWithConcurrency,
  safeErrorCode, createRollingMetrics, createTokenBucketRateLimiter
} = require("../runtime-hardening");

test("bounded cache expires values at the TTL boundary", () => {
  let now = 100;
  const cache = createBoundedTtlCache({ ttlMs: 10, now: () => now });
  cache.set("mint", 7);
  assert.equal(cache.get("mint"), 7);
  now = 110;
  assert.equal(cache.get("mint"), undefined);
});
test("bounded cache evicts least recently used entries", () => {
  const cache = createBoundedTtlCache({ maxEntries: 2 });
  cache.set("a", 1); cache.set("b", 2); cache.get("a"); cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
});
test("bounded cache validates configuration and keys", () => {
  assert.throws(() => createBoundedTtlCache({ maxEntries: 0 }), /OPTIONS_INVALID/);
  const cache = createBoundedTtlCache();
  assert.throws(() => cache.set("", 1), /KEY_INVALID/);
});
test("bounded cache supports delete, clear and snapshots", () => {
  const cache = createBoundedTtlCache({ maxEntries: 3 });
  cache.set("x", 1); assert.equal(cache.delete("x"), true);
  cache.set("y", 2); cache.clear();
  assert.deepEqual(cache.snapshot().size, 0);
});
test("cache TTL zero never serves a stored value", () => {
  const cache = createBoundedTtlCache({ ttlMs: 0 });
  cache.set("x", 1); assert.equal(cache.get("x"), undefined);
});
test("cache prunes expired records before reporting size", () => {
  let now = 0; const cache = createBoundedTtlCache({ ttlMs: 2, now: () => now });
  cache.set("a", 1); now = 3; assert.equal(cache.size, 0);
});
test("circuit breaker opens after configured failures", () => {
  const breaker = createCircuitBreaker({ failureThreshold: 2 });
  breaker.recordFailure(); assert.equal(breaker.state(), "CLOSED");
  breaker.recordFailure(); assert.equal(breaker.state(), "OPEN");
  assert.equal(breaker.canRequest(), false);
});
test("circuit breaker allows one half-open probe after cooldown", () => {
  let now = 0; const breaker = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 5, now: () => now });
  breaker.recordFailure(); now = 5;
  assert.equal(breaker.canRequest(), true);
  assert.equal(breaker.state(), "HALF_OPEN_PROBE_IN_FLIGHT");
  assert.equal(breaker.canRequest(), false);
});
test("circuit breaker success resets failure history", () => {
  const breaker = createCircuitBreaker({ failureThreshold: 2 });
  breaker.recordFailure(); breaker.recordSuccess();
  assert.equal(breaker.snapshot().failures, 0);
  assert.equal(breaker.state(), "CLOSED");
});
test("circuit breaker probe failure reopens the circuit", () => {
  let now = 0; const breaker = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 5, now: () => now });
  breaker.recordFailure(); now = 5; breaker.canRequest(); breaker.recordFailure();
  assert.equal(breaker.state(), "OPEN");
});
test("circuit breaker validates options", () => {
  assert.throws(() => createCircuitBreaker({ failureThreshold: 0 }), /OPTIONS_INVALID/);
});
test("concurrent mapper preserves input order", async () => {
  const values = await mapWithConcurrency([3, 2, 1], 3, async n => {
    await new Promise(resolve => setTimeout(resolve, n));
    return n * 2;
  });
  assert.deepEqual(values, [6, 4, 2]);
});
test("concurrent mapper never exceeds the concurrency limit", async () => {
  let active = 0, maximum = 0;
  await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), 3, async () => {
    active++; maximum = Math.max(maximum, active);
    await Promise.resolve(); active--;
  });
  assert.equal(maximum, 3);
});
test("concurrent mapper handles empty input", async () => {
  assert.deepEqual(await mapWithConcurrency([], 4, async x => x), []);
});
test("concurrent mapper validates arguments", async () => {
  await assert.rejects(mapWithConcurrency({}, 2, async x => x), /INPUT_INVALID/);
  await assert.rejects(mapWithConcurrency([1], 0, async x => x), /INPUT_INVALID/);
});
test("concurrent mapper propagates mapper failures", async () => {
  await assert.rejects(mapWithConcurrency([1, 2], 1, async n => {
    if (n === 2) throw new Error("EXPECTED_FAILURE");
    return n;
  }), /EXPECTED_FAILURE/);
});
test("safe error formatter redacts credentials and URLs", () => {
  const value = safeErrorCode(new Error("https://host/path?api_key=abc token=xyz"));
  assert.match(value, /\[URL\]/);
  assert.doesNotMatch(value, /abc|xyz/);
});
test("safe error formatter bounds output and removes line breaks", () => {
  const value = safeErrorCode(new Error("x\n".repeat(200)), "FAIL", 30);
  assert.equal(value.length, 30);
  assert.doesNotMatch(value, /\n/);
});
test("safe error formatter uses stable fallback", () => {
  assert.equal(safeErrorCode(null), "UNEXPECTED_ERROR");
});
test("safe error formatter prefers explicit error codes", () => {
  assert.equal(safeErrorCode({ code: "HTTP_429", message: "other" }), "HTTP_429");
});
test("rolling metrics accumulate named counters", () => {
  const metrics = createRollingMetrics();
  metrics.increment("accepted", 2); metrics.increment("accepted");
  assert.equal(metrics.snapshot().counters.accepted, 3);
});
test("rolling metrics computes percentile timing summaries", () => {
  const metrics = createRollingMetrics({ maxSamples: 10 });
  [10, 20, 30, 40, 50].forEach(n => metrics.observe("request", n));
  const timing = metrics.snapshot().timing.request;
  assert.equal(timing.count, 5); assert.equal(timing.minMs, 10);
  assert.equal(timing.p50Ms, 30); assert.equal(timing.p95Ms, 40);
});
test("rolling metrics caps retained timing samples", () => {
  const metrics = createRollingMetrics({ maxSamples: 2 });
  [1, 2, 3].forEach(n => metrics.observe("request", n));
  assert.equal(metrics.snapshot().timing.request.count, 2);
  assert.equal(metrics.snapshot().timing.request.minMs, 2);
});
test("rolling metrics validates samples", () => {
  const metrics = createRollingMetrics();
  assert.throws(() => metrics.increment("", 1), /INCREMENT_INVALID/);
  assert.throws(() => metrics.observe("x", -1), /OBSERVATION_INVALID/);
});
test("rolling metrics supports deterministic clock timestamps", () => {
  let now = 123; const metrics = createRollingMetrics({ now: () => now });
  metrics.observe("x", 2); now = 456; metrics.observe("x", 3);
  assert.equal(metrics.snapshot().timing.x.count, 2);
});


test("token bucket starts full and consumes exact request costs", () => {
  const limiter = createTokenBucketRateLimiter({ capacity: 3, refillPerSecond: 1, now: () => 0 });
  assert.equal(limiter.tryTake(), true);
  assert.equal(limiter.tryTake(2), true);
  assert.equal(limiter.tryTake(), false);
  assert.equal(limiter.snapshot().availableTokens, 0);
});

test("token bucket refills continuously at the configured rate", () => {
  let now = 0;
  const limiter = createTokenBucketRateLimiter({ capacity: 2, refillPerSecond: 2, now: () => now });
  assert.equal(limiter.tryTake(2), true);
  now = 250;
  assert.equal(limiter.tryTake(0.5), true);
  assert.equal(limiter.snapshot().availableTokens, 0);
});

test("token bucket caps refill at capacity", () => {
  let now = 0;
  const limiter = createTokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1, now: () => now });
  now = 60_000;
  assert.equal(limiter.snapshot().availableTokens, 2);
});

test("token bucket does not mint tokens when the clock moves backwards", () => {
  let now = 1000;
  const limiter = createTokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1, now: () => now });
  limiter.tryTake(2);
  now = 500;
  assert.equal(limiter.tryTake(), false);
  now = 1500;
  assert.equal(limiter.tryTake(0.5), true);
});

test("token bucket reports wait time without consuming a token", () => {
  let now = 0;
  const limiter = createTokenBucketRateLimiter({ capacity: 1, refillPerSecond: 2, now: () => now });
  limiter.tryTake();
  assert.equal(limiter.timeUntilAvailable(), 500);
  assert.equal(limiter.snapshot().availableTokens, 0);
  now = 500;
  assert.equal(limiter.timeUntilAvailable(), 0);
});

test("token bucket reset restores full capacity", () => {
  const limiter = createTokenBucketRateLimiter({ capacity: 2, now: () => 0 });
  limiter.tryTake(2);
  limiter.reset();
  assert.equal(limiter.snapshot().availableTokens, 2);
});

test("token bucket rejects invalid options and costs", () => {
  assert.throws(() => createTokenBucketRateLimiter({ capacity: 0 }), /OPTIONS_INVALID/);
  assert.throws(() => createTokenBucketRateLimiter({ refillPerSecond: -1 }), /OPTIONS_INVALID/);
  const limiter = createTokenBucketRateLimiter();
  assert.throws(() => limiter.tryTake(0), /COST_INVALID/);
  assert.throws(() => limiter.tryTake(21), /COST_INVALID/);
  assert.throws(() => limiter.timeUntilAvailable(NaN), /COST_INVALID/);
});

test("token bucket never exceeds its configured capacity after repeated refills", () => {
  let now = 0;
  const limiter = createTokenBucketRateLimiter({ capacity: 4, refillPerSecond: 3, now: () => now });
  for (let i = 0; i < 100; i++) { now += 1000; limiter.tryTake(); }
  assert.ok(limiter.snapshot().availableTokens <= 4);
});

test("token bucket rejects a non-finite initial clock during construction", () => {
  assert.throws(() => createTokenBucketRateLimiter({ now: () => NaN }), /CLOCK_INVALID/);
});


test("bounded cache has checks TTL without confusing cached null with a miss", () => {
  let now = 0;
  const cache = createBoundedTtlCache({ ttlMs: 10, now: () => now });
  cache.set("null-value", null);
  assert.equal(cache.has("null-value"), true);
  assert.equal(cache.get("null-value"), null);
  now = 10;
  assert.equal(cache.has("null-value"), false);
});


test("safe error formatter redacts bearer headers and JSON-style credentials", () => {
  const value = safeErrorCode(new Error(
    'Authorization: Bearer abc.def.ghi; x-api-key: key-123 access_token="refresh-secret"'
  ));
  assert.doesNotMatch(value, /abc\.def\.ghi|key-123|refresh-secret/);
  assert.match(value, /Bearer \[REDACTED\]/);
  assert.match(value, /x-api-key: \[REDACTED\]/);
});


test("token bucket rejects invalid initial clock rather than becoming unmetered", () => {
  assert.throws(() => createTokenBucketRateLimiter({ now: () => NaN }), /CLOCK_INVALID/);
});

test("token bucket reset validates the clock before refilling its allowance", () => {
  let now = 0;
  const limiter = createTokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1, now: () => now });
  assert.equal(limiter.tryTake(), true);
  now = NaN;
  assert.throws(() => limiter.reset(), /CLOCK_INVALID/);
  assert.throws(() => limiter.tryTake(), /CLOCK_INVALID/);
  now = 1000;
  assert.equal(limiter.tryTake(), true);
});


test("circuit breaker fails closed when its clock is invalid", () => {
  let now = 0;
  const breaker = createCircuitBreaker({ failureThreshold: 1, now: () => now });
  breaker.recordFailure();
  now = NaN;
  assert.throws(() => breaker.state(), /CLOCK_INVALID/);
  assert.throws(() => breaker.canRequest(), /CLOCK_INVALID/);
});


test("bounded cache refuses invalid clocks so token audit entries cannot become immortal", () => {
  let now = 0;
  const cache = createBoundedTtlCache({ ttlMs: 100, now: () => now });
  cache.set("mint", "audit");
  now = NaN;
  assert.throws(() => cache.get("mint"), /CLOCK_INVALID/);
  assert.throws(() => cache.set("other", "value"), /CLOCK_INVALID/);
  now = 101;
  assert.equal(cache.get("mint"), undefined);
});


test("rolling metrics reject invalid clocks and counter overflow", () => {
  let now = 0;
  const metrics = createRollingMetrics({ now: () => now });
  metrics.increment("count", Number.MAX_VALUE);
  assert.throws(() => metrics.increment("count", Number.MAX_VALUE), /COUNTER_OVERFLOW/);
  now = NaN;
  assert.throws(() => metrics.observe("latency", 10), /CLOCK_INVALID/);
});


test("closed circuit breaker also blocks requests when its clock becomes invalid", () => {
  let now = 0;
  const breaker = createCircuitBreaker({ now: () => now });
  now = NaN;
  assert.throws(() => breaker.canRequest(), /CLOCK_INVALID/);
  assert.throws(() => breaker.recordFailure(), /CLOCK_INVALID/);
});


test("runtime hardening primitives cap configured resource ceilings", () => {
  assert.throws(() => createBoundedTtlCache({ maxEntries: 100_001 }), /BOUNDED_CACHE_OPTIONS_INVALID/);
  assert.throws(() => createBoundedTtlCache({ ttlMs: 30 * 24 * 60 * 60 * 1000 + 1 }), /BOUNDED_CACHE_OPTIONS_INVALID/);
  assert.throws(() => createCircuitBreaker({ failureThreshold: 1_001 }), /CIRCUIT_BREAKER_OPTIONS_INVALID/);
  assert.throws(() => createCircuitBreaker({ cooldownMs: 24 * 60 * 60 * 1000 + 1 }), /CIRCUIT_BREAKER_OPTIONS_INVALID/);
  assert.throws(() => createRollingMetrics({ maxSamples: 10_001 }), /ROLLING_METRICS_OPTIONS_INVALID/);
  assert.throws(() => createRollingMetrics({ maxMetricNames: 0 }), /ROLLING_METRICS_OPTIONS_INVALID/);
  assert.throws(() => createTokenBucketRateLimiter({ capacity: 100_001 }), /TOKEN_BUCKET_OPTIONS_INVALID/);
  assert.throws(() => createTokenBucketRateLimiter({ refillPerSecond: 100_001 }), /TOKEN_BUCKET_OPTIONS_INVALID/);
});

test("rolling metrics enforce bounded counter and timing-name cardinality", () => {
  const metrics = createRollingMetrics({ maxMetricNames: 2 });
  metrics.increment("one");
  metrics.observe("timing-one", 1);
  metrics.increment("two");
  metrics.observe("timing-two", 2);
  assert.throws(() => metrics.increment("three"), /METRIC_CARDINALITY_LIMIT/);
  assert.throws(() => metrics.observe("timing-three", 3), /METRIC_CARDINALITY_LIMIT/);
});
