"use strict";

const { PublicKey } = require("@solana/web3.js");

const BASE_URL = "https://api.jup.ag/tokens/v2";
const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

class JupiterTokenSafetyChecker {
  constructor({
    apiKey = process.env.JUPITER_API_KEY,
    fetchImpl = global.fetch,
    baseUrl = BASE_URL,
    timeoutMs = 10000
  } = {}) {
    if (typeof fetchImpl !== "function") throw new Error("TOKEN_API_FETCH_UNAVAILABLE");
    this.apiKey = apiKey || "";
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
  }

  validateMint(mint) {
    try {
      return new PublicKey(mint).toBase58();
    } catch {
      throw new Error("INVALID_MINT_ADDRESS");
    }
  }

  async checkMints(mints) {
    if (!Array.isArray(mints) || mints.length < 1 || mints.length > 100) {
      throw new Error("TOKEN_BATCH_SIZE_MUST_BE_1_TO_100");
    }
    const addresses = [...new Set(mints.map(mint => this.validateMint(mint)))];
    const params = new URLSearchParams({ query: addresses.join(",") });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.baseUrl + "/search?" + params.toString(), {
        method: "GET",
        headers: {
          accept: "application/json",
          ...(this.apiKey ? { "x-api-key": this.apiKey } : {})
        },
        signal: controller.signal
      });
      if (!response.ok) throw new Error("JUPITER_TOKEN_API_HTTP_" + response.status);
      const payload = await response.json();
      if (!Array.isArray(payload)) throw new Error("JUPITER_TOKEN_API_RESPONSE_INVALID");

      const found = new Map();
      for (const token of payload) {
        if (!token || typeof token.id !== "string") continue;
        if (!addresses.includes(token.id)) continue;
        found.set(token.id, this.validateAudit(token));
      }
      for (const address of addresses) {
        this.cache.set(address, found.get(address) || {
          safeForPreflight: false,
          rejectionReason: "TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API"
        });
      }
      return Object.fromEntries(addresses.map(address => [address, this.cache.get(address)]));
    } finally {
      clearTimeout(timeout);
    }
  }

  validateAudit(token) {
    if (token.tokenProgram !== SPL_TOKEN_PROGRAM_ID) {
      return {
        safeForPreflight: false,
        rejectionReason: "UNSUPPORTED_TOKEN_PROGRAM",
        tokenProgram: typeof token.tokenProgram === "string" ? token.tokenProgram : null
      };
    }
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18) {
      return { safeForPreflight: false, rejectionReason: "TOKEN_DECIMALS_INVALID" };
    }
    const audit = token.audit;
    if (!audit || typeof audit !== "object") {
      return { safeForPreflight: false, rejectionReason: "TOKEN_AUDIT_DATA_MISSING" };
    }
    if (audit.isSus === true) {
      return { safeForPreflight: false, rejectionReason: "JUPITER_FLAGGED_SUSPICIOUS" };
    }
    if (audit.mintAuthorityDisabled !== true) {
      return { safeForPreflight: false, rejectionReason: "MINT_AUTHORITY_NOT_CONFIRMED_DISABLED" };
    }
    if (audit.freezeAuthorityDisabled !== true) {
      return { safeForPreflight: false, rejectionReason: "FREEZE_AUTHORITY_NOT_CONFIRMED_DISABLED" };
    }
    if (!Number.isFinite(audit.topHoldersPercentage) ||
        audit.topHoldersPercentage < 0 || audit.topHoldersPercentage > 100) {
      return { safeForPreflight: false, rejectionReason: "TOP_HOLDER_AUDIT_INVALID" };
    }

    return Object.freeze({
      safeForPreflight: true,
      tokenProgram: token.tokenProgram,
      decimals: token.decimals,
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      topHoldersPercentage: audit.topHoldersPercentage,
      concentrationWarning: audit.topHoldersPercentage >= 50
        ? "Jupiter reports top holders own at least half the supply."
        : null,
      isVerified: token.isVerified === true,
      organicScore: Number.isFinite(token.organicScore) ? token.organicScore : null,
      holderCount: Number.isFinite(token.holderCount) ? token.holderCount : null,
      warning: "Jupiter Token API audit is a screening signal, not proof a token is safe, sellable, or free of malicious market behavior."
    });
  }

  async checkMint(mint) {
    const address = this.validateMint(mint);
    if (!this.cache.has(address)) await this.checkMints([address]);
    const result = this.cache.get(address);
    if (!result || result.safeForPreflight !== true) {
      throw new Error(result?.rejectionReason || "TOKEN_AUDIT_UNAVAILABLE");
    }
    return result;
  }
}

module.exports = { JupiterTokenSafetyChecker, BASE_URL, SPL_TOKEN_PROGRAM_ID };
