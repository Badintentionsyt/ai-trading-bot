"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TradeCoordinator,
  calculateSolLamports,
  SOL_MINT
} = require("../trade-coordinator");

const TOKEN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";

function fakeMintSafetyChecker() {
  return { checkMint: async () => ({ safeForPreflight: true, decimals: 6 }) };
}

function fakeExecutor({ failReverse = false } = {}) {
  const calls = [];
  return {
    calls,
    async getOrder(request) {
      calls.push(request);
      if (failReverse && request.inputMint === TOKEN) {
        throw new Error("NO_SELL_ROUTE");
      }
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: request.inputMint === SOL_MINT ? "987654321" : "123456789",
          requestId: "test-" + calls.length,
          transaction: "not-submitted"
        }
      };
    }
  };
}

test("calculates a $20-or-less SOL input in lamports", () => {
  const result = calculateSolLamports(20, 200);
  assert.equal(result.lamports, "100000000");
  assert.equal(result.estimatedUsd, 20);
  assert.throws(() => calculateSolLamports(20, 0), /positive finite/);
});

test("prepares buy and reverse-sell quotes without executing", async () => {
  const executor = fakeExecutor();
  const riskManager = {
    canOpen: async request => {
      assert.equal(request.mint, TOKEN);
      assert.ok(request.costUsd <= 20);
      return { ok: true };
    }
  };
  const coordinator = new TradeCoordinator({
    executor, riskManager, mintSafetyChecker: fakeMintSafetyChecker(), walletAddress: WALLET
  });

  const plan = await coordinator.prepareEntry({
    token: { address: TOKEN, eligible: true },
    solUsdPrice: 200
  });

  assert.equal(plan.mode, "QUOTE_ONLY");
  assert.equal(plan.liveExecution, false);
  assert.equal(plan.tradeSizeUsd, 20);
  assert.equal(plan.inputLamports, "100000000");
  assert.equal(plan.estimatedTokenOut, "987654321");
  assert.equal(plan.estimatedSolBack, "123456789");
  assert.equal(plan.mintSafety.safeForPreflight, true);
  assert.equal(executor.calls.length, 2);
  assert.equal(executor.calls[0].inputMint, SOL_MINT);
  assert.equal(executor.calls[1].outputMint, SOL_MINT);
});

test("does not quote a token rejected by risk controls", async () => {
  const executor = fakeExecutor();
  const coordinator = new TradeCoordinator({
    executor,
    mintSafetyChecker: fakeMintSafetyChecker(),
    riskManager: { canOpen: async () => ({ ok: false, reason: "MAX_OPEN_POSITIONS" }) },
    walletAddress: WALLET
  });

  await assert.rejects(
    coordinator.prepareEntry({
      token: { address: TOKEN, eligible: true },
      solUsdPrice: 200
    }),
    /RISK_REJECTED: MAX_OPEN_POSITIONS/
  );
  assert.equal(executor.calls.length, 0);
});

test("rejects ineligible tokens and missing reverse sell routes", async () => {
  const executor = fakeExecutor({ failReverse: true });
  const coordinator = new TradeCoordinator({
    executor,
    mintSafetyChecker: fakeMintSafetyChecker(),
    riskManager: { canOpen: async () => ({ ok: true }) },
    walletAddress: WALLET
  });

  await assert.rejects(
    coordinator.prepareEntry({
      token: { address: TOKEN, eligible: false },
      solUsdPrice: 200
    }),
    /TOKEN_NOT_ELIGIBLE/
  );
  await assert.rejects(
    coordinator.prepareEntry({
      token: { address: TOKEN, eligible: true },
      solUsdPrice: 200
    }),
    /NO_SELL_ROUTE/
  );
});


test("rejects mint safety failures before risk checks or quotes", async () => {
  const executor = fakeExecutor();
  let riskCalled = false;
  const coordinator = new TradeCoordinator({
    executor,
    mintSafetyChecker: { checkMint: async () => ({ safeForPreflight: false }) },
    riskManager: { canOpen: async () => { riskCalled = true; return { ok: true }; } },
    walletAddress: WALLET
  });

  await assert.rejects(
    coordinator.prepareEntry({
      token: { address: TOKEN, eligible: true },
      solUsdPrice: 200
    }),
    /MINT_SAFETY_CHECK_FAILED/
  );
  assert.equal(riskCalled, false);
  assert.equal(executor.calls.length, 0);
});

test("prepares an exit quote without submitting a transaction", async () => {
  const executor = fakeExecutor();
  const coordinator = new TradeCoordinator({
    executor,
    mintSafetyChecker: fakeMintSafetyChecker(),
    riskManager: { canOpen: async () => ({ ok: true }) },
    walletAddress: WALLET
  });

  const plan = await coordinator.prepareExit({
    mint: TOKEN,
    tokenAmount: "500000"
  });
  assert.equal(plan.mode, "QUOTE_ONLY");
  assert.equal(plan.liveExecution, false);
  assert.equal(plan.tokenAmount, "500000");
  assert.equal(plan.estimatedSolOut, "123456789");
  assert.equal(executor.calls.length, 1);
});

test("rejects quotes with more than five percent estimated round-trip loss", async () => {
  const executor = {
    async getOrder(request) {
      return {
        request,
        response: {
          inputMint: request.inputMint,
          outputMint: request.outputMint,
          inAmount: request.amount,
          outAmount: request.inputMint === SOL_MINT ? "987654321" : "94000000",
          requestId: "round-trip-test",
          transaction: "not-submitted"
        }
      };
    }
  };
  const coordinator = new TradeCoordinator({
    executor,
    mintSafetyChecker: fakeMintSafetyChecker(),
    riskManager: { canOpen: async () => ({ ok: true }) },
    walletAddress: WALLET
  });

  await assert.rejects(
    coordinator.prepareEntry({
      token: { address: TOKEN, eligible: true },
      solUsdPrice: 200
    }),
    /ROUND_TRIP_COST_TOO_HIGH/
  );
});
