"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  JupiterTokenSafetyChecker,
  SPL_TOKEN_PROGRAM_ID
} = require("../jupiter-token-safety");

const MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGkGZwyTDt1v";
const MINT_B = "So11111111111111111111111111111111111111112";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function token(id, overrides = {}) {
  return {
    id,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    decimals: 6,
    audit: {
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      topHoldersPercentage: 24
    },
    isVerified: false,
    organicScore: 70,
    holderCount: 1000,
    ...overrides
  };
}

function response(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

test("batches known mints into one Jupiter Token API request and caches audits", async () => {
  const calls = [];
  const checker = new JupiterTokenSafetyChecker({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response([token(MINT_A), token(MINT_B, { decimals: 9 })]);
    }
  });

  const batch = await checker.checkMints([MINT_A, MINT_B, MINT_A]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/tokens\/v2\/search\?query=/);
  assert.equal(calls[0].options.headers["x-api-key"], "test-key");
  assert.equal(Object.keys(batch).length, 2);
  assert.equal((await checker.checkMint(MINT_A)).safeForPreflight, true);
  assert.equal(calls.length, 1);
});

test("fails closed when Jupiter does not return a mint or its audit fields", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([token(MINT_A, { audit: undefined })])
  });
  await checker.checkMints([MINT_A, MINT_B]);
  await assert.rejects(checker.checkMint(MINT_A), /TOKEN_AUDIT_DATA_MISSING/);
  await assert.rejects(checker.checkMint(MINT_B), /TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API/);
});

test("rejects enabled authorities, suspicious flags, and unsupported token programs", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([
      token(MINT_A, { audit: { mintAuthorityDisabled: false, freezeAuthorityDisabled: true, topHoldersPercentage: 20 } }),
      token(MINT_B, { tokenProgram: TOKEN_2022 })
    ])
  });
  await checker.checkMints([MINT_A, MINT_B]);
  await assert.rejects(checker.checkMint(MINT_A), /MINT_AUTHORITY_NOT_CONFIRMED_DISABLED/);
  await assert.rejects(checker.checkMint(MINT_B), /UNSUPPORTED_TOKEN_PROGRAM/);

  const suspicious = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([
      token(MINT_A, { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 20, isSus: true } })
    ])
  });
  await suspicious.checkMints([MINT_A]);
  await assert.rejects(suspicious.checkMint(MINT_A), /JUPITER_FLAGGED_SUSPICIOUS/);
});

test("rejects invalid batch sizes and invalid mint addresses before network access", async () => {
  let called = false;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => { called = true; return response([]); }
  });
  await assert.rejects(checker.checkMints([]), /TOKEN_BATCH_SIZE_MUST_BE_1_TO_100/);
  await assert.rejects(checker.checkMints(["not-a-mint"]), /INVALID_MINT_ADDRESS/);
  assert.equal(called, false);
});

test("rejects malformed Token API responses and HTTP errors", async () => {
  const malformed = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ tokens: [] })
  });
  await assert.rejects(malformed.checkMints([MINT_A]), /JUPITER_TOKEN_API_RESPONSE_INVALID/);

  const failed = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ error: "denied" }, false, 403)
  });
  await assert.rejects(failed.checkMints([MINT_A]), /JUPITER_TOKEN_API_HTTP_403/);
});
