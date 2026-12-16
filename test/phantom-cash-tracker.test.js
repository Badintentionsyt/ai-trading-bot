"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { USDC_MINT, aggregateUsdcBalances, transactionCashFlow, traceCashMovements } = require("../scripts/phantom-cash-tracker");

function account(owner, mint, amount, decimals = 6) {
  return { account: { data: { parsed: { info: {
    owner, mint, tokenAmount: { amount, decimals }
  } } } } };
}

test("aggregates Phantom USDC across multiple token accounts", () => {
  const owner = "wallet";
  const result = aggregateUsdcBalances([
    account(owner, USDC_MINT, "1000000"),
    account(owner, USDC_MINT, "2345678"),
    account(owner, "other-mint", "999")
  ], owner);
  assert.deepEqual(result, { raw: "3345678", usdc: 3.345678, accounts: 2 });
});

test("rejects malformed or wrong-owner USDC token account data", () => {
  assert.throws(() => aggregateUsdcBalances([account("different-wallet", USDC_MINT, "1")], "wallet"), /OWNER_MISMATCH/);
  assert.throws(() => aggregateUsdcBalances([account("wallet", USDC_MINT, "1.2")], "wallet"), /RAW_BALANCE_INVALID/);
  assert.throws(() => aggregateUsdcBalances([account("wallet", USDC_MINT, "1", 9)], "wallet"), /DECIMALS_INVALID/);
});

test("calculates native SOL and aggregate USDC movement for the expected wallet", () => {
  const tx = {
    transaction: { message: { accountKeys: [{ pubkey: { toBase58: () => "wallet" } }] } },
    meta: {
      preBalances: [2_000_000_000],
      postBalances: [1_999_995_000],
      fee: 5000,
      err: null,
      preTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: "wallet", uiTokenAmount: { amount: "1000000", decimals: 6 } },
        { accountIndex: 2, mint: "sold-token-mint", owner: "wallet", uiTokenAmount: { amount: "9000", decimals: 3 } }
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: "wallet", uiTokenAmount: { amount: "17641789", decimals: 6 } },
        { accountIndex: 2, mint: "sold-token-mint", owner: "wallet", uiTokenAmount: { amount: "0", decimals: 3 } }
      ]
    }
  };
  assert.deepEqual(transactionCashFlow(tx, "wallet"), {
    solDeltaLamports: "-5000",
    usdcDeltaRaw: "16641789",
    tokenDeltas: [
      { mint: USDC_MINT, rawDelta: "16641789", decimals: 6 },
      { mint: "sold-token-mint", rawDelta: "-9000", decimals: 3 }
    ],
    feeLamports: "5000",
    transactionError: null
  });
});

test("ignores transactions that do not include the expected wallet", () => {
  const tx = {
    transaction: { message: { accountKeys: [{ pubkey: { toBase58: () => "other" } }] } },
    meta: { preBalances: [1], postBalances: [2], preTokenBalances: [], postTokenBalances: [] }
  };
  assert.equal(transactionCashFlow(tx, "wallet"), null);
});


test("supports snapshot-only cash checks without requesting transaction history", async () => {
  const connection = {
    getSignaturesForAddress() {
      throw new Error("history lookup must not run in snapshot-only mode");
    }
  };
  const result = await traceCashMovements(connection, { toBase58: () => "wallet" }, 0);
  assert.deepEqual(result, {
    signaturesInspected: 0,
    historyLimit: 0,
    historyMayBeIncomplete: false,
    movements: [],
    snapshotOnly: true
  });
});
