"use strict";

/*
 * Authenticated Jupiter Trigger V2 client.
 * Reads vault and order history; the OTOCO executor separately uses its
 * authenticated request method for deposit-craft and order creation.
 */

const bs58 = require("bs58");
const nacl = require("tweetnacl");
const { Keypair } = require("@solana/web3.js");

const BASE_URL = "https://api.jup.ag/trigger/v2";

class JupiterTriggerReadOnlyClient {
  constructor({
    apiKey = process.env.JUPITER_API_KEY,
    privateKey = process.env.BS58_PRIVATE_KEY,
    expectedWallet = process.env.EXPECTED_WALLET,
    fetchImpl = globalThis.fetch,
    baseUrl = BASE_URL,
    minRequestIntervalMs = 0,
    waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms))
  } = {}) {
    if (!apiKey) throw new Error("JUPITER_API_KEY_REQUIRED");
    if (!privateKey) throw new Error("BS58_PRIVATE_KEY_REQUIRED");
    if (typeof fetchImpl !== "function") throw new Error("FETCH_UNAVAILABLE");

    try {
      const secret = bs58.decode(privateKey);
      this.wallet = Keypair.fromSecretKey(secret);
    } catch {
      throw new Error("WALLET_PRIVATE_KEY_INVALID");
    }

    this.walletAddress = this.wallet.publicKey.toBase58();
    if (expectedWallet && expectedWallet !== this.walletAddress) {
      throw new Error("EXPECTED_WALLET_MISMATCH");
    }

    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
    this.accessToken = null;
    this.refreshToken = null;
    this.accessTokenExpiresAt = null;
    this.refreshInFlight = null;
    if (!Number.isFinite(minRequestIntervalMs) || minRequestIntervalMs < 0) {
      throw new Error("TRIGGER_REQUEST_INTERVAL_INVALID");
    }
    if (typeof waitImpl !== "function") throw new Error("TRIGGER_WAIT_IMPL_REQUIRED");
    this.minRequestIntervalMs = minRequestIntervalMs;
    this.waitImpl = waitImpl;
    this.lastRequestAt = null;
    this.requestQueue = Promise.resolve();
  }

  async waitForRequestSlot() {
    const operation = this.requestQueue.then(async () => {
      if (this.lastRequestAt !== null) {
        const remaining = this.minRequestIntervalMs - (Date.now() - this.lastRequestAt);
        if (remaining > 0) await this.waitImpl(remaining);
      }
      this.lastRequestAt = Date.now();
    });
    this.requestQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }

  async request(path, { method = "GET", body, authenticated = true, retry401 = true } = {}) {
    await this.waitForRequestSlot();
    const headers = {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json"
    };
    if (authenticated) {
      if (!this.accessToken) throw new Error("TRIGGER_AUTH_REQUIRED");
      headers.Authorization = "Bearer " + this.accessToken;
    }

    const response = await this.fetch(this.baseUrl + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    if (response.status === 401 && authenticated && retry401) {
      await this.refreshSession();
      return this.request(path, { method, body, authenticated, retry401: false });
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = payload.error || payload.message || "REQUEST_FAILED";
      throw new Error("JUPITER_TRIGGER_HTTP_" + response.status + "_" + String(detail).replace(/[^A-Z0-9_]/gi, "_"));
    }
    return payload;
  }

  async refreshSession() {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      if (!this.refreshToken) {
        await this.authenticate();
        return;
      }
      try {
        const refreshed = await this.request("/auth/refresh", {
          method: "POST",
          authenticated: false,
          body: { refreshToken: this.refreshToken },
          retry401: false
        });
        if (typeof refreshed.accessToken !== "string" || !refreshed.accessToken ||
            typeof refreshed.refreshToken !== "string" || !refreshed.refreshToken) {
          throw new Error("TRIGGER_REFRESH_RESPONSE_INVALID");
        }
        this.accessToken = refreshed.accessToken;
        this.refreshToken = refreshed.refreshToken;
        this.accessTokenExpiresAt = refreshed.expiresAt || null;
      } catch (error) {
        if (String(error.message).startsWith("JUPITER_TRIGGER_HTTP_401_")) {
          await this.authenticate();
          return;
        }
        throw error;
      }
    })();
    try {
      await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }
  async authenticate() {
    const challenge = await this.request("/auth/challenge", {
      method: "POST",
      authenticated: false,
      body: { walletPubkey: this.walletAddress, type: "message" }
    });
    if (typeof challenge.challenge !== "string" || !challenge.challenge) {
      throw new Error("TRIGGER_CHALLENGE_MISSING");
    }

    const signature = nacl.sign.detached(
      new TextEncoder().encode(challenge.challenge),
      this.wallet.secretKey
    );

    const verified = await this.request("/auth/verify", {
      method: "POST",
      authenticated: false,
      body: {
        type: "message",
        walletPubkey: this.walletAddress,
        signature: bs58.encode(signature),
        authMode: "access_refresh"
      }
    });

    if (typeof verified.accessToken !== "string" || !verified.accessToken) {
      throw new Error("TRIGGER_ACCESS_TOKEN_MISSING");
    }
    if (typeof verified.refreshToken !== "string" || !verified.refreshToken) {
      throw new Error("TRIGGER_REFRESH_TOKEN_MISSING");
    }
    this.accessToken = verified.accessToken;
    this.refreshToken = verified.refreshToken;
    this.accessTokenExpiresAt = verified.expiresAt || null;
    return { walletAddress: this.walletAddress, authenticated: true };
  }

  async getVault() {
    if (!this.accessToken) throw new Error("TRIGGER_AUTH_REQUIRED");
    // Deliberately GET only. Never call /vault/register automatically.
    return this.request("/vault");
  }

  async getOrderHistory({ state = "active", mint, limit = 20, offset = 0, sort = "updated_at", dir = "desc" } = {}) {
    if (!this.accessToken) throw new Error("TRIGGER_AUTH_REQUIRED");
    if (!["active", "past"].includes(state)) throw new Error("ORDER_HISTORY_STATE_INVALID");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("ORDER_HISTORY_LIMIT_MUST_BE_1_TO_100");
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error("ORDER_HISTORY_OFFSET_INVALID");
    }
    if (!["updated_at", "created_at", "expires_at"].includes(sort)) {
      throw new Error("ORDER_HISTORY_SORT_INVALID");
    }
    if (!["asc", "desc"].includes(dir)) {
      throw new Error("ORDER_HISTORY_DIRECTION_INVALID");
    }
    const params = new URLSearchParams({
      state,
      limit: String(limit),
      offset: String(offset),
      sort,
      dir
    });
    if (mint) params.set("mint", mint);
    return this.request("/orders/history?" + params.toString());
  }

  async getAllOrderHistory({ state = "active", mint, pageSize = 100, maxPages = 10 } = {}) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error("ORDER_HISTORY_PAGE_SIZE_MUST_BE_1_TO_100");
    }
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) {
      throw new Error("ORDER_HISTORY_MAX_PAGES_MUST_BE_1_TO_100");
    }

    const orders = [];
    let reportedTotal = null;
    for (let page = 0; page < maxPages; page++) {
      // Stay within Jupiter's free-tier 1 request/second limit when paging.
      if (page > 0) await new Promise(resolve => setTimeout(resolve, 1100));
      const response = await this.getOrderHistory({
        state, mint, limit: pageSize, offset: page * pageSize,
        sort: "created_at", dir: "asc"
      });
      if (!response || !Array.isArray(response.orders)) {
        throw new Error("ORDER_HISTORY_RESPONSE_INVALID");
      }
      const total = response.pagination && response.pagination.total;
      if (total !== undefined && (!Number.isInteger(total) || total < 0)) {
        throw new Error("ORDER_HISTORY_TOTAL_INVALID");
      }
      if (total !== undefined) {
        if (reportedTotal !== null && reportedTotal !== total) {
          throw new Error("ORDER_HISTORY_TOTAL_CHANGED_DURING_PAGINATION");
        }
        reportedTotal = total;
      }
      orders.push(...response.orders);
      if (reportedTotal !== null && orders.length >= reportedTotal) {
        if (orders.length !== reportedTotal) {
          throw new Error("ORDER_HISTORY_RESULT_COUNT_MISMATCH");
        }
        return { ...response, orders, pagesRead: page + 1, complete: true };
      }
      if (response.orders.length < pageSize) {
        if (reportedTotal !== null && orders.length !== reportedTotal) {
          throw new Error("ORDER_HISTORY_RESULT_COUNT_MISMATCH");
        }
        return { ...response, orders, pagesRead: page + 1, complete: true };
      }
    }
    throw new Error("ORDER_HISTORY_PAGE_LIMIT_REACHED");
  }

  async getActiveOrders(options = {}) {
    return this.getOrderHistory({ ...options, state: "active" });
  }

  async getPastOrders(options = {}) {
    return this.getOrderHistory({ ...options, state: "past" });
  }
}

module.exports = { JupiterTriggerReadOnlyClient, BASE_URL };
