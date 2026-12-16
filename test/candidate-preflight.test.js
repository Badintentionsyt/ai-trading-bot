"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runCandidatePreflight, createRateLimitedExecutor } = require("../candidate-preflight");
const { USDC_MINT } = require("../jupiter-trigger-otoco");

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
      async checkMint() { return { safeForPreflight: true, decimals: 6 }; }
    },
    walletAddress: WALLET,
    minIntervalMs: 0,
    waitImpl: async () => {}
  };
}

test("preflights eligible candidates with buy and reverse quotes only", async () => {
  const deps = dependencies();
  const result = await runCandidatePreflight({
    ...deps,
    candidates: [{ address: TOKEN, symbol: "TEST", score: 88, eligible: true }]
  });

  assert.equal(result.mode, "OTOCO_QUOTE_ONLY_PREFLIGHT");
  assert.equal(result.checked, 1);
  assert.equal(result.results[0].mode, "QUOTE_ONLY", JSON.stringify(result.results[0]));
  assert.equal(result.results[0].execution, "NOT_EXECUTED");
  assert.equal(result.results[0].roundTripLossPercent, 5);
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
  assert.equal(result.mode, "OTOCO_QUOTE_ONLY_PREFLIGHT");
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
    async checkMint() { mintChecks++; return { safeForPreflight: true, decimals: 6 }; }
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
      return { safeForPreflight: true, decimals: 6 };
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

test("rejects preflight attempt caps outside the safe range", async () => {
  const deps = dependencies();
  await assert.rejects(runCandidatePreflight({
    ...deps,
    maxCandidates: 2,
    maxAttempts: 1,
    candidates: [{ address: TOKEN, eligible: true }]
  }), /MAX_PREFLIGHT_ATTEMPTS/);
});


test("attaches a plan-only OTOCO entry and TP/SL levels when explicit settings exist", async () => {
  const deps = dependencies();
  const env = {
    PREDATOR_X_ENTRY_PULLBACK_PERCENT: "2",
    PREDATOR_X_PARENT_SLIPPAGE_BPS: "100",
    PREDATOR_X_TP_SLIPPAGE_BPS: "150",
    PREDATOR_X_SL_SLIPPAGE_BPS: "200"
  };
  const result = await runCandidatePreflight({
    ...deps,
    env,
    candidates: [{ address: TOKEN, symbol: "TEST", price: 0.1, score: 88, eligible: true }]
  });
  assert.equal(result.results[0].otocoPlan.status, "PLAN_ONLY_READY");
  assert.equal(result.results[0].otocoPlan.triggerPriceUsd, 0.098);
  assert.equal(result.results[0].otocoPlan.takeProfitPriceUsd, 0.1274);
  assert.equal(result.results[0].otocoPlan.stopLossPriceUsd, 0.0833);
  assert.equal(result.results[0].execution, "NOT_EXECUTED");
});
