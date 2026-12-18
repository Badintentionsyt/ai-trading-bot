"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { runCandidatePreflight } = require("../candidate-preflight");
const { executeLiveSwapCandidates } = require("../swap-v2-live-trading");
const { USDC_MINT } = require("../trading-constants");
const { LIVE_CONFIRMATION } = require("../jupiter-executor");
const { RiskManager } = require("../risk-manager");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const LIVE_ENV = {
  PREDATOR_X_LIVE_TRADING_ENABLED: "true",
  PREDATOR_X_LIVE_CONFIRMATION: LIVE_CONFIRMATION
};

function candidate() {
  return {
    address: MINT,
    symbol: "PIPE",
    eligible: true,
    earlyEntry: { eligible: true },
    score: 90,
    priceChanges: { fiveMinutes: 2, oneHour: 8 }
  };
}

function pipeline({ deterioration = false, safetyFailsOnRefresh = false } = {}) {
  const state = { reserved: [], released: [], unknown: [], opened: [] };
  const calls = [];
  let safetyChecks = 0;
  const mintSafetyChecker = {
    async checkMints() {},
    async checkMint() {
      safetyChecks++;
      if (safetyFailsOnRefresh && safetyChecks > 1) {
        return {
          safeForPreflight: false,
          rejectionReason: "UNSUPPORTED_TOKEN_PROGRAM",
          lpLockedPct: 20,
          decimals: 6
        };
      }
      return { safeForPreflight: true, lpLockedPct: 85, decimals: 6 };
    }
  };
  const riskManager = {
    async canOpen() { return { ok: true }; },
    async reservePendingEntry(value) {
      state.reserved.push(value);
      return { ...value, status: "RESERVED", idempotent: false };
    },
    async releasePendingEntry(value) {
      state.released.push(value);
      state.unknown = state.unknown.filter(item => item.value !== value.intentId);
    },
    async markPendingEntryUnknown(value, signature) {
      const existing = state.unknown.find(item => item.value === value);
      if (existing) {
        if (signature) existing.signature = signature;
      } else {
        state.unknown.push({ value, signature });
      }
    },
    async recordOpen(value) {
      state.opened.push(value);
      state.unknown = state.unknown.filter(item => item.value !== value.intentId);
    }
  };
  const executor = {
    async getOrder(request) {
      calls.push(request);
      const live = Boolean(request.taker);
      const outAmount = request.inputMint === USDC_MINT
        ? (live && deterioration ? "195000000" : "200000000")
        : "19000000";
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: String(request.amount),
          outAmount,
          requestId: "pipeline-" + calls.length,
          transaction: live ? "unsigned-transaction" : null
        }
      };
    },
    async executeOrder() {
      throw new Error("EXECUTION_MUST_NOT_BE_CALLED");
    }
  };
  return { state, calls, mintSafetyChecker, riskManager, executor };
}

async function runPreflight(f) {
  return runCandidatePreflight({
    candidates: [candidate()],
    riskManager: f.riskManager,
    executor: f.executor,
    mintSafetyChecker: f.mintSafetyChecker,
    walletAddress: WALLET,
    maxCandidates: 1,
    maxAttempts: 1,
    minIntervalMs: 0,
    waitImpl: async () => {}
  });
}

function liveInput(f, preflight) {
  return {
    candidates: [candidate()],
    preflight,
    riskManager: f.riskManager,
    mintSafetyChecker: f.mintSafetyChecker,
    walletAddress: WALLET,
    executor: f.executor,
    env: LIVE_ENV,
    keypairFactory: () => ({ publicKey: { toBase58: () => WALLET } }),
    intentIdFactory: () => "pipeline-intent"
  };
}

test("integrated preflight-to-live pipeline rejects a deteriorated fresh quote before signing", async () => {
  const f = pipeline({ deterioration: true });
  const preflight = await runPreflight(f);
  assert.equal(preflight.results[0].mode, "QUOTE_ONLY");
  assert.equal(preflight.results[0].execution, "NOT_EXECUTED");

  const result = await executeLiveSwapCandidates(liveInput(f, preflight));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /DETERIORATED_MORE_THAN_2_PERCENT/);
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.opened.length, 0);
  assert.equal(f.state.unknown.length, 0);
  assert.equal(f.calls.filter(request => request.taker).length, 1);
});

test("integrated preflight-to-live pipeline hard-blocks an unsupported token program on refresh", async () => {
  const f = pipeline({ safetyFailsOnRefresh: true });
  const preflight = await runPreflight(f);
  assert.equal(preflight.results[0].mode, "QUOTE_ONLY");

  const result = await executeLiveSwapCandidates(liveInput(f, preflight));
  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_NOT_SUBMITTED");
  assert.match(result.results[0].reason, /UNSUPPORTED_TOKEN_PROGRAM/);
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.released.length, 1);
  assert.equal(f.state.opened.length, 0);
  assert.equal(f.calls.filter(request => request.taker).length, 0);
});


test("integrated preflight-to-live pipeline records only the confirmed bounded fill", async () => {
  const f = pipeline();
  f.executor.executeOrder = async () => ({
    status: "Success",
    signature: "pipeline-confirmed-signature",
    totalInputAmount: "20000000",
    totalOutputAmount: "200000000",
    solscanUrl: "https://solscan.io/tx/pipeline-confirmed-signature"
  });
  const preflight = await runPreflight(f);
  const result = await executeLiveSwapCandidates(liveInput(f, preflight));

  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.opened.length, 1);
  assert.equal(f.state.opened[0].costUsd, 20);
  assert.equal(f.state.opened[0].tokenAmount, "200000000");
  assert.equal(f.state.opened[0].orderId, "pipeline-confirmed-signature");
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.unknown.length, 0);
});


test("integrated pipeline keeps the reservation locked when execution acknowledgement is lost", async () => {
  const f = pipeline();
  f.executor.executeOrder = async () => { throw new Error("CONNECTION_RESET_AFTER_SUBMISSION"); };
  const preflight = await runPreflight(f);
  const result = await executeLiveSwapCandidates(liveInput(f, preflight));

  assert.equal(result.submitted, 0);
  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.match(result.results[0].reason, /CONNECTION_RESET_AFTER_SUBMISSION/);
  assert.equal(f.state.reserved.length, 1);
  assert.equal(f.state.unknown.length, 1);
  assert.equal(f.state.released.length, 0);
  assert.equal(f.state.opened.length, 0);
});


test("real risk ledger durably holds an ambiguous buy before executor submission", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-live-restart-unknown-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const riskManager = new RiskManager(file);
  await riskManager.init();
  const f = pipeline();
  f.riskManager = riskManager;
  f.executor.executeOrder = async () => {
    throw new Error("connection lost after submission may have occurred");
  };
  const preflight = await runPreflight(f);
  const result = await executeLiveSwapCandidates(liveInput(f, preflight));

  assert.equal(result.results[0].status, "BUY_SUBMISSION_UNKNOWN_HOLD");
  assert.equal(riskManager.state.pendingEntries.length, 1);
  assert.equal(riskManager.state.pendingEntries[0].status, "SUBMISSION_UNKNOWN");
  assert.equal(riskManager.state.pendingEntries[0].orderId, undefined);

  const restarted = new RiskManager(file);
  await restarted.init();
  assert.equal(restarted.state.pendingEntries.length, 1);
  assert.equal(restarted.state.pendingEntries[0].status, "SUBMISSION_UNKNOWN");
  assert.equal(restarted.checkCanOpen({ mint: MINT, costUsd: 20 }).reason, "ENTRY_ALREADY_PENDING");
});

test("real risk ledger atomically converts a pre-submit unknown reservation into a confirmed position", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-live-restart-confirmed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const riskManager = new RiskManager(file);
  await riskManager.init();
  const f = pipeline();
  f.riskManager = riskManager;
  f.executor.executeOrder = async () => ({
    status: "Success",
    signature: "durable-confirmed-entry-signature",
    totalInputAmount: "20000000",
    totalOutputAmount: "19000000",
    solscanUrl: "https://solscan.io/tx/durable-confirmed-entry-signature"
  });
  const preflight = await runPreflight(f);
  const result = await executeLiveSwapCandidates(liveInput(f, preflight));

  assert.equal(result.submitted, 1);
  assert.equal(result.results[0].status, "SWAP_V2_BUY_CONFIRMED");
  assert.equal(riskManager.state.pendingEntries.length, 0);
  assert.equal(riskManager.state.openPositions[MINT].entryOrderId, "durable-confirmed-entry-signature");

  const restarted = new RiskManager(file);
  await restarted.init();
  assert.equal(restarted.state.pendingEntries.length, 0);
  assert.equal(restarted.state.openPositions[MINT].entryOrderId, "durable-confirmed-entry-signature");
});
