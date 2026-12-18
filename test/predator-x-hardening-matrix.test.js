"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBoundedTtlCache,
  createCircuitBreaker,
  mapWithConcurrency,
  safeErrorCode,
  createRollingMetrics,
  createTokenBucketRateLimiter
} = require("../runtime-hardening");
const { createRealtimeMarketEngine } = require("../realtime-market-engine");

const invalidNumeric = [
  0, -1, -2, -0.5, 0.5, 1.5, NaN, Infinity, -Infinity,
  null, true, false, "", "0", "1", "NaN", "Infinity",
  {}, [], Symbol("invalid"), 1n, new Number(1),
  new Date(), () => 1, [1], { valueOf: () => 1 }
];

for (const [index, value] of invalidNumeric.entries()) {
  test("hardening matrix: cache rejects invalid maxEntries #" + (index + 1), () => {
    assert.throws(() => createBoundedTtlCache({ maxEntries: value }), /BOUNDED_CACHE_OPTIONS_INVALID/);
  });
}

const invalidPositiveFinite = [
  0, -1, -2, -0.5, NaN, Infinity, -Infinity, null, true, false,
  "", "0", "1", "NaN", "Infinity", {}, [], Symbol("positive"),
  1n, new Number(1), new Date(), () => 1, [1], { valueOf: () => 1 }, " "
];

const invalidTtl = [
  -1, -0.1, NaN, Infinity, -Infinity, null, true, false,
  "", "0", "1", "NaN", "Infinity", {}, [], Symbol("ttl"),
  1n, 0n, new Number(1), new Date(), () => 0, [-1],
  { valueOf: () => 0 }, { toString: () => "0" }, "  ", "false"
];

for (const [index, value] of invalidTtl.entries()) {
  test("hardening matrix: cache rejects invalid ttlMs #" + (index + 1), () => {
    assert.throws(() => createBoundedTtlCache({ ttlMs: value }), /BOUNDED_CACHE_OPTIONS_INVALID/);
  });
}

for (const [index, value] of invalidNumeric.entries()) {
  test("hardening matrix: circuit breaker rejects invalid failureThreshold #" + (index + 1), () => {
    assert.throws(() => createCircuitBreaker({ failureThreshold: value }), /CIRCUIT_BREAKER_OPTIONS_INVALID/);
  });
}

const invalidCooldown = [
  0, -1, -0.1, 0.1, 0.5, 0.99, NaN, Infinity, -Infinity,
  null, true, false, "", "0", "1", "NaN", {}, [], Symbol("cooldown"),
  0n, 1n, new Number(1), new Date(), () => 1, [100]
];

for (const [index, value] of invalidCooldown.entries()) {
  test("hardening matrix: circuit breaker rejects invalid cooldownMs #" + (index + 1), () => {
    assert.throws(() => createCircuitBreaker({ cooldownMs: value }), /CIRCUIT_BREAKER_OPTIONS_INVALID/);
  });
}

for (const [index, value] of invalidPositiveFinite.entries()) {
  test("hardening matrix: token bucket rejects invalid capacity #" + (index + 1), () => {
    assert.throws(() => createTokenBucketRateLimiter({ capacity: value }), /TOKEN_BUCKET_OPTIONS_INVALID/);
  });
}

for (const [index, value] of invalidPositiveFinite.entries()) {
  test("hardening matrix: token bucket rejects invalid refill rate #" + (index + 1), () => {
    assert.throws(() => createTokenBucketRateLimiter({ refillPerSecond: value }), /TOKEN_BUCKET_OPTIONS_INVALID/);
  });
}

const invalidCosts = [
  0, -1, -0.1, NaN, Infinity, -Infinity, 6, 10, 100,
  null, true, false, "", "1", "NaN", {}, [], Symbol("cost"),
  1n, new Number(1), new Date(), () => 1, [1], { valueOf: () => 1 }, "  "
];

for (const [index, value] of invalidCosts.entries()) {
  test("hardening matrix: token bucket rejects invalid request cost #" + (index + 1), () => {
    const limiter = createTokenBucketRateLimiter({ capacity: 5 });
    assert.throws(() => limiter.tryTake(value), /TOKEN_BUCKET_COST_INVALID/);
  });
}

const invalidMapInputs = [
  [null, 1, async value => value], [{}, 1, async value => value],
  ["not-an-array", 1, async value => value], [new Set(), 1, async value => value],
  [1, 1, async value => value], [[], 0, async value => value],
  [[], -1, async value => value], [[], 0.5, async value => value],
  [[], NaN, async value => value], [[], Infinity, async value => value],
  [[], null, async value => value], [[], true, async value => value],
  [[], "1", async value => value], [[], {}, async value => value],
  [[], [], async value => value], [[], 1n, async value => value],
  [[], 1, null], [[], 1, undefined], [[], 1, "mapper"],
  [[], 1, 0], [[], 1, false], [[], 1, {}], [[], 1, []],
  [[], 1, Symbol("mapper")], [[], 1, new Number(1)]
];

for (const [index, args] of invalidMapInputs.entries()) {
  test("hardening matrix: concurrent mapper rejects malformed input #" + (index + 1), async () => {
    await assert.rejects(mapWithConcurrency(...args), /CONCURRENT_MAP_INPUT_INVALID/);
  });
}

const invalidMetricNames = [
  null, undefined, "", " ", "\n", "\t", 0, 1, NaN, Infinity,
  true, false, {}, [], Symbol("metric"), 1n, new String("metric"),
  new Number(1), new Date(), () => "metric", ["metric"],
  { toString: () => "metric" }, "\r", " \n ", " \t "
];

for (const [index, name] of invalidMetricNames.entries()) {
  test("hardening matrix: metrics reject invalid counter names #" + (index + 1), () => {
    const metrics = createRollingMetrics();
    assert.throws(() => metrics.increment(name), /METRIC_INCREMENT_INVALID/);
  });
}

const invalidMetricAmounts = [
  -1, -0.1, NaN, Infinity, -Infinity, null, true, false,
  "", "1", "NaN", {}, [], Symbol("amount"), 1n,
  new Number(1), new Date(), () => 1, [1],
  { valueOf: () => 1 }, " ", "Infinity", "0x10", -Number.MAX_VALUE, -Number.MIN_VALUE
];

for (const [index, amount] of invalidMetricAmounts.entries()) {
  test("hardening matrix: metrics reject invalid counter amounts #" + (index + 1), () => {
    const metrics = createRollingMetrics();
    assert.throws(() => metrics.increment("counter", amount), /METRIC_INCREMENT_INVALID/);
  });
}

const invalidObservations = [
  -1, -0.1, NaN, Infinity, -Infinity, null, true, false,
  "", "1", "NaN", {}, [], Symbol("duration"), 1n,
  new Number(1), new Date(), () => 1, [1],
  { valueOf: () => 1 }, " ", "Infinity", "0x10", -Number.MAX_VALUE, -Number.MIN_VALUE
];

for (const [index, duration] of invalidObservations.entries()) {
  test("hardening matrix: metrics reject invalid duration observations #" + (index + 1), () => {
    const metrics = createRollingMetrics();
    assert.throws(() => metrics.observe("duration", duration), /METRIC_OBSERVATION_INVALID/);
  });
}

const FIXED_NOW = 1_800_000_000_000;
const baseTrade = {
  mint: "MATRIX_MINT",
  signature: "matrix-signature",
  side: "BUY",
  priceUsd: 1,
  volumeUsd: 10,
  liquidityUsd: 20_000,
  timestamp: FIXED_NOW
};
const invalidTrades = [
  null, { mint: null }, { mint: "" }, { mint: 1 }, { mint: "M".repeat(65) },
  { signature: "" }, { signature: 1 }, { signature: "S".repeat(129) },
  { side: "buy" }, { side: null }, { priceUsd: 0 }, { priceUsd: -1 },
  { priceUsd: NaN }, { priceUsd: Infinity }, { volumeUsd: 0 },
  { volumeUsd: -1 }, { volumeUsd: NaN }, { volumeUsd: Infinity },
  { volumeUsd: Number.MAX_SAFE_INTEGER + 1 }, { liquidityUsd: -1 },
  { liquidityUsd: NaN }, { liquidityUsd: Infinity }, { timestamp: 0 },
  { timestamp: FIXED_NOW - 120_001 }, { timestamp: FIXED_NOW + 30_001 }
];

for (const [index, patch] of invalidTrades.entries()) {
  test("hardening matrix: realtime engine rejects invalid trade event #" + (index + 1), () => {
    const engine = createRealtimeMarketEngine({ now: () => FIXED_NOW });
    const event = patch === null ? null : { ...baseTrade, ...patch };
    const result = engine.ingestTrade(event);
    assert.equal(result.accepted, false);
    assert.equal(engine.health().marketCount, 0);
  });
}

const invalidEngineSettings = [
  { minLiquidityUsd: 0 }, { minLiquidityUsd: -1 },
  { minTradesPerMinute: 0 }, { minTradesPerMinute: 1.5 },
  { minTradesPerMinute: 1_001 }, { minBuyRatio: 0.5 },
  { minBuyRatio: 1.01 }, { minVolumeWeightedBuyRatio: 0.5 },
  { minVolumeWeightedBuyRatio: 1.01 }, { minAccumulationVolumeUsd: 0 },
  { minOneMinuteMovePercent: 0 }, { minOneMinuteMovePercent: 5 },
  { maxOneMinuteMovePercent: 0.35 }, { candleRetention: 4 },
  { candleRetention: 10_001 }, { candleRetention: 5.5 },
  { maxMarkets: 0 }, { maxMarkets: 10_001 },
  { maxMarkets: 1.5 }, { maxSeenEvents: 0 },
  { maxSeenEvents: 100_001 }, { maxEventAgeMs: 0 },
  { maxEventAgeMs: 3_600_001 }, { maxFutureSkewMs: -1 },
  { maxFutureSkewMs: 300_001 }, { now: null }, { maxFiveMinuteMovePercent: NaN }
];

for (const [index, options] of invalidEngineSettings.entries()) {
  test("hardening matrix: realtime engine rejects unsafe settings #" + (index + 1), () => {
    assert.throws(() => createRealtimeMarketEngine(options), /REALTIME_ENGINE_/);
  });
}

const credentialSamples = Array.from({ length: 25 }, (_, index) => {
  const marker = "FAKE_TEST_CREDENTIAL_" + index;
  const variants = [
    "https://provider.example.test/path?api_key=" + marker,
    "x-api-key=" + marker,
    "Authorization: Bearer " + marker,
    "Bearer " + marker,
    "password=" + marker
  ];
  return { marker, raw: variants[index % variants.length] };
});

for (const [index, sample] of credentialSamples.entries()) {
  test("hardening matrix: diagnostics redact credential-shaped data #" + (index + 1), () => {
    const result = safeErrorCode(new Error(sample.raw), "SAFE_FALLBACK");
    assert.doesNotMatch(result, new RegExp(sample.marker));
    assert.match(result, /\[URL\]|\[REDACTED\]/);
  });
}


test("concurrent mapper stops scheduling new work after first failure and drains in-flight work", async () => {
  const started = [];
  let releaseInFlight;
  const inFlight = new Promise(resolve => { releaseInFlight = resolve; });
  const failure = new Error("MAPPER_FAILED");
  const operation = mapWithConcurrency([0, 1, 2, 3, 4], 2, async value => {
    started.push(value);
    if (value === 0) throw failure;
    if (value === 1) await inFlight;
    return value;
  });

  await Promise.resolve();
  assert.deepEqual(started, [0, 1]);
  releaseInFlight();
  await assert.rejects(operation, error => error === failure);
  assert.deepEqual(started, [0, 1]);
});

test("concurrent mapper preserves even a falsy thrown value", async () => {
  await assert.rejects(
    mapWithConcurrency([1, 2], 1, async () => { throw undefined; }),
    error => error === undefined
  );
});


test("rolling metrics enforce a shared cardinality limit across counters and timings", () => {
  const metrics = createRollingMetrics({ maxMetricNames: 2 });
  metrics.increment("scan.accepted");
  metrics.observe("quote.latency", 12);
  assert.throws(() => metrics.increment("mint." + "A".repeat(44)), /METRIC_CARDINALITY_LIMIT/);
  assert.throws(() => metrics.observe("provider." + "B".repeat(40), 5), /METRIC_CARDINALITY_LIMIT/);
  assert.deepEqual(Object.keys(metrics.snapshot().counters), ["scan.accepted"]);
  assert.deepEqual(Object.keys(metrics.snapshot().timing), ["quote.latency"]);
});

test("rolling metrics permit reuse of registered names at the cardinality limit", () => {
  const metrics = createRollingMetrics({ maxMetricNames: 1 });
  metrics.increment("scan.accepted");
  metrics.increment("scan.accepted", 2);
  metrics.observe("scan.accepted", 4);
  assert.equal(metrics.snapshot().counters["scan.accepted"], 3);
  assert.equal(metrics.snapshot().timing["scan.accepted"].count, 1);
});


test("rolling metrics count and observe normally while enforcing configured name cap", () => {
  const metrics = createRollingMetrics({ maxMetricNames: 2 });
  metrics.increment("trade.accepted");
  metrics.observe("provider.latency", 25);
  assert.equal(metrics.snapshot().counters["trade.accepted"], 1);
  assert.equal(metrics.snapshot().timing["provider.latency"].count, 1);
  assert.throws(() => metrics.increment("unbounded.mint.label"), /METRIC_CARDINALITY_LIMIT/);
});
