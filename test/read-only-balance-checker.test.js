"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ReadOnlyBalanceChecker, USDC_MINT, TOKEN_PROGRAM_IDS, resolveRpcUrl, sumTokenAccounts, sumMintTokenAccounts } = require("../read-only-balance-checker");

const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";
const VAULT = "11111111111111111111111111111111";

function tokenAccounts(amounts, owner = WALLET, mint = USDC_MINT) {
  return { value: amounts.map(amount => ({
    account: { data: { parsed: { info: { mint, owner, tokenAmount: { amount: String(amount), decimals: 6 } } } } }
  })) };
}

test("requires a dedicated HTTPS RPC endpoint and supports a Helius API key", () => {
  assert.equal(resolveRpcUrl({ rpcUrl: "https://rpc.example.test" }), "https://rpc.example.test");
  assert.equal(
    resolveRpcUrl({ rpcUrl: "", heliusApiKey: "test-key" }),
    "https://mainnet.helius-rpc.com/?api-key=test-key"
  );
  assert.throws(() => resolveRpcUrl({ rpcUrl: "http://insecure.example.test" }), /SOLANA_RPC_URL_MUST_USE_HTTPS/);
  assert.throws(() => resolveRpcUrl({ rpcUrl: "", heliusApiKey: "" }), /SOLANA_RPC_URL_REQUIRED/);
});

test("sums USDC token accounts using raw integer precision", () => {
  assert.deepEqual(sumTokenAccounts(tokenAccounts(["1200000", "3456789"])), {
    raw: "4656789", amount: 4.656789
  });
});

test("sums arbitrary-mint balances using parsed decimals and handles missing accounts", () => {
  const account = (amount, decimals) => ({
    account: { data: { parsed: { info: { tokenAmount: { amount: String(amount), decimals } } } } }
  });
  const result = sumMintTokenAccounts({ value: [account("1200", 9), account("800", 9)] });
  assert.deepEqual(result, { raw: "2000", decimals: 9, amount: 0.000002 });
  assert.deepEqual(sumMintTokenAccounts({ value: [] }), { raw: "0", decimals: null, amount: 0 });
  assert.throws(() => sumMintTokenAccounts({ value: [account("1", 6), account("2", 9)] }),
    /TOKEN_ACCOUNT_DECIMALS_MISMATCH/);
});
test("defers missing RPC configuration to the read call without crashing bot startup", async () => {
  const checker = new ReadOnlyBalanceChecker({ rpcUrl: "", heliusApiKey: "" });
  await assert.rejects(checker.getTokenBalance(WALLET, USDC_MINT), /SOLANA_RPC_URL_REQUIRED/);
});

test("reads arbitrary mint balances through read-only RPC", async () => {
  const calls = [];
  const connection = {
    async getParsedTokenAccountsByOwner(owner, filter, programId, commitment) {
      assert.equal(owner.toBase58(), WALLET);
      assert.ok(TOKEN_PROGRAM_IDS.some(id => id.equals(filter.programId)));
      assert.equal(commitment, "confirmed");
      calls.push(filter.programId.toBase58());
      return filter.programId.equals(TOKEN_PROGRAM_IDS[0]) ? tokenAccounts([]) : tokenAccounts(["25000000"]);
    }
  };
  const checker = new ReadOnlyBalanceChecker({ connection });
  const balance = await checker.getTokenBalance(WALLET, USDC_MINT);
  assert.equal(balance.raw, "25000000");
  assert.equal(balance.decimals, 6);
  assert.equal(balance.readOnly, true);
  assert.deepEqual(calls.sort(), TOKEN_PROGRAM_IDS.map(id => id.toBase58()).sort());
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
