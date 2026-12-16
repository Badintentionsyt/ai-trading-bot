"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MintSafetyChecker,
  parseMintAccount,
  TOKEN_PROGRAM_ID,
  MINT_LAYOUT_SIZE
} = require("../mint-safety");

function mintData({ mintAuthority = false, freezeAuthority = false, initialized = true } = {}) {
  const data = Buffer.alloc(MINT_LAYOUT_SIZE);
  data.writeUInt32LE(mintAuthority ? 1 : 0, 0);
  if (mintAuthority) Buffer.alloc(32, 7).copy(data, 4);
  data.writeUInt8(6, 44);
  data.writeUInt8(initialized ? 1 : 0, 45);
  data.writeUInt32LE(freezeAuthority ? 1 : 0, 46);
  if (freezeAuthority) Buffer.alloc(32, 9).copy(data, 50);
  return [data.toString("base64"), "base64"];
}

test("accepts a standard initialized SPL mint with both authorities revoked", () => {
  const result = parseMintAccount({
    owner: TOKEN_PROGRAM_ID,
    data: mintData()
  });
  assert.equal(result.safeForPreflight, true);
  assert.equal(result.decimals, 6);
  assert.equal(result.mintAuthority, null);
  assert.equal(result.freezeAuthority, null);
});

test("rejects mint authority that can inflate supply", () => {
  assert.throws(
    () => parseMintAccount({
      owner: TOKEN_PROGRAM_ID,
      data: mintData({ mintAuthority: true })
    }),
    /MINT_AUTHORITY_NOT_REVOKED/
  );
});

test("rejects a remaining freeze authority", () => {
  assert.throws(
    () => parseMintAccount({
      owner: TOKEN_PROGRAM_ID,
      data: mintData({ freezeAuthority: true })
    }),
    /FREEZE_AUTHORITY_NOT_REVOKED/
  );
});

test("rejects Token-2022 and uninitialized or malformed mint accounts", () => {
  assert.throws(
    () => parseMintAccount({
      owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      data: mintData()
    }),
    /UNSUPPORTED_TOKEN_PROGRAM/
  );
  assert.throws(
    () => parseMintAccount({
      owner: TOKEN_PROGRAM_ID,
      data: mintData({ initialized: false })
    }),
    /MINT_NOT_INITIALIZED/
  );
  assert.throws(
    () => parseMintAccount({
      owner: TOKEN_PROGRAM_ID,
      data: ["AA==", "base64"]
    }),
    /MINT_ACCOUNT_TOO_SHORT/
  );
});

test("queries confirmed mint account data through the configured RPC", async () => {
  let request;
  const checker = new MintSafetyChecker({
    rpcUrl: "https://rpc.example.test",
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        async json() {
          return {
            result: {
              value: {
                owner: TOKEN_PROGRAM_ID,
                data: mintData()
              }
            }
          };
        }
      };
    }
  });

  const result = await checker.checkMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(result.safeForPreflight, true);
  assert.equal(request.url, "https://rpc.example.test");
  assert.equal(request.body.method, "getAccountInfo");
  assert.equal(request.body.params[1].commitment, "confirmed");
});

test("rejects invalid mint addresses before making an RPC request", async () => {
  let called = false;
  const checker = new MintSafetyChecker({
    fetchImpl: async () => {
      called = true;
      throw new Error("should not be called");
    }
  });
  await assert.rejects(checker.checkMint("not-a-solana-mint"), /INVALID_MINT_ADDRESS/);
  assert.equal(called, false);
});
