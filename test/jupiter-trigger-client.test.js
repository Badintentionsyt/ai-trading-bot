"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const bs58 = require("bs58");
const nacl = require("tweetnacl");
const { Keypair } = require("@solana/web3.js");
const { JupiterTriggerReadOnlyClient } = require("../jupiter-trigger-client");

function response(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

test("authenticates by signing a message challenge and requests access_refresh", async () => {
  const wallet = Keypair.generate();
  const calls = [];
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/auth/challenge")) {
        return response({ challenge: "Sign this test challenge" });
      }
      if (url.endsWith("/auth/verify")) {
        const body = JSON.parse(options.body);
        const signature = bs58.decode(body.signature);
        assert.equal(body.authMode, "access_refresh");
        assert.equal(nacl.sign.detached.verify(
          new TextEncoder().encode("Sign this test challenge"),
          signature,
          wallet.publicKey.toBytes()
        ), true);
        return response({ accessToken: "short-lived-test-token", refreshToken: "opaque" });
      }
      throw new Error("Unexpected endpoint");
    }
  });

  const result = await client.authenticate();
  assert.equal(result.authenticated, true);
  assert.equal(result.walletAddress, wallet.publicKey.toBase58());
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test("reads the existing vault and active order history without registering or submitting", async () => {
  const wallet = Keypair.generate();
  const calls = [];
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/auth/challenge")) return response({ challenge: "challenge" });
      if (url.endsWith("/auth/verify")) return response({ accessToken: "token" });
      if (url.endsWith("/vault")) return response({ vaultPubkey: "vault-address" });
      if (url.includes("/orders/history?")) return response({ orders: [] });
      throw new Error("Unexpected endpoint: " + url);
    }
  });

  await client.authenticate();
  const vault = await client.getVault();
  const history = await client.getActiveOrders({ limit: 10 });
  const past = await client.getPastOrders({ limit: 10 });
  assert.equal(vault.vaultPubkey, "vault-address");
  assert.deepEqual(history.orders, []);
  assert.deepEqual(past.orders, []);
  assert.equal(calls.some(x => x.url.includes("state=past")), true);
  assert.equal(calls.some(x => x.url.endsWith("/vault/register")), false);
  assert.equal(calls.some(x => x.url.includes("/deposit/craft")), false);
  assert.equal(calls.some(x => x.url.endsWith("/orders/price")), false);
});

test("rejects a wallet that does not match EXPECTED_WALLET", () => {
  const wallet = Keypair.generate();
  const other = Keypair.generate();
  assert.throws(() => new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: other.publicKey.toBase58(),
    fetchImpl: async () => response({})
  }), /EXPECTED_WALLET_MISMATCH/);
});

test("validates order-history state and pagination before making requests", async () => {
  const wallet = Keypair.generate();
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async () => response({})
  });
  await client.authenticate().catch(() => {});
  assert.throws(() => client.getOrderHistory({ state: "all" }), /ORDER_HISTORY_STATE_INVALID/);
  assert.throws(() => client.getOrderHistory({ limit: 101 }), /ORDER_HISTORY_LIMIT_MUST_BE_1_TO_100/);
  assert.throws(() => client.getOrderHistory({ offset: -1 }), /ORDER_HISTORY_OFFSET_INVALID/);
});
