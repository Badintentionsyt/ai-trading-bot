"use strict";

/*
 * Predator X mint safety preflight.
 *
 * This deliberately supports only the original SPL Token program.
 * Token-2022 is rejected until extension-specific risk checks exist.
 * A clean mint is NOT proof that a token is safe or sellable.
 */

const { PublicKey } = require("@solana/web3.js");

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MINT_LAYOUT_SIZE = 82;

function readCOptionPubkey(data, offset, field) {
  const tag = data.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag !== 1) throw new Error("INVALID_" + field.toUpperCase() + "_OPTION");
  return new PublicKey(data.subarray(offset + 4, offset + 36)).toBase58();
}

function parseMintAccount(account) {
  if (!account || typeof account.owner !== "string") {
    throw new Error("MINT_ACCOUNT_NOT_FOUND");
  }

  if (account.owner !== TOKEN_PROGRAM_ID) {
    throw new Error("UNSUPPORTED_TOKEN_PROGRAM");
  }

  const encoded = account.data;
  if (!Array.isArray(encoded) || typeof encoded[0] !== "string" ||
      (encoded[1] && encoded[1] !== "base64")) {
    throw new Error("INVALID_MINT_ACCOUNT_DATA");
  }

  const data = Buffer.from(encoded[0], "base64");
  if (data.length < MINT_LAYOUT_SIZE) {
    throw new Error("MINT_ACCOUNT_TOO_SHORT");
  }

  const mintAuthority = readCOptionPubkey(data, 0, "mint_authority");
  const decimals = data.readUInt8(44);
  const initialized = data.readUInt8(45) === 1;
  const freezeAuthority = readCOptionPubkey(data, 46, "freeze_authority");

  if (!initialized) throw new Error("MINT_NOT_INITIALIZED");
  if (decimals > 18) throw new Error("UNSUPPORTED_DECIMALS");
  if (mintAuthority) throw new Error("MINT_AUTHORITY_NOT_REVOKED");
  if (freezeAuthority) throw new Error("FREEZE_AUTHORITY_NOT_REVOKED");

  return Object.freeze({
    safeForPreflight: true,
    tokenProgram: TOKEN_PROGRAM_ID,
    decimals,
    mintAuthority,
    freezeAuthority,
    warning: "Mint checks do not detect every honeypot, transfer restriction, holder concentration, or future liquidity risk."
  });
}

class MintSafetyChecker {
  constructor({
    rpcUrl = process.env.SOLANA_RPC_URL || "https://public-solana-mainnet.rpcnode.dev",
    fetchImpl = global.fetch,
    timeoutMs = 10000,
    minIntervalMs = 1100,
    waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now()
  } = {}) {
    if (typeof rpcUrl !== "string" || !/^https:\/\//.test(rpcUrl)) {
      throw new Error("A valid HTTPS Solana RPC URL is required.");
    }
    if (typeof fetchImpl !== "function") {
      throw new Error("A fetch implementation is required.");
    }
    this.rpcUrl = rpcUrl;
    this.fetchImpl = fetchImpl;
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 ||
        typeof waitImpl !== "function" || typeof now !== "function") {
      throw new Error("INVALID_RPC_RATE_LIMIT_SETTINGS");
    }
    this.timeoutMs = timeoutMs;
    this.minIntervalMs = minIntervalMs;
    this.waitImpl = waitImpl;
    this.now = now;
    this.lastRpcAt = null;
    this.rpcQueue = Promise.resolve();
  }

  rpc(method, params) {
    const operation = this.rpcQueue.then(async () => {
      if (this.lastRpcAt !== null) {
        const remaining = this.minIntervalMs - (this.now() - this.lastRpcAt);
        if (remaining > 0) await this.waitImpl(remaining);
      }
      this.lastRpcAt = this.now();
      return this.performRpc(method, params);
    });
    this.rpcQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async performRpc(method, params) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "predator-x-" + method,
          method,
          params
        }),
        signal: controller.signal
      });
      if (!response.ok) throw new Error("SOLANA_RPC_HTTP_" + response.status);
      const payload = await response.json();
      if (payload.error || !payload.result) throw new Error("SOLANA_RPC_" + method.toUpperCase() + "_FAILED");
      return payload.result;
    } finally {
      clearTimeout(timeout);
    }
  }

  async checkMint(mint) {
    let address;
    try {
      address = new PublicKey(mint).toBase58();
    } catch {
      throw new Error("INVALID_MINT_ADDRESS");
    }

    const accountResult = await this.rpc("getAccountInfo", [
      address,
      { encoding: "base64", commitment: "confirmed" }
    ]);
    if (!accountResult.value) throw new Error("MINT_ACCOUNT_NOT_FOUND");
    const mintInfo = parseMintAccount(accountResult.value);

    const [supplyResult, largestResult] = await Promise.all([
      this.rpc("getTokenSupply", [address, { commitment: "confirmed" }]),
      this.rpc("getTokenLargestAccounts", [address, { commitment: "confirmed" }])
    ]);

    const supply = supplyResult.value;
    const largest = largestResult.value;
    if (!supply || !Array.isArray(largest)) {
      throw new Error("TOKEN_DISTRIBUTION_DATA_MISSING");
    }
    const rawSupply = BigInt(supply.amount || "0");
    if (rawSupply <= 0n || Number(supply.decimals) !== mintInfo.decimals) {
      throw new Error("TOKEN_SUPPLY_INVALID");
    }
    const topAccounts = largest.map(item => {
      if (!item || !/^\d+$/.test(String(item.amount || ""))) {
        throw new Error("TOKEN_ACCOUNT_BALANCE_INVALID");
      }
      return {
        address: item.address,
        rawAmount: String(item.amount),
         supplyPercent: Number(((BigInt(item.amount) * 1000000n) / rawSupply)) / 10000
      };
    });
    const topTenAccounts = topAccounts.slice(0, 10);
    const topTenRaw = topTenAccounts.reduce((sum, item) => sum + BigInt(item.rawAmount), 0n);
    if (topTenRaw > rawSupply) throw new Error("TOKEN_ACCOUNT_TOTAL_EXCEEDS_SUPPLY");
    const topTenConcentrationPct = Number((topTenRaw * 1000000n) / rawSupply) / 10000;

    return Object.freeze({
      ...mintInfo,
      totalSupplyRaw: String(rawSupply),
      topTokenAccounts: topAccounts,
      topTenAccountConcentrationPct: Number(topTenConcentrationPct.toFixed(4)),
      concentrationWarning: topTenConcentrationPct >= 50
        ? "Top token accounts hold at least half the reported supply. These are token accounts, not verified beneficial owners; pools and exchange vaults may be included."
        : null,
      warning: "This check does not identify beneficial owners, pool vaults, honeypots, transfer restrictions, or future liquidity risk."
    });
  }
}

module.exports = {
  MintSafetyChecker,
  parseMintAccount,
  TOKEN_PROGRAM_ID,
  MINT_LAYOUT_SIZE
};
