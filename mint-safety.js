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
    rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
    fetchImpl = global.fetch,
    timeoutMs = 10000
  } = {}) {
    if (typeof rpcUrl !== "string" || !/^https:\/\//.test(rpcUrl)) {
      throw new Error("A valid HTTPS Solana RPC URL is required.");
    }
    if (typeof fetchImpl !== "function") {
      throw new Error("A fetch implementation is required.");
    }
    this.rpcUrl = rpcUrl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async checkMint(mint) {
    let address;
    try {
      address = new PublicKey(mint).toBase58();
    } catch {
      throw new Error("INVALID_MINT_ADDRESS");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "predator-x-mint-check",
          method: "getAccountInfo",
          params: [address, { encoding: "base64", commitment: "confirmed" }]
        }),
        signal: controller.signal
      });

      if (!response.ok) throw new Error("SOLANA_RPC_HTTP_" + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error("SOLANA_RPC_ERROR");
      if (!payload.result || !payload.result.value) {
        throw new Error("MINT_ACCOUNT_NOT_FOUND");
      }
      return parseMintAccount(payload.result.value);
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = {
  MintSafetyChecker,
  parseMintAccount,
  TOKEN_PROGRAM_ID,
  MINT_LAYOUT_SIZE
};
