"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runCandidatePreflight, createRateLimitedExecutor, buildTradeEconomics } = require("../candidate-preflight");
const { USDC_MINT } = require("../trading-constants");
const bs58 = require("bs58");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const TOKEN = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function dependencies({ rejectRisk = false } = {}) {
  const calls = [];
  const executor = {
    async getOrder(request) {
      calls.push(request);
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: request.inputMint === USDC_MINT ? "1000000" : "19000000",
          requestId: "quote-" + calls.length,
          transaction: null
        }
      };
    }
  };
  return {
    calls,
    executor,
    riskManager: {
      async canOpen() { return rejectRisk ? { ok: false, reason: "DAILY_LOSS_LIMIT" } : { ok: true }; }
    },
    mintSafetyChecker: {
      async checkMint() { return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 }; }
    },
    walletAddress: WALLET,
    minIntervalMs: 0,
    waitImpl: async () => {}
  };
}


test("trade economics estimates break-even and net stop/target outcomes from executable quote proceeds", () => {
  const balanced = buildTradeEconomics({
    tradeSizeUsd: 20,
    estimatedExitValueUsd: 20,
    stopLossPercent: 15,
    takeProfitPercent: 30
  });
  assert.equal(balanced.breakEvenPriceMovePercent, 0);
  assert.equal(balanced.estimatedLossAtHardStopUsd, 3);
  assert.equal(balanced.estimatedProfitAtTakeProfitUsd, 6);
  assert.equal(balanced.netRewardRiskRatio, 2);
  assert.equal(balanced.safe, true);

  const poor = buildTradeEconomics({
    tradeSizeUsd: 20,
    estimatedExitValueUsd: 14,
    stopLossPercent: 15,
    takeProfitPercent: 30
  });
  assert.equal(poor.safe, false);
  assert.ok(poor.netRewardRiskRatio < 1);
});

test("preflights eligible candidates with buy and reverse quotes only", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    candidates: [{ address: TOKEN, symbol: "TEST", score: 88, eligible: true }]
  });

  assert.equal(result.mode, "SWAP_V2_QUOTE_PREFLIGHT");
  assert.equal(result.checked, 1);
  assert.equal(result.results[0].mode, "QUOTE_ONLY", JSON.stringify(result.results[0]));
  assert.equal(result.results[0].execution, "NOT_EXECUTED");
  assert.equal(result.results[0].roundTripLossPercent, 5);
  assert.deepEqual(result.results[0].tradeEconomics, {
    status: "QUOTE_BASED_SCENARIO_ESTIMATE",
    tradeSizeUsd: 20,
    estimatedImmediateExitValueUsd: 19,
    estimatedImmediateRoundTripPnlUsd: -1,
    estimatedImmediateRoundTripPnlPercent: -5,
    breakEvenPriceMovePercent: 5.2632,
    configuredStopLossPercent: 15,
    configuredTakeProfitPercent: 30,
    estimatedNetAtHardStopUsd: -3.85,
    estimatedLossAtHardStopUsd: 3.85,
    estimatedNetAtTakeProfitUsd: 4.7,
    estimatedProfitAtTakeProfitUsd: 4.7,
    netRewardRiskRatio: 1.2208,
    safe: true,
    assumptions: "Scenario values scale the current executable reverse-quote proceeds by the configured stop/target price move. Current route fees and price impact are reflected in the reverse quote; future fees, liquidity, slippage and price movement can differ."
  });
  assert.equal(deps.calls.length, 2);
  assert.equal(deps.calls[0].inputMint, USDC_MINT);
  assert.equal(deps.calls[1].outputMint, USDC_MINT);
});

test("does not request quotes when persistent risk controls reject a candidate", async () => {
  const deps = dependencies({ rejectRisk: true });
  const result = await runCandidatePreflight({
    ...deps,
    candidates: [{ address: TOKEN, symbol: "TEST", eligible: true }]
  });
  assert.equal(result.results[0].mode, "REJECTED");
  assert.match(result.results[0].reason, /DAILY_LOSS_LIMIT/);
  assert.equal(deps.calls.length, 0);
});

test("caps candidate preflight and reports skipped eligible candidates", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    maxCandidates: 1,
    candidates: [
      { address: TOKEN, symbol: "ONE", eligible: true },
      { address: "So11111111111111111111111111111111111111112", symbol: "BAD", eligible: true }
    ]
  });
  assert.equal(result.checked, 1, JSON.stringify(result.results));
  assert.equal(result.skipped, 1);
});

test("returns without API calls when no candidates are eligible", async () => {
  let auditCalled = false;
  const result = await runCandidatePreflight({
    candidates: [{ address: TOKEN, eligible: false }],
    mintSafetyChecker: { async checkMints() { auditCalled = true; } }
  });
  assert.equal(result.checked, 0);
  assert.equal(result.mode, "SWAP_V2_QUOTE_PREFLIGHT");
  assert.equal(auditCalled, false);
});

test("paces concurrent Jupiter requests through a single queue", async () => {
  let clock = 0;
  const times = [];
  const paced = createRateLimitedExecutor({
    async getOrder() { times.push(clock); return {}; }
  }, {
    minIntervalMs: 100,
    now: () => clock,
    waitImpl: async ms => { clock += ms; }
  });
  await Promise.all([paced.getOrder({}), paced.getOrder({}), paced.getOrder({})]);
  assert.deepEqual(times, [0, 100, 200]);
});


test("batch-audits candidates once and blocks all quotes if the batch audit fails", async () => {
  const deps = dependencies();
  let audited = null;
  let mintChecks = 0;
  const checker = {
    async checkMints(mints) { audited = mints; },
    async checkMint() { mintChecks++; return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 }; }
  };
  const result = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: checker,
    candidates: [
      { address: TOKEN, symbol: "TEST", eligible: true },
      { address: "So11111111111111111111111111111111111111112", symbol: "SOL", eligible: true }
    ]
  });
  assert.deepEqual(audited, [TOKEN, "So11111111111111111111111111111111111111112"]);
  assert.equal(mintChecks, 2);
  assert.equal(deps.calls.length, 4);

  const failed = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: {
      async checkMints() { throw new Error("TOKEN_AUDIT_UNAVAILABLE"); },
      async checkMint() { throw new Error("must not run"); }
    },
    candidates: [{ address: TOKEN, symbol: "TEST", eligible: true }]
  });
  assert.equal(failed.results[0].mode, "REJECTED");
  assert.match(failed.results[0].reason, /TOKEN_AUDIT_UNAVAILABLE/);
});


test("continues past unsafe candidates until it finds the requested number of quoteable entries", async () => {
  const deps = dependencies();
  const unsafe = "So11111111111111111111111111111111111111112";
  const checker = {
    async checkMints() {},
    async checkMint(mint) {
      if (mint === TOKEN) throw new Error("TOKEN_2022_UNSUPPORTED_EXTENSION_transferhook");
      return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 };
    }
  };
  const result = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: checker,
    maxCandidates: 1,
    maxAttempts: 2,
    candidates: [
      { address: TOKEN, symbol: "RISKY", eligible: true },
      { address: unsafe, symbol: "SAFE", eligible: true }
    ]
  });
  assert.equal(result.checked, 2);
  assert.equal(result.results[0].mode, "REJECTED");
  assert.equal(result.results[1].mode, "QUOTE_ONLY", JSON.stringify(result.results[1]));
  assert.equal(result.skipped, 0);
});


test("default preflight searches the full 25-candidate window before giving up", async () => {
  const deps = dependencies();
  const candidates = Array.from({ length: 18 }, (_, index) => ({
    address: bs58.encode(Buffer.alloc(32, index + 1)),
    symbol: "CANDIDATE_" + (index + 1),
    eligible: true
  }));
  const lastAddress = candidates.at(-1).address;
  const checker = {
    async checkMints() {},
    async checkMint(mint) {
      if (mint !== lastAddress) throw new Error("TOKEN_AUDIT_REJECTED");
      return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 };
    }
  };
  const result = await runCandidatePreflight({
    ...deps,
    maxCandidates: 1,
    mintSafetyChecker: checker,
    candidates
  });
  assert.equal(result.checked, 18);
  assert.equal(result.results.filter(item => item.mode === "REJECTED").length, 17);
  assert.equal(result.results.at(-1).mode, "QUOTE_ONLY");
  assert.equal(result.skipped, 0);
});

test("rejects preflight attempt caps outside the safe range", async () => {
  const deps = dependencies();
  await assert.rejects(runCandidatePreflight({
    ...deps,
    maxCandidates: 2,
    maxAttempts: 1,
    candidates: [{ address: TOKEN, eligible: true }]
  }), /MAX_PREFLIGHT_ATTEMPTS/);
});


test("blocks overheated entries before requesting token audits or quotes", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    candidates: [{
      address: TOKEN, symbol: "SPIKE", eligible: true,
      priceChanges: { fiveMinutes: 15, oneHour: 8 }
    }]
  });
  assert.equal(result.results[0].mode, "REJECTED");
  assert.match(result.results[0].reason, /ENTRY_SPIKE_5M/);
  assert.equal(deps.calls.length, 0);
});

test("blocks excessive holder concentration before any live quote", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: {
      async checkMints() {},
      async checkMint() {
        return { safeForPreflight: true, lpLockedPct: 85, decimals: 6, topHoldersPercentage: 75 };
      }
    },
    candidates: [{ address: TOKEN, symbol: "WHALE", eligible: true }]
  });
  assert.equal(result.results[0].mode, "REJECTED");
  assert.match(result.results[0].reason, /TOP_HOLDER_CONCENTRATION/);
  assert.equal(deps.calls.length, 0);
});


test("deduplicates repeated mint candidates before audits and quotes", async () => {
  const deps = dependencies();
  let auditCalls = 0;
  const checker = {
    async checkMints(mints) { auditCalls++; assert.deepEqual(mints, [TOKEN]); },
    async checkMint() { return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 }; }
  };
  const result = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: checker,
    candidates: [
      { address: TOKEN, symbol: "FIRST", eligible: true, score: 90 },
      { address: TOKEN, symbol: "DUPLICATE", eligible: true, score: 80 }
    ]
  });
  assert.equal(result.checked, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.results[0].symbol, "FIRST");
  assert.equal(result.results[0].mode, "QUOTE_ONLY", JSON.stringify(result.results[0]));
  assert.equal(auditCalls, 1);
  assert.equal(deps.calls.length, 2);
});

test("rate-limited executor validates pacing dependencies and bounds", () => {
  const executor = { async getOrder() { return {}; } };
  assert.throws(() => createRateLimitedExecutor(executor, { minIntervalMs: -1 }), /OPTIONS_INVALID/);
  assert.throws(() => createRateLimitedExecutor(executor, { minIntervalMs: 60_001 }), /OPTIONS_INVALID/);
  assert.throws(() => createRateLimitedExecutor(executor, { waitImpl: null }), /OPTIONS_INVALID/);
  assert.throws(() => createRateLimitedExecutor(executor, { now: null }), /OPTIONS_INVALID/);
});

test("rate-limited executor rejects a non-finite injected clock before issuing a quote", async () => {
  let calls = 0;
  const paced = createRateLimitedExecutor({ async getOrder() { calls++; return {}; } }, {
    now: () => NaN, minIntervalMs: 0
  });
  await assert.rejects(paced.getOrder({}), /CLOCK_INVALID/);
  assert.equal(calls, 0);
});


test("candidate preflight redacts provider URLs from audit failure diagnostics", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    mintSafetyChecker: {
      async checkMints() { throw new Error("audit failed https://provider.example.test/check"); },
      async checkMint() { throw new Error("must not run"); }
    },
    candidates: [{ address: TOKEN, symbol: "SAFE", eligible: true }]
  });
  assert.doesNotMatch(result.results[0].reason, /provider\.example\.test/);
  assert.match(result.results[0].reason, /\[URL\]/);
});


test("rate-limited executor rejects backwards clocks instead of bypassing quote pacing", async () => {
  let clock = 1_000, calls = 0;
  const paced = createRateLimitedExecutor({ async getOrder() { calls++; return {}; } }, {
    minIntervalMs: 100, now: () => clock, waitImpl: async ms => { clock += ms; }
  });
  await paced.getOrder({});
  clock = 999;
  await assert.rejects(paced.getOrder({}), /CLOCK_MOVED_BACKWARDS/);
  assert.equal(calls, 1);
});

test("rate-limited executor fails closed when injected wait does not advance the clock", async () => {
  let clock = 1_000, calls = 0;
  const paced = createRateLimitedExecutor({ async getOrder() { calls++; return {}; } }, {
    minIntervalMs: 100, now: () => clock, waitImpl: async () => {}
  });
  await paced.getOrder({});
  await assert.rejects(paced.getOrder({}), /WAIT_INCOMPLETE/);
  assert.equal(calls, 1);
});
