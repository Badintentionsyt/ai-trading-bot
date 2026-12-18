"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { executeLiveSwapCandidates, USDC_RAW, getBudgetSafeBuyOrder } = require("../swap-v2-live-trading");
const { USDC_MINT } = require("../trading-constants");
const { LIVE_CONFIRMATION } = require("../jupiter-executor");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const env = { PREDATOR_X_LIVE_TRADING_ENABLED: "true", PREDATOR_X_LIVE_CONFIRMATION: LIVE_CONFIRMATION };

function setup({ executeError } = {}) {
  const calls = [];
  const state = { reserved: [], unknown: [], released: [], opened: [] };
  const riskManager = {
    async getPositions() { return []; },
    async reservePendingEntry(value) { state.reserved.push(value); return { ...value, status: "RESERVED", idempotent: false }; },
    async markPendingEntryUnknown(id, orderId) {
      const existing = state.unknown.find(item => item.id === id);
      if (existing) {
        if (orderId) existing.orderId = orderId;
      } else {
        state.unknown.push({ id, orderId });
      }
    },
    async releasePendingEntry(value) {
      state.released.push(value);
      state.unknown = state.unknown.filter(item => item.id !== value.intentId);
    },
    async recordOpen(value) {
      state.opened.push(value);
      state.unknown = state.unknown.filter(item => item.id !== value.intentId);
    }
  };
  const executor = {
    async getOrder(request) {
      calls.push({ method: "order", request });
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: "200000000",
          transaction: "base64-swap-v2-transaction",
          requestId: "swap-request-1"
        },
        telemetry: {
          requestType: "QUOTE",
          attemptCount: 1,
          durationMs: 24,
          httpStatus: 200
        }
      };
    },
    async executeOrder(order, options) {
      calls.push({ method: "execute", requestId: order.response.requestId, options });
      if (executeError) throw executeError;
      return {
        status: "Success",
        signature: "confirmed-signature",
        requestId: "swap-request-1",
        executionTelemetry: {
          requestType: "EXECUTE",
          attemptCount: 1,
          durationMs: 180,
          httpStatus: 200,
          retryPolicy: "NO_AUTOMATIC_RETRY_AFTER_SUBMISSION"
        },
        totalInputAmount: "20000000",
        totalOutputAmount: "200000000",
        solscanUrl: "https://solscan.io/tx/confirmed-signature"
      };
    }
  };
  return { calls, state, riskManager, executor };
}

function input(f) {
  return {
    candidates: [{ address: MINT, symbol: "TEST", eligible: true, earlyEntry: { eligible: true } }],
    preflight: { results: [{
      mint: MINT, mode: "QUOTE_ONLY", liveExecution: false,
      mintSafety: "PASSED_PREFLIGHT_ONLY",
      entryTiming: { safe: true, advisoryOnly: true }, rugRisk: { safe: true, advisoryOnly: true },
      roundTripLossPercent: 1.2, estimatedTokenOut: "200000000", tradeSizeUsd: 20
    }] },
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, decimals: 6 }; } },
    walletAddress: WALLET,
    executor: f.executor,
    env,
    keypairFactory: () => ({ publicKey: { toBase58: () => WALLET } }),
    intentIdFactory: () => "intent-1"
  };
}

test("executes only the preflight-approved $20 Swap V2 buy and records the confirmed fill", async () => {
  const f = setup();
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(USDC_RAW, "20000000");
  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.equal(f.calls[0].request.amount, "20000000");
  assert.equal(f.calls[0].request.taker, WALLET);
  assert.equal(f.calls[1].method, "execute");
  assert.equal(f.state.opened[0].tokenAmount, "200000000");
  assert.equal(f.state.opened[0].costUsd, 20);
  assert.equal(f.state.opened[0].entryPrice, 0.1);
  assert.equal(f.state.opened[0].orderId, "confirmed-signature");
  assert.deepEqual(result.results[0].quoteTelemetry, {
    requestType: "QUOTE", attemptCount: 1, durationMs: 24, httpStatus: 200
  });
  assert.deepEqual(result.results[0].executionTelemetry, {
    requestType: "EXECUTE", attemptCount: 1, durationMs: 180, httpStatus: 200,
    retryPolicy: "NO_AUTOMATIC_RETRY_AFTER_SUBMISSION"
  });
  assert.equal(result.results[0].requestId, "swap-request-1");
  assert.equal(f.state.released.length, 0);
});

test("holds the pending reservation when the Swap V2 execution outcome is ambiguous", async () => {
  const f = setup({ executeError: new Error("network timeout") });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.opened.length, 0);
  assert.equal(result.results[0].phase, "EXECUTE_SUBMITTED");
  assert.equal(result.results[0].executionAttempted, true);
  assert.equal(result.results[0].retryPolicy,
    "NO_AUTOMATIC_RETRY_AMBIGUOUS_SUBMISSION_REQUIRES_RECONCILIATION");
  assert.deepEqual(result.results[0].quoteTelemetry, {
    requestType: "QUOTE", attemptCount: 1, durationMs: 24, httpStatus: 200
  });
});

test("does not sign or reserve funds when live trading is disabled", async () => {
  const f = setup();
  const result = await executeLiveSwapCandidates({
    ...input(f),
    env: { ...env, PREDATOR_X_LIVE_TRADING_ENABLED: "false" }
  });
  assert.equal(result.mode, "LIVE_EXECUTION_DISABLED");
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.reserved.length, 0);
});

test("reduces the requested USDC amount when Jupiter charges the input mint so total spend stays at $20", async () => {
  const requests = [];
  const executor = {
    async getOrder(request) {
      requests.push(request);
      return {
        request,
        response: {
          inputMint: USDC_MINT,
          outputMint: MINT,
          inAmount: request.amount,
          outAmount: "1000000",
          feeMint: USDC_MINT,
          feeBps: 50,
          transaction: "unsigned",
          requestId: "fee-aware-" + requests.length
        }
      };
    }
  };
  const order = await getBudgetSafeBuyOrder(executor, { walletAddress: WALLET, tokenMint: MINT });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].amount, "20000000");
  assert.equal(requests[1].amount, "19900497");
  assert.equal(order.request.amount, "19900497");
  const input = BigInt(order.request.amount);
  const fee = (input * 50n + 9999n) / 10000n;
  assert.ok(input + fee <= 20000000n);
});

test("re-quotes when Jupiter changes the USDC fee rate on the resized order", async () => {
  const requests = [];
  const executor = {
    async getOrder(request) {
      requests.push({ ...request });
      const feeBps = requests.length === 1 ? 50 : 100;
      return {
        request,
        response: {
          inputMint: USDC_MINT, outputMint: MINT,
          inAmount: request.amount, outAmount: "1000000",
          feeMint: USDC_MINT, feeBps,
          transaction: "unsigned", requestId: "changing-fee-" + requests.length
        }
      };
    }
  };
  const order = await getBudgetSafeBuyOrder(executor, { walletAddress: WALLET, tokenMint: MINT });
  assert.equal(requests.length, 3);
  assert.equal(requests[0].amount, "20000000");
  assert.equal(requests[1].amount, "19900497");
  assert.equal(requests[2].amount, "19801980");
  assert.equal(order.request.amount, "19801980");
  const input = BigInt(order.request.amount);
  const fee = (input * 100n + 9999n) / 10000n;
  assert.ok(input + fee <= 20000000n);
});

test("fails closed when Jupiter fee rate keeps changing across budget re-quotes", async () => {
  let calls = 0;
  const executor = {
    async getOrder(request) {
      calls += 1;
      return {
        request,
        response: {
          inputMint: USDC_MINT, outputMint: MINT,
          inAmount: request.amount, outAmount: "1000000",
          feeMint: USDC_MINT, feeBps: calls * 100,
          transaction: "unsigned", requestId: "unstable-fee-" + calls
        }
      };
    }
  };
  await assert.rejects(
    getBudgetSafeBuyOrder(executor, { walletAddress: WALLET, tokenMint: MINT }),
    /SWAP_V2_INPUT_FEE_BUDGET_UNSTABLE/
  );
  assert.equal(calls, 4);
});

test("records confirmed execution slippage against the quoted output amount", async () => {
  const f=setup();
  f.executor.executeOrder=async()=>({status:"Success",signature:"slippage-check",totalInputAmount:"20000000",totalOutputAmount:"198000000",solscanUrl:"https://solscan.io/tx/slippage-check"});
  const result=await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted,1);
  assert.equal(result.results[0].quotedTokenAmount,"200000000");
  assert.equal(result.results[0].executionSlippagePercent,1);
});

test("does not sign a live buy when the executable quote is over 2 percent worse", async () => {
  const f = setup();
  const originalGetOrder = f.executor.getOrder.bind(f.executor);
  f.executor.getOrder = async request => {
    const order = await originalGetOrder(request);
    order.response.outAmount = "195000000";
    return order;
  };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /DETERIORATED_MORE_THAN_2_PERCENT/);
  assert.equal(f.calls.some(call => call.method === "execute"), false);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.opened.length, 0);
});


test("does not execute a candidate that is no longer scanner-eligible", async () => {
  const f = setup();
  const args = input(f);
  args.candidates[0].eligible = false;
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.reserved.length, 0);
});

test("deduplicates repeated preflight results for the same mint", async () => {
  const f = setup();
  const args = input(f);
  args.preflight.results.push({ ...args.preflight.results[0] });
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 1);
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.calls.filter(call => call.method === "execute").length, 1);
});


test("rejects forged or incomplete preflight attestations before reserving or signing", async () => {
  for (const patch of [
    { entryTiming: { safe: false } },
    { rugRisk: { safe: false } },
    { mintSafety: "UNKNOWN" },
    { liveExecution: true }
  ]) {
    const f = setup();
    const args = input(f);
    args.preflight.results[0] = { ...args.preflight.results[0], ...patch };
    const result = await executeLiveSwapCandidates(args);
    assert.equal(result.submitted, 0);
    assert.equal(f.state.reserved.length, 0);
    assert.equal(f.calls.length, 0);
  }
});


test("executes risk-on advisory candidates despite hot timing and expensive round-trip quotes", async () => {
  const f = setup();
  const args = input(f);
  args.candidates[0].priceChanges = { fiveMinutes: 18, oneHour: 42, sixHours: 160 };
  args.preflight.results[0].entryTiming = {
    safe: false, advisoryOnly: true, reasons: ["ENTRY_SPIKE_5M"]
  };
  args.preflight.results[0].rugRisk = {
    safe: false, advisoryOnly: true, reason: "MINT_AUTHORITY_ENABLED"
  };
  args.preflight.results[0].roundTripLossPercent = 22;
  args.mintSafetyChecker = {
    async checkMint(_mint, options) {
      assert.deepEqual(options, { refresh: true, allowUnsafe: true });
      return { safeForPreflight: false, rejectionReason: "MINT_AUTHORITY_ENABLED", decimals: 6 };
    }
  };
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.equal(result.results[0].tokenSafetyWarning, "TOKEN_AUDIT_WARNING");
  assert.equal(f.state.opened.length, 1);
});

test("live execution validates every required dependency and hard limit before proceeding", async () => {
  const f = setup();
  const args = input(f);
  await assert.rejects(executeLiveSwapCandidates({ ...args, env: {
    PREDATOR_X_LIVE_TRADING_ENABLED: "true",
    PREDATOR_X_LIVE_CONFIRMATION: "wrong"
  }}), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, candidates: null }), /LIVE_CANDIDATE_PREFLIGHT_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, preflight: null }), /LIVE_CANDIDATE_PREFLIGHT_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, riskManager: null }), /PERSISTENT_RISK_LEDGER_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, mintSafetyChecker: null }), /TOKEN_SAFETY_CHECKER_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, executor: null }), /JUPITER_SWAP_V2_EXECUTOR_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, walletAddress: "" }), /EXPECTED_WALLET_REQUIRED/);
  await assert.rejects(executeLiveSwapCandidates({ ...args, maxOrdersPerRun: 0 }), /MAX_LIVE_ORDERS_PER_RUN_MUST_BE_1_TO_5/);
  await assert.rejects(executeLiveSwapCandidates({
    ...args,
    keypairFactory: () => ({ publicKey: { toBase58: () => "different-wallet" } })
  }), /SWAP_SIGNER_WALLET_MISMATCH/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.reserved.length, 0);
});

test("fresh token-audit failure releases its reservation without requesting an order", async () => {
  const f = setup();
  const args = input(f);
  args.mintSafetyChecker = {
    async checkMint() {
      return { safeForPreflight: false, rejectionReason: "fresh audit rejected" };
    }
  };
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /TOKEN_DECIMALS_UNVERIFIED/);
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.unknown.length, 0);
  assert.equal(f.calls.length, 0);
});

test("an existing idempotent pending reservation is held without a duplicate order", async () => {
  const f = setup();
  f.riskManager.reservePendingEntry = async value => ({
    ...value, status: "RESERVED", idempotent: true
  });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "EXISTING_RESERVATION_HOLD");
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.released.length, 0);
});


test("releases a pending reservation when order creation fails before submission", async () => {
  const f = setup();
  f.executor.getOrder = async () => { throw new Error("order endpoint unavailable"); };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.unknown.length, 0);
  assert.equal(f.calls.some(call => call.method === "execute"), false);
});

test("keeps failed execution reserved when Jupiter provides no transaction signature", async () => {
  const definitive = new Error("Jupiter reported failure without transaction identity");
  definitive.code = "JUPITER_EXECUTION_FAILED";
  definitive.definitive = true;
  const f = setup({ executeError: definitive });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.unknown[0].orderId, null);
  assert.equal(f.state.opened.length, 0);
});

test("keeps a signed failed execution reserved until chain reconciliation confirms the refund", async () => {
  const definitive = new Error("Jupiter confirmed failed transaction");
  definitive.code = "JUPITER_EXECUTION_FAILED";
  definitive.definitive = true;
  definitive.signature = "1".repeat(64);
  const f = setup({ executeError: definitive });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_FAILED_RECONCILIATION_REQUIRED");
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.unknown[0].orderId, "1".repeat(64));
  assert.equal(f.state.opened.length, 0);
});

test("keeps an ambiguous reservation when a confirmed response reports an over-budget input", async () => {
  const f = setup();
  f.executor.executeOrder = async () => ({
    status: "Success",
    signature: "confirmed-over-budget",
    totalInputAmount: "20000001",
    totalOutputAmount: "200000000"
  });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.match(result.results[0].reason, /ACTUAL_INPUT_EXCEEDED/);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.opened.length, 0);
});

test("rejects invalid Jupiter input-fee metadata and missing fee mint before signing", async () => {
  const executor = {
    async getOrder(request) {
      return {
        request,
        response: {
          inputMint: USDC_MINT, outputMint: MINT,
          inAmount: request.amount, outAmount: "1000000",
          feeBps: 25, transaction: "unsigned", requestId: "bad-fee"
        }
      };
    }
  };
  await assert.rejects(
    getBudgetSafeBuyOrder(executor, { walletAddress: WALLET, tokenMint: MINT }),
    /SWAP_V2_FEE_MINT_UNVERIFIED/
  );
  executor.getOrder = async request => ({
    request,
    response: {
      inputMint: USDC_MINT, outputMint: MINT,
      inAmount: request.amount, outAmount: "1000000",
      feeMint: USDC_MINT, feeBps: 10001,
      transaction: "unsigned", requestId: "invalid-fee-rate"
    }
  });
  await assert.rejects(
    getBudgetSafeBuyOrder(executor, { walletAddress: WALLET, tokenMint: MINT }),
    /SWAP_V2_INPUT_FEE_RATE_UNVERIFIED/
  );
});


test("reports reconciliation when a definitive failed buy cannot release its reservation", async () => {
  const definitive = new Error("Jupiter rejected before transaction submission");
  definitive.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
  definitive.definitive = true;
  definitive.executionSubmitted = false;
  const f = setup({ executeError: definitive });
  f.riskManager.releasePendingEntry = async () => {
    throw new Error("risk ledger write unavailable");
  };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED_RECONCILIATION_REQUIRED");
  assert.equal(result.results[0].reservationCleanupError, "risk ledger write unavailable");
  // The pre-submit unknown marker remains durable when definitive-failure cleanup fails.
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.opened.length, 0);
});


test("entry-price accounting preserves precision for raw SPL amounts above Number.MAX_SAFE_INTEGER", () => {
  const { calculateEntryPrice } = require("../swap-v2-live-trading");
  const inputRaw = "20000000";
  const outputRaw = "900719925474099300000";
  const decimals = 9;
  const actual = calculateEntryPrice(inputRaw, outputRaw, decimals);
  const expected = 2.2204460492503128e-11;
  assert.ok(Math.abs(actual - expected) <= expected * 1e-15,
    "expected precise entry price near " + expected + ", received " + actual);
  assert.throws(() => calculateEntryPrice(inputRaw, outputRaw, 19),
    /SWAP_V2_TOKEN_DECIMALS_INVALID/);
});

test("amountString rejects missing, nonnumeric, and zero execution amounts", () => {
  const { amountString } = require("../swap-v2-live-trading");
  assert.equal(amountString("42", "TOKEN"), "42");
  for (const value of [undefined, null, "", 0, "0", "-1", "1.5", "abc"]) {
    assert.throws(() => amountString(value, "TOKEN"), /TOKEN_INVALID/);
  }
});

test("budget-safe order rejects missing envelopes and every mismatched request binding", async () => {
  const valid = request => ({
    request,
    response: {
      inAmount: request.amount,
      transaction: "unsigned",
      feeBps: 0
    }
  });
  const request = {
    inputMint: USDC_MINT,
    outputMint: MINT,
    amount: USDC_RAW,
    taker: WALLET
  };
  await assert.rejects(getBudgetSafeBuyOrder({ async getOrder() { return null; } },
    { walletAddress: WALLET, tokenMint: MINT }), /SWAP_V2_BUY_ORDER_INVALID/);
  const mutations = [
    order => { order.request.taker = "wrong"; },
    order => { order.request.inputMint = "wrong"; },
    order => { order.request.outputMint = "wrong"; },
    order => { order.request.amount = "1"; },
    order => { order.response.inAmount = "1"; },
    order => { order.response.transaction = ""; }
  ];
  for (const mutate of mutations) {
    await assert.rejects(getBudgetSafeBuyOrder({
      async getOrder() {
        const order = valid({ ...request });
        mutate(order);
        return order;
      }
    }, { walletAddress: WALLET, tokenMint: MINT }), /SWAP_V2_BUY_ORDER_MISMATCH/);
  }
});

test("live candidate selection rejects malformed records and caps orders to the configured maximum", async () => {
  const f = setup();
  const args = input(f);
  args.candidates = [
    null,
    { eligible: true, address: "" },
    { eligible: false, address: "not-eligible" },
    ...Array.from({ length: 7 }, (_, i) => ({
      address: MINT + "-" + i,
      symbol: "T" + i,
      eligible: true,
      earlyEntry: { eligible: true }
    }))
  ];
  args.preflight.results = args.candidates.slice(3).map(token => ({
    ...input(f).preflight.results[0],
    mint: token.address
  }));
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.results.length, 5);
  assert.equal(f.state.reserved.length, 5);
  assert.equal(f.calls.filter(call => call.method === "execute").length, 5);
});

test("holds an existing non-reserved ledger result without requesting a quote", async () => {
  const f = setup();
  f.riskManager.reservePendingEntry = async () => ({
    status: "PENDING_RECONCILIATION",
    idempotent: false
  });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "EXISTING_RESERVATION_HOLD");
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.released.length, 0);
});

test("blocks submission when the pre-submit uncertainty state cannot be persisted", async () => {
  const f = setup();
  f.riskManager.markPendingEntryUnknown = async () => {
    throw new Error("ledger unavailable");
  };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /ledger unavailable/);
  assert.equal(f.calls.some(call => call.method === "execute"), false);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.opened.length, 0);
});


test("rejects a zero-output confirmed buy without recording an invalid entry price", async () => {
  const f = setup();
  f.executor.executeOrder = async () => ({
    status: "Success",
    signature: "zero-output-signature",
    totalInputAmount: "20000000",
    totalOutputAmount: "0"
  });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.match(result.results[0].reason, /SWAP_V2_BUY_OUTPUT_INVALID/);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.opened.length, 0);
});

test("records a stable fallback when reservation cleanup rejects with a primitive value", async () => {
  const definitive = new Error("Jupiter rejected before transaction submission");
  definitive.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
  definitive.definitive = true;
  definitive.executionSubmitted = false;
  const f = setup({ executeError: definitive });
  f.riskManager.releasePendingEntry = async () => { throw "disk unavailable"; };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED_RECONCILIATION_REQUIRED");
  assert.equal(result.results[0].reservationCleanupError, "RESERVATION_RELEASE_FAILED");
  assert.equal(f.state.opened.length, 0);
});


test("rejects non-finite token-unit conversion before persisting a confirmed entry", async () => {
  const f = setup();
  f.executor.executeOrder = async () => ({
    status: "Success",
    signature: "unrepresentable-token-fill",
    totalInputAmount: "20000000",
    totalOutputAmount: "9".repeat(400)
  });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.match(result.results[0].reason, /SWAP_V2_ENTRY_PRICE_INVALID/);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.opened.length, 0);
});


test("reports a stable cleanup fallback when an unsubmitted quote failure cannot release its reservation", async () => {
  const f = setup();
  f.executor.getOrder = async () => { throw new Error("quote provider unavailable"); };
  f.riskManager.releasePendingEntry = async () => { throw "cleanup unavailable"; };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.equal(result.results[0].reservationCleanupError, "RESERVATION_RELEASE_FAILED");
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.unknown.length, 0);
  assert.equal(f.state.opened.length, 0);
});


test("persists an ambiguous reservation before the executor can submit a transaction", async () => {
  const f = setup();
  const events = [];
  f.riskManager.markPendingEntryUnknown = async (id, orderId) => {
    events.push({ type: "persist-unknown", id, orderId });
    f.state.unknown.push({ id, orderId });
  };
  f.executor.executeOrder = async () => {
    events.push({ type: "execute" });
    assert.equal(f.state.unknown.length, 1);
    assert.equal(f.state.unknown[0].orderId, null);
    return {
      signature: "pre-marked-confirmed-signature",
      totalInputAmount: "20000000",
      totalOutputAmount: "1000000",
      solscanUrl: "https://solscan.io/tx/pre-marked-confirmed-signature"
    };
  };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.deepEqual(events.map(event => event.type), ["persist-unknown", "execute"]);
  assert.equal(f.state.opened.length, 1);
});

test("does not call the executor when persisting the pre-submission ambiguity state fails", async () => {
  const f = setup();
  let executeCalls = 0;
  f.riskManager.markPendingEntryUnknown = async () => {
    throw new Error("unable to persist submission guard");
  };
  f.executor.executeOrder = async () => {
    executeCalls += 1;
    throw new Error("must not execute");
  };
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /unable to persist submission guard/);
  assert.equal(executeCalls, 0);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.opened.length, 0);
});


test("allows scanner-approved standard-tier candidates without early-entry qualification", async () => {
  for (const earlyEntry of [undefined, { eligible: false }]) {
    const f = setup();
    const args = input(f);
    if (earlyEntry === undefined) delete args.candidates[0].earlyEntry;
    else args.candidates[0].earlyEntry = earlyEntry;

    const result = await executeLiveSwapCandidates(args);
    assert.equal(result.submitted, 1, JSON.stringify(result));
    assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
    assert.equal(f.calls.some(call => call.method === "execute"), true);
    assert.equal(f.state.reserved.length, 1);
  }
});

test("refuses live execution when severe provider price divergence is present", async () => {
  const f = setup();
  const args = input(f);
  args.candidates[0].providerPriceCrossCheck = { status: "SEVERE_DIVERGENCE", divergencePercent: 111.854 };
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 0);
  assert.equal(result.noTransactionsSubmitted, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.reserved.length, 0);
});

test("newly overheated momentum is advisory and does not veto an otherwise valid live entry", async () => {
  const f = setup();
  const args = input(f);
  args.candidates[0].priceChanges = { fiveMinutes: 8.06, oneHour: 12.57, sixHours: 20 };
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.equal(f.calls.length, 2);
  assert.equal(f.state.reserved.length, 1);
});


test("blocks a candidate with confirmed high correlation to an open position", async () => {
  const f = setup();
  f.riskManager.getPositions = async () => [{ mint: "correlated-open" }];
  const args = input(f);
  args.candidates[0].correlationSignals = [
    { mint: "correlated-open", coefficient: 0.92 }
  ];
  const result = await executeLiveSwapCandidates(args);
  assert.equal(result.submitted, 0);
  assert.equal(result.noTransactionsSubmitted, true);
  assert.equal(result.correlationRejections[0].status, "HIGH_CORRELATION_WITH_OPEN_POSITION");
  assert.equal(f.state.reserved.length, 0);
  assert.equal(f.calls.length, 0);
});


test("Swap V2 execution diagnostics redact provider URLs", async () => {
  const f = setup({ executeError: new Error("execute failed https://api.example.test/execute") });
  const result = await executeLiveSwapCandidates(input(f));
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.doesNotMatch(result.results[0].reason, /api\.example\.test/);
  assert.match(result.results[0].reason, /\[URL\]/);
});
