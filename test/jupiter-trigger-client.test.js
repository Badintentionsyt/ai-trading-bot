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
      if (url.endsWith("/auth/verify")) return response({ accessToken: "token", refreshToken: "refresh-token" });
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
  client.accessToken = "test-token";
  await assert.rejects(client.getOrderHistory({ state: "all" }), /ORDER_HISTORY_STATE_INVALID/);
  await assert.rejects(client.getOrderHistory({ limit: 101 }), /ORDER_HISTORY_LIMIT_MUST_BE_1_TO_100/);
  await assert.rejects(client.getOrderHistory({ offset: -1 }), /ORDER_HISTORY_OFFSET_INVALID/);
});

test("refreshes a 401 session once and retries the read-only request", async () => {
  const wallet = Keypair.generate();
  const calls = [];
  let historyCalls = 0;
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/auth/challenge")) return response({ challenge: "fresh challenge" });
      if (url.endsWith("/auth/verify")) return response({
        accessToken: "access-1", refreshToken: "refresh-1", expiresAt: "2026-12-16T02:00:00.000Z"
      });
      if (url.endsWith("/auth/refresh")) {
        assert.deepEqual(JSON.parse(options.body), { refreshToken: "refresh-1" });
        return response({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: "2026-12-16T02:15:00.000Z" });
      }
      if (url.includes("/orders/history?")) {
        historyCalls++;
        if (historyCalls === 1) return response({ error: "expired" }, false, 401);
        assert.equal(options.headers.Authorization, "Bearer access-2");
        return response({ orders: [] });
      }
      throw new Error("Unexpected endpoint: " + url);
    }
  });
  await client.authenticate();
  const result = await client.getActiveOrders();
  assert.deepEqual(result.orders, []);
  assert.equal(client.accessToken, "access-2");
  assert.equal(client.refreshToken, "refresh-2");
  assert.equal(historyCalls, 2);
  assert.equal(calls.filter(x => x.url.endsWith("/auth/refresh")).length, 1);
});

test("reauthenticates with a fresh wallet challenge when refresh token is rejected", async () => {
  const wallet = Keypair.generate();
  let challengeCount = 0;
  let historyCalls = 0;
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async (url) => {
      if (url.endsWith("/auth/challenge")) return response({ challenge: "challenge-" + (++challengeCount) });
      if (url.endsWith("/auth/verify")) return response({
        accessToken: "new-access", refreshToken: "new-refresh"
      });
      if (url.endsWith("/auth/refresh")) return response({ error: "refresh rejected" }, false, 401);
      if (url.includes("/orders/history?")) {
        historyCalls++;
        if (historyCalls === 1) return response({ error: "expired access" }, false, 401);
        return response({ orders: [] });
      }
      throw new Error("Unexpected endpoint: " + url);
    }
  });
  await client.authenticate();
  client.accessToken = "expired-access";
  const result = await client.getActiveOrders();
  assert.deepEqual(result.orders, []);
  assert.equal(challengeCount, 2);
  assert.equal(client.accessToken, "new-access");
  assert.equal(client.refreshToken, "new-refresh");
});


test("reads every order-history page and reports complete pagination", async () => {
  const wallet = Keypair.generate();
  const offsets = [];
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      offsets.push(Number(parsed.searchParams.get("offset")));
      const offset = Number(parsed.searchParams.get("offset"));
      if (offset === 0) return response({ orders: [{ id: "one" }, { id: "two" }] });
      if (offset === 2) return response({ orders: [{ id: "three" }] });
      throw new Error("Unexpected offset");
    }
  });
  client.accessToken = "test-token";
  const result = await client.getAllOrderHistory({ state: "past", pageSize: 2, maxPages: 3 });
  assert.deepEqual(offsets, [0, 2]);
  assert.deepEqual(result.orders.map(order => order.id), ["one", "two", "three"]);
  assert.equal(result.pagesRead, 2);
  assert.equal(result.complete, true);
});

test("fails closed when order history exceeds the configured page limit", async () => {
  const wallet = Keypair.generate();
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async () => response({ orders: [{ id: "full-page" }] })
  });
  client.accessToken = "test-token";
  await assert.rejects(
    client.getAllOrderHistory({ pageSize: 1, maxPages: 2 }),
    /ORDER_HISTORY_PAGE_LIMIT_REACHED/
  );
});

test("validates bounded history pagination settings", async () => {
  const wallet = Keypair.generate();
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async () => response({ orders: [] })
  });
  client.accessToken = "test-token";
  await assert.rejects(client.getAllOrderHistory({ pageSize: 0 }), /ORDER_HISTORY_PAGE_SIZE_MUST_BE_1_TO_100/);
  await assert.rejects(client.getAllOrderHistory({ maxPages: 101 }), /ORDER_HISTORY_MAX_PAGES_MUST_BE_1_TO_100/);
});


test("validates documented order-history sort and direction values", async () => {
  const wallet = Keypair.generate();
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async () => response({})
  });
  client.accessToken = "test-token";
  await assert.rejects(client.getOrderHistory({ sort: "random" }), /ORDER_HISTORY_SORT_INVALID/);
  await assert.rejects(client.getOrderHistory({ dir: "sideways" }), /ORDER_HISTORY_DIRECTION_INVALID/);
});

test("uses Jupiter pagination total and fails if the total changes mid-read", async () => {
  const wallet = Keypair.generate();
  let call = 0;
  const client = new JupiterTriggerReadOnlyClient({
    apiKey: "test-api-key",
    privateKey: bs58.encode(wallet.secretKey),
    expectedWallet: wallet.publicKey.toBase58(),
    fetchImpl: async () => {
      call++;
      if (call === 1) return response({
        orders: [{ id: "one" }, { id: "two" }],
        pagination: { total: 3, limit: 2, offset: 0 }
      });
      return response({
        orders: [{ id: "three" }],
        pagination: { total: 4, limit: 2, offset: 2 }
      });
    }
  });
  client.accessToken = "test-token";
  await assert.rejects(
    client.getAllOrderHistory({ pageSize: 2, maxPages: 3 }),
    /ORDER_HISTORY_TOTAL_CHANGED_DURING_PAGINATION/
  );
});
