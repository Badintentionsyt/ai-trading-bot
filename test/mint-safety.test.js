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
  const requests = [];
  const checker = new MintSafetyChecker({
    rpcUrl: "https://rpc.example.test",
    fetchImpl: async (url, options) => {
      const request = { url, options, body: JSON.parse(options.body) };
      requests.push(request);
      const method = request.body.method;
      const result = method === "getAccountInfo"
        ? { value: { owner: TOKEN_PROGRAM_ID, data: mintData() } }
        : method === "getTokenSupply"
          ? { value: { amount: "1000000000", decimals: 6 } }
          : { value: Array.from({ length: 12 }, (_, index) => ({
              address: "largest-account-" + (index + 1),
              amount: index < 10 ? "70000000" : "50000000"
            })) };
      return {
        ok: true,
        async json() { return { result }; }
      };
    }
  });

  const result = await checker.checkMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(result.safeForPreflight, true);
  assert.equal(requests.every(request => request.url === "https://rpc.example.test"), true);
  assert.deepEqual(new Set(requests.map(request => request.body.method)), new Set(["getAccountInfo", "getTokenSupply", "getTokenLargestAccounts"]));
  assert.equal(requests.every(request => request.body.params[1].commitment === "confirmed"), true);
  assert.equal(result.topTokenAccounts.length, 12);
  assert.equal(result.topTenAccountConcentrationPct, 70);
  assert.equal(result.concentrationWarning !== null, true);
});

test("rejects inconsistent or missing token supply data", async () => {
  let call = 0;
  const checker = new MintSafetyChecker({
    fetchImpl: async (_url, options) => {
      const method = JSON.parse(options.body).method;
      call++;
      const result = method === "getAccountInfo"
        ? { value: { owner: TOKEN_PROGRAM_ID, data: mintData() } }
        : method === "getTokenSupply"
          ? { value: { amount: "0", decimals: 6 } }
          : { value: [] };
      return { ok: true, async json() { return { result }; } };
    }
  });
  await assert.rejects(
    checker.checkMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    /TOKEN_SUPPLY_INVALID/
  );
  assert.equal(call, 3);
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


test("serializes and paces concurrent public RPC calls", async () => {
  let clock = 0;
  const requestTimes = [];
  const checker = new MintSafetyChecker({
    rpcUrl: "https://rpc.example.test",
    minIntervalMs: 100,
    now: () => clock,
    waitImpl: async ms => { clock += ms; },
    fetchImpl: async (_url, options) => {
      requestTimes.push(clock);
      const method = JSON.parse(options.body).method;
      return {
        ok: true,
        async json() { return { result: { value: method } }; }
      };
    }
  });

  await Promise.all([
    checker.rpc("getAccountInfo", []),
    checker.rpc("getTokenSupply", []),
    checker.rpc("getTokenLargestAccounts", [])
  ]);
  assert.deepEqual(requestTimes, [0, 100, 200]);
});
