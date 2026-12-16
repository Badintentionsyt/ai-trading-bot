"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ReadOnlyBalanceChecker, USDC_MINT, sumTokenAccounts } = require("../read-only-balance-checker");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const VAULT = "11111111111111111111111111111111";

function tokenAccounts(amounts) {
  return { value: amounts.map(amount => ({
    account: { data: { parsed: { info: { tokenAmount: { amount: String(amount), decimals: 6 } } } } }
  })) };
}

test("sums USDC token accounts using raw integer precision", () => {
  assert.deepEqual(sumTokenAccounts(tokenAccounts(["1200000", "3456789"])), {
    raw: "4656789", amount: 4.656789
  });
});

test("reads wallet and vault SOL and USDC without any write method", async () => {
  const calls = [];
  const connection = {
    async getBalance(owner) {
      calls.push(["sol", owner.toBase58()]);
      return owner.toBase58() === WALLET ? 2_000_000_000 : 500_000_000;
    },
    async getParsedTokenAccountsByOwner(owner, filter) {
      calls.push(["token", owner.toBase58(), filter.mint.toBase58()]);
      return tokenAccounts([owner.toBase58() === WALLET ? "25000000" : "5000000"]);
    }
  };
  const checker = new ReadOnlyBalanceChecker({ connection });
  const result = await checker.getWalletAndVaultBalances({
    walletAddress: WALLET,
    expectedWallet: WALLET,
    vault: { userPubkey: WALLET, vaultPubkey: VAULT }
  });
  assert.equal(result.wallet.sol, 2);
  assert.equal(result.vault.sol, 0.5);
  assert.equal(result.wallet.usdc, 25);
  assert.equal(result.vault.usdc, 5);
  assert.equal(result.combined.usdc, 30);
  assert.equal(result.combined.usdcRaw, "30000000");
  assert.equal(result.readOnly, true);
  assert.equal(result.fundsMoved, false);
  assert.ok(calls.every(call => call[0] === "sol" || call[0] === "token"));
  assert.ok(calls.filter(call => call[0] === "token").every(call => call[2] === USDC_MINT));
});

test("rejects a vault associated with a different wallet before RPC reads", async () => {
  let calls = 0;
  const connection = {
    async getBalance() { calls++; return 0; },
    async getParsedTokenAccountsByOwner() { calls++; return tokenAccounts([]); }
  };
  const checker = new ReadOnlyBalanceChecker({ connection });
  await assert.rejects(
    checker.getWalletAndVaultBalances({
      walletAddress: WALLET,
      expectedWallet: WALLET,
      vault: { userPubkey: VAULT, vaultPubkey: "SysvarRent111111111111111111111111111111111" }
    }),
    /VAULT_WALLET_MISMATCH/
  );
  assert.equal(calls, 0);
});

test("rejects malformed token account amounts", () => {
  assert.throws(() => sumTokenAccounts({ value: [{
    account: { data: { parsed: { info: { tokenAmount: { amount: "1.2", decimals: 6 } } } } }
  }] }), /TOKEN_ACCOUNT_DATA_INVALID/);
});
