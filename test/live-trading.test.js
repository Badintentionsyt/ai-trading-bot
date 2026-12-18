"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { executeLiveOtocoCandidates } = require("../live-trading");
const { buildCandidateOtocoPlan } = require("../otoco-strategy");
const { hashOtocoPlan, LIVE_CONFIRMATION } = require("../jupiter-trigger-otoco-executor");
const { SPL_TOKEN_PROGRAM_ID } = require("../jupiter-token-safety");

const wallet = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const mint = "So11111111111111111111111111111111111111112";
const env = {
  PREDATOR_X_LIVE_TRADING_ENABLED: "true",
  PREDATOR_X_LIVE_CONFIRMATION: LIVE_CONFIRMATION,
  PREDATOR_X_ENTRY_PULLBACK_PERCENT: "2",
  PREDATOR_X_PARENT_SLIPPAGE_BPS: "100",
  PREDATOR_X_TP_SLIPPAGE_BPS: "150",
  PREDATOR_X_SL_SLIPPAGE_BPS: "200",
  PREDATOR_X_OTOCO_EXPIRY_HOURS: "24"
};

function setup({ prepareError, submitResult } = {}) {
  const now = Date.now();
  const token = { address: mint, symbol: "SOL", price: 100, eligible: true };
  const plan = buildCandidateOtocoPlan({
    token,
    walletAddress: wallet,
    env,
    now,
    tokenProgram: SPL_TOKEN_PROGRAM_ID
  });
  const reservations = [];
  const submitted = [];
  const unknown = [];
  const released = [];
  const riskManager = {
    async reservePendingEntry(value) {
      reservations.push(value);
      return { ...value, status: "RESERVED", idempotent: false };
    },
    async markPendingEntrySubmitted(id, orderId) { submitted.push({ id, orderId }); },
    async markPendingEntryUnknown(id, orderId) { unknown.push({ id, orderId }); },
    async releasePendingEntry(value) { released.push(value); }
  };
  const triggerClient = {
    walletAddress: wallet,
    async authenticate() { return { authenticated: true }; }
  };
  const triggerExecutor = {
    async prepare(receivedPlan) {
      assert.equal(hashOtocoPlan(receivedPlan), hashOtocoPlan(plan));
      if (prepareError) throw new Error(prepareError);
      return { handle: {}, approvalHash: "exact-approval-hash" };
    },
    async submitPrepared(handle, approval) {
      assert.deepEqual(approval, {
        approvalHash: "exact-approval-hash",
        confirmation: LIVE_CONFIRMATION
      });
      return submitResult || {
        status: "SUBMITTED",
        orderId: "jupiter-order-1",
        depositConfirmed: true
      };
    }
  };
  const preflight = {
    results: [{
      mint,
      mode: "QUOTE_ONLY",
      liveExecution: false,
      otocoPlan: { status: "PLAN_ONLY_READY", planHash: hashOtocoPlan(plan) }
    }]
  };
  return {
    now, token, plan, reservations, submitted, unknown, released,
    riskManager, triggerClient, triggerExecutor, preflight
  };
}

test("submits only a plan that matches the exact read-only preflight hash", async () => {
  const f = setup();
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    triggerClient: f.triggerClient,
    triggerExecutor: f.triggerExecutor,
    env,
    now: f.now,
    intentIdFactory: () => "test-intent"
  });
  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "OTOCO_ORDER_SUBMITTED");
  assert.equal(f.reservations[0].costUsd, 20);
  assert.equal(f.submitted[0].orderId, "jupiter-order-1");
  assert.equal(f.released.length, 0);
});

test("releases a reservation when deposit preparation fails before any submission", async () => {
  const f = setup({ prepareError: "INSUFFICIENT_USDC" });
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    triggerClient: f.triggerClient,
    triggerExecutor: f.triggerExecutor,
    env,
    now: f.now,
    intentIdFactory: () => "test-intent"
  });
  assert.equal(result.results[0].status, "PREPARE_FAILED_NO_ORDER");
  assert.equal(f.released.length, 1);
  assert.equal(f.unknown.length, 0);
});

test("never retries an ambiguous Jupiter submission and keeps the exposure reserved", async () => {
  const f = setup({
    submitResult: { status: "SUBMISSION_UNKNOWN", orderId: null }
  });
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    triggerClient: f.triggerClient,
    triggerExecutor: f.triggerExecutor,
    env,
    now: f.now,
    intentIdFactory: () => "test-intent"
  });
  assert.equal(result.results[0].status, "SUBMISSION_UNKNOWN_RESERVED_NO_RETRY");
  assert.equal(f.unknown.length, 1);
  assert.equal(f.released.length, 0);
  assert.equal(f.submitted.length, 0);
});

test("does not authenticate or reserve funds when live automation is disabled", async () => {
  const f = setup();
  let authenticated = false;
  f.triggerClient.authenticate = async () => { authenticated = true; };
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    triggerClient: f.triggerClient,
    triggerExecutor: f.triggerExecutor,
    env: { ...env, PREDATOR_X_LIVE_TRADING_ENABLED: "false" },
    now: f.now
  });
  assert.equal(result.mode, "LIVE_EXECUTION_DISABLED");
  assert.equal(authenticated, false);
  assert.equal(f.reservations.length, 0);
});

test("requires the exact live automation authorization string", async () => {
  const f = setup();
  await assert.rejects(() => executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    triggerClient: f.triggerClient,
    triggerExecutor: f.triggerExecutor,
    env: { ...env, PREDATOR_X_LIVE_CONFIRMATION: "wrong" },
    now: f.now
  }), /LIVE_AUTOMATION_CONFIRMATION_REQUIRED/);
});


test("fails closed with a clear status when the live workflow does not pass the signing secret", async () => {
  const f = setup();
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet,
    connection: {},
    env,
    now: f.now
  });
  assert.equal(result.mode, "LIVE_EXECUTION_BLOCKED_MISSING_SIGNING_SECRET");
  assert.equal(result.noTransactionsSubmitted, true);
  assert.equal(f.reservations.length, 0);
});


test("refuses OTOCO preflight when the current candidate is no longer eligible", async () => {
  const f = setup();
  const result = await executeLiveOtocoCandidates({
    candidates: [{ ...f.token, eligible: false }],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { throw new Error("must not audit"); } },
    walletAddress: wallet, triggerClient: f.triggerClient, triggerExecutor: f.triggerExecutor,
    env, now: f.now
  });
  assert.equal(result.submitted, 0);
  assert.equal(f.reservations.length, 0);
  assert.equal(result.reason, "NO_APPROVED_OTOCO_CANDIDATES");
});

test("OTOCO candidate matching is first-wins and ignores later ineligible duplicate mints", async () => {
  const f = setup();
  const duplicate = { ...f.token, symbol: "LATE_INELIGIBLE", eligible: false };
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token, duplicate],
    preflight: f.preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet, triggerClient: f.triggerClient, triggerExecutor: f.triggerExecutor,
    env, now: f.now, intentIdFactory: () => "first-wins"
  });
  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].symbol, "SOL");
  assert.equal(f.reservations.length, 1);
});

test("OTOCO duplicate preflight mint is submitted at most once per run", async () => {
  const f = setup();
  const duplicatedPreflight = {
    results: [f.preflight.results[0], f.preflight.results[0]]
  };
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token],
    preflight: duplicatedPreflight,
    riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet, triggerClient: f.triggerClient, triggerExecutor: f.triggerExecutor,
    env, now: f.now, intentIdFactory: () => "dedupe-preflight"
  });
  assert.equal(result.submitted, 1);
  assert.equal(f.reservations.length, 1);
});


test("OTOCO execution errors redact provider URLs from diagnostics", async () => {
  const f = setup({ prepareError: new Error("provider failed https://api.example.test/path") });
  const result = await executeLiveOtocoCandidates({
    candidates: [f.token], preflight: f.preflight, riskManager: f.riskManager,
    mintSafetyChecker: { async checkMint() { return { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID }; } },
    walletAddress: wallet, triggerClient: f.triggerClient, triggerExecutor: f.triggerExecutor,
    env, now: f.now
  });
  assert.equal(result.results[0].status, "PREPARE_FAILED_NO_ORDER");
  assert.doesNotMatch(result.results[0].reason, /api\.example\.test/);
  assert.match(result.results[0].reason, /\[URL\]/);
});
