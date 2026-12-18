"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtimeEntryPreflight } = require("../realtime-entry-preflight");
const { startRealtimeWorker } = require("../realtime-worker");

test("realtime entry signal passes only through existing safety, risk and round-trip quote preflight", async () => {
  const calls = [];
  const candidate = {
    address: "TOKEN", symbol: "EARLY", eligible: true,
    priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 3 },
    activity: { oneHour: { buyRatio: 0.6, transactions: 30 } }
  };
  const handler = createRealtimeEntryPreflight({
    candidateProvider: async signal => {
      assert.equal(signal.mint, "TOKEN");
      return candidate;
    },
    riskManager: { async canOpen(input) { calls.push(["risk", input]); return { ok: true }; } },
    mintSafetyChecker: { async checkMint(mint) {
      calls.push(["safety", mint]);
      return { safeForPreflight: true, lpLockedPct: 70, topHoldersPercentage: 10 };
    } },
    executor: { async getOrder(request) {
      calls.push(["quote", request]);
      const outAmount = request.inputMint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" ? "100000000" : "19000000";
      return { request: { ...request, taker: undefined },
        response: { inputMint: request.inputMint, outputMint: request.outputMint,
          inAmount: request.amount, outAmount, transaction: null } };
    } }
  });
  const result = await handler({ eligible: true, mint: "TOKEN", sourceSignature: "source-tx" });
  assert.equal(result.mode, "QUOTE_ONLY");
  assert.equal(result.execution, "NOT_EXECUTED");
  assert.equal(result.sourceSignature, "source-tx");
  assert.deepEqual(calls.map(call => call[0]), ["safety", "risk", "quote", "quote"]);
});

test("realtime preflight fails closed on unverified enrichment but keeps token audit failures advisory", async () => {
  const quoteCalls = [];
  const base = {
    candidateProvider: async () => ({ address: "OTHER", eligible: true }),
    riskManager: { async canOpen() { return { ok: true }; } },
    mintSafetyChecker: { async checkMint() { throw new Error("MINT_AUTHORITY_ENABLED"); } },
    executor: { async getOrder(request) {
      quoteCalls.push(request);
      return {
        request: { ...request, taker: undefined },
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: request.inputMint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
            ? "19000000" : "1000000",
          transaction: null
        }
      };
    } }
  };
  const handler = createRealtimeEntryPreflight(base);
  assert.equal((await handler({ eligible: true, mint: "TOKEN" })).reason,
    "REALTIME_CANDIDATE_ENRICHMENT_UNVERIFIED");
  const advisory = createRealtimeEntryPreflight({ ...base,
    candidateProvider: async () => ({
      address: "TOKEN", eligible: true,
      priceChanges: { fiveMinutes: 1, oneHour: 2, sixHours: 3 },
      activity: { oneHour: { buyRatio: 0.6, transactions: 30 } }
    })
  });
  const result = await advisory({ eligible: true, mint: "TOKEN" });
  assert.equal(result.mode, "QUOTE_ONLY");
  assert.equal(result.mintAuditWarning, "MINT_AUTHORITY_ENABLED");
  assert.equal(quoteCalls.length, 2);
});

test("realtime worker emits paper signals and never submits transactions", async () => {
  let callbacks, emitted = [];
  const worker = startRealtimeWorker({
    feedFactory: options => {
      callbacks = options;
      return { start() {}, stop() {}, status() { return { connected: true }; } };
    },
    engine: {
      ingestTrade() { return { accepted: true, signal: { eligible: true, metrics: {} } }; }
    },
    marketDataProvider: async () => ({ liquidityUsd: 20_000, symbol: "T" }),
    onSignal: async signal => emitted.push(signal)
  });
  await callbacks.onTrade({ mint: "TOKEN", symbol: "T", signature: "sig",
    side: "BUY", priceUsd: 1, volumeUsd: 10, timestamp: Date.now() });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].mode, "PAPER_SIGNAL_ONLY");
  assert.equal(emitted[0].execution, "NOT_EXECUTED");
  assert.equal(emitted[0].requiredNextSteps.includes("TOKEN_SAFETY_AUDIT"), true);
  assert.equal(worker.status().connected, true);
});
