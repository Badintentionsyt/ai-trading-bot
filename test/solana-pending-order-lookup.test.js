"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PublicKey } = require("@solana/web3.js");
const { USDC_MINT, NO_SUBMISSION_GRACE_MS, sumOwnedMintBalances, resolveSolanaRpcUrl, createSolanaPendingOrderLookup } = require("../solana-pending-order-lookup");
const wallet = new PublicKey("11111111111111111111111111111111").toBase58();
const tokenMint = new PublicKey("So11111111111111111111111111111111111111112").toBase58();
const signature = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const entry = { orderId: signature, walletAddress: wallet, mint: tokenMint, costUsd: 20 };
function connection(status, transaction) {
  return {
    async getSignatureStatuses(signatures, options) { assert.deepEqual(signatures, [signature]); assert.equal(options.searchTransactionHistory, true); return { value: [status] }; },
    async getTransaction(sig, options) { assert.equal(sig, signature); assert.equal(options.commitment, "finalized"); return transaction; },
    async getSignaturesForAddress() { return []; }
  };
}
test("sums wallet-owned token balances using exact integers", () => {
  assert.deepEqual(sumOwnedMintBalances([
    { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "10", decimals: 9 } },
    { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "20", decimals: 9 } },
    { mint: tokenMint, owner: "other", uiTokenAmount: { amount: "99", decimals: 9 } }
  ], tokenMint, wallet), { amount: 30n, decimals: 9 });
});
test("rejects malformed balances and decimal conflicts", () => {
  assert.throws(() => sumOwnedMintBalances([{ mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1.2", decimals: 9 } }], tokenMint, wallet), /BALANCE_INVALID/);
  assert.throws(() => sumOwnedMintBalances([
    { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1", decimals: 9 } },
    { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1", decimals: 6 } }
  ], tokenMint, wallet), /DECIMALS_CONFLICT/);
});
test("requires a valid configured RPC or injected connection", () => {
  assert.equal(createSolanaPendingOrderLookup({ rpcUrl: "" }), null);
  assert.throws(() => createSolanaPendingOrderLookup({ rpcUrl: "ftp://invalid" }), /RPC_URL_INVALID/);
  assert.throws(() => createSolanaPendingOrderLookup({ connection: {} }), /CONNECTION_INVALID/);
});
test("keeps absent signature unresolved and non-final signature active", async () => {
  const absent = createSolanaPendingOrderLookup({ connection: connection(null, null) });
  assert.deepEqual(await absent(entry), { status: "NOT_FOUND" });
  const active = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "confirmed" }, null) });
  assert.deepEqual(await active(entry), { status: "OPEN" });
});
test("keeps finalized transaction missing from RPC unresolved", async () => {
  const lookup = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, null) });
  assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
});
test("does not reconstruct a fill when transaction signer metadata is missing", async () => {
  const tx = {
    transaction: { message: { accountKeys: [wallet] } },
    meta: {
      err: null,
      preTokenBalances: [
        { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }
      ],
      postTokenBalances: [
        { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
        { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "2000000000", decimals: 9 } }
      ]
    }
  };
  const lookup = createSolanaPendingOrderLookup({
    connection: connection({ confirmationStatus: "finalized" }, tx)
  });
  assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
});

test("does not release a finalized failed transaction without wallet signer proof", async () => {
  const tx = { transaction: { message: { accountKeys: [wallet] } }, meta: { err: { InstructionError: [1, "Custom"] } } };
  const lookup = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, tx) });
  assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
});

test("rejects malformed transaction error metadata as failed proof", async () => {
  for (const err of [undefined, "InstructionError", false, [], {}, { NotARealError: true }, { InstructionError: [1, "Custom"], BlockhashNotFound: null }, { InstructionError: "bad" }, { InstructionError: [-1, "Custom"] }, { InstructionError: [1] }, { InstructionError: [1, []] }, { InstructionError: [1, {}] }]) {
    const tx = {
      transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } },
      meta: { err }
    };
    const lookup = createSolanaPendingOrderLookup({
      connection: connection({ confirmationStatus: "finalized" }, tx)
    });
    assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
  }
});

test("classifies finalized failed transaction as definitive no-fill", async () => {
  const lookup = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, {
    transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } },
    meta: { err: { InstructionError: [1, "Custom"] } }
  }) });
  assert.deepEqual(await lookup(entry), {
    status: "FAILED_NO_FILL",
    orderId: signature,
    refundConfirmed: true,
    final: true,
    reconciliationEvidence: {
      type: "FINALIZED_FAILED_TRANSACTION_NO_FILL",
      commitment: "finalized",
      signature,
      walletSignerVerified: true,
      transactionFailed: true,
      matchingFillCount: 0
    }
  });
});
test("reconstructs finalized fill from wallet-owned USDC and token deltas", async () => {
  const tx = { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } }, meta: { err: null,
    preTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1000000000", decimals: 9 } }
    ],
    postTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "3000000000", decimals: 9 } }
    ]
  }};
  const lookup = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, tx) });
  const result = await lookup(entry);
  assert.equal(result.status, "FILLED");
  assert.equal(result.fill.mint, tokenMint);
  assert.equal(result.fill.costUsd, 20);
  assert.equal(result.fill.tokenAmount, "2000000000");
  assert.equal(result.fill.entryPrice, 10);
});
test("fails closed for missing deltas, wrong direction, invalid wallet and RPC errors", async () => {
  const badTxs = [
    { meta: { err: null, preTokenBalances: [], postTokenBalances: [] } },
    { meta: { err: null,
      preTokenBalances: [{ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }],
      postTokenBalances: [{ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "110000000", decimals: 6 } }] } },
    { meta: { err: null,
      preTokenBalances: [{ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }],
      postTokenBalances: [
        { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "79000000", decimals: 6 } },
        { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1000000000", decimals: 9 } }
      ] } }
  ];
  for (const tx of badTxs) {
    const lookup = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, tx) });
    assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
  }
  const invalidWallet = createSolanaPendingOrderLookup({ connection: connection({ confirmationStatus: "finalized" }, { meta: { err: null } }) });
  assert.deepEqual(await invalidWallet({ ...entry, walletAddress: "bad" }), { status: "UNRESOLVED" });
  const offline = createSolanaPendingOrderLookup({ connection: { async getSignatureStatuses() { throw new Error("offline"); }, async getTransaction() {} } });
  assert.deepEqual(await offline(entry), { status: "UNRESOLVED" });
});

test("rejects absent and blank reconciliation entries before making RPC calls", async () => {
  const rpc = {
    async getSignatureStatuses() { throw new Error("must not query RPC"); },
    async getTransaction() { throw new Error("must not query RPC"); },
    async getSignaturesForAddress() { throw new Error("must not query RPC"); }
  };
  const lookup = createSolanaPendingOrderLookup({ connection: rpc });
  assert.deepEqual(await lookup(null), { status: "UNRESOLVED" });
  assert.deepEqual(await lookup({ orderId: "" }), { status: "UNRESOLVED" });
  assert.deepEqual(await lookup({ orderId: "   " }), { status: "UNRESOLVED" });
});

test("covers ambiguous finalized balance shapes and spend limits without releasing exposure", async () => {
  assert.deepEqual(sumOwnedMintBalances(null, tokenMint, wallet), { amount: 0n, decimals: null });
  assert.deepEqual(sumOwnedMintBalances([null, { mint: "other", owner: wallet }], tokenMint, wallet),
    { amount: 0n, decimals: null });

  const lookupFor = transaction => createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [{ confirmationStatus: "finalized" }] }; },
      async getTransaction() { return transaction; }
    }
  });

  const missingStatus = createSolanaPendingOrderLookup({
    connection: { async getSignatureStatuses() { return null; }, async getTransaction() { throw new Error("unexpected"); } }
  });
  assert.deepEqual(await missingStatus(entry), { status: "NOT_FOUND" });
  assert.equal((await missingStatus({ ...entry, orderId: 42 })).status, "UNRESOLVED");

  const usdc = amount => ({ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const token = (amount, decimals = 9) => ({ mint: tokenMint, owner: wallet, uiTokenAmount: { amount: String(amount), decimals } });
  const tx = (preTokenBalances, postTokenBalances) => ({ meta: { err: null, preTokenBalances, postTokenBalances } });

  const decimalConflict = lookupFor(tx(
    [usdc(100000000), token(0, 9)],
    [usdc(80000000), token(2000000000, 6)]
  ));
  assert.deepEqual(await decimalConflict(entry), { status: "UNRESOLVED" });

  const noTokenDecimals = lookupFor(tx(
    [usdc(100000000)],
    [usdc(80000000)]
  ));
  assert.deepEqual(await noTokenDecimals(entry), { status: "UNRESOLVED" });

  const noTokenIncrease = lookupFor(tx(
    [usdc(100000000), token(2000000000)],
    [usdc(80000000), token(1000000000)]
  ));
  assert.deepEqual(await noTokenIncrease(entry), { status: "UNRESOLVED" });

  const excessiveSpend = lookupFor(tx(
    [usdc(100000000)],
    [usdc(79000000), token(1000000000)]
  ));
  assert.deepEqual(await excessiveSpend(entry), { status: "UNRESOLVED" });

  const invalidMint = lookupFor(tx([], []));
  assert.deepEqual(await invalidMint({ ...entry, mint: "not-a-mint" }), { status: "UNRESOLVED" });
});


test("rejects non-array RPC balance collections rather than interpreting them as empty", () => {
  for (const balances of [{}, "not-an-array", 42]) {
    assert.throws(() => sumOwnedMintBalances(balances, tokenMint, wallet),
      /TOKEN_BALANCE_LIST_INVALID/);
  }
});

test("rejects matching balance rows with missing or out-of-range raw token metadata", () => {
  for (const uiTokenAmount of [
    {},
    { amount: 1, decimals: 9 },
    { amount: "1", decimals: -1 },
    { amount: "1", decimals: 19 },
    { amount: "", decimals: 9 }
  ]) {
    assert.throws(() => sumOwnedMintBalances([
      { mint: tokenMint, owner: wallet, uiTokenAmount }
    ], tokenMint, wallet), /BALANCE_INVALID/);
  }
});

test("keeps empty signature status collections and absent transaction metadata unresolved", async () => {
  const emptyStatuses = createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [] }; },
      async getTransaction() { throw new Error("must not fetch transaction"); }
    }
  });
  assert.deepEqual(await emptyStatuses(entry), { status: "UNRESOLVED" });

  const missingMeta = createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [{ confirmationStatus: "finalized" }] }; },
      async getTransaction() { return {}; }
    }
  });
  assert.deepEqual(await missingMeta(entry), { status: "UNRESOLVED" });
});


test("reconciliation rejects non-canonical USDC decimals, invalid spend caps and unsafe integer conversion", async () => {
  const lookupFor = transaction => createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [{ confirmationStatus: "finalized" }] }; },
      async getTransaction() { return transaction; }
    }
  });
  const usdc = (amount, decimals = 6) => ({
    mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: String(amount), decimals }
  });
  const tokenBalance = amount => ({
    mint: tokenMint, owner: wallet, uiTokenAmount: { amount: String(amount), decimals: 9 }
  });
  const tx = (preTokenBalances, postTokenBalances) => ({
    meta: { err: null, preTokenBalances, postTokenBalances }
  });
  const invalidDecimals = lookupFor(tx(
    [usdc(100000000, 9), tokenBalance(0)],
    [usdc(80000000, 9), tokenBalance(2000000000)]
  ));
  assert.deepEqual(await invalidDecimals(entry), { status: "UNRESOLVED" });

  const unsafeInteger = lookupFor(tx(
    [usdc("900719925474099300"), tokenBalance(0)],
    [usdc("900719925374099300"), tokenBalance("9007199254740993")]
  ));
  assert.deepEqual(await unsafeInteger({ ...entry, costUsd: 1000000000 }), { status: "UNRESOLVED" });

  const invalidCap = lookupFor(tx(
    [usdc(100000000), tokenBalance(0)],
    [usdc(80000000), tokenBalance(2000000000)]
  ));
  assert.deepEqual(await invalidCap({ ...entry, costUsd: Number.NaN }), { status: "UNRESOLVED" });
});


test("reconciliation rejects malformed RPC status envelopes and missing balance arrays safely", async () => {
  for (const statusResponse of [{}, { value: null }, { value: [] }, { value: "malformed" }]) {
    const lookup = createSolanaPendingOrderLookup({
      connection: {
        async getSignatureStatuses() { return statusResponse; },
        async getTransaction() { throw new Error("must not fetch"); }
      }
    });
    assert.deepEqual(await lookup(entry), { status: "UNRESOLVED" });
  }
  const absent = createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getTransaction() { throw new Error("must not fetch"); }
    }
  });
  assert.deepEqual(await absent(entry), { status: "NOT_FOUND" });
  const malformedBalances = createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [{ confirmationStatus: "finalized" }] }; },
      async getTransaction() { return { meta: { err: null, preTokenBalances: {}, postTokenBalances: [] } }; }
    }
  });
  assert.deepEqual(await malformedBalances(entry), { status: "UNRESOLVED" });
});

test("treats incomplete transaction metadata as unresolved rather than a confirmed fill", async () => {
  const lookupFor = meta => createSolanaPendingOrderLookup({
    connection: {
      async getSignatureStatuses() { return { value: [{ confirmationStatus: "finalized" }] }; },
      async getTransaction() { return { meta }; }
    }
  });
  assert.deepEqual(await lookupFor({}).call(null, entry), { status: "UNRESOLVED" });
  assert.deepEqual(await lookupFor({ err: null }).call(null, entry), { status: "UNRESOLVED" });
  assert.deepEqual(await lookupFor({ err: null, preTokenBalances: [], postTokenBalances: {} })(entry),
    { status: "UNRESOLVED" });
  assert.deepEqual(await lookupFor({ err: null, preTokenBalances: {} , postTokenBalances: [] })(entry),
    { status: "UNRESOLVED" });
});


test("resolves the reconciliation RPC from SOLANA_RPC_URL or Helius key", () => {
  assert.equal(resolveSolanaRpcUrl({ SOLANA_RPC_URL: "https://custom-rpc.example" , HELIUS_API_KEY: "secret" }),
    "https://custom-rpc.example");
  assert.equal(resolveSolanaRpcUrl({ HELIUS_API_KEY: "key with spaces" }),
    "https://mainnet.helius-rpc.com/?api-key=key%20with%20spaces");
  assert.equal(resolveSolanaRpcUrl({}), null);
});

test("recovers a signature-less pending swap from one unique finalized wallet-history fill", async () => {
  const createdAt = "2026-12-17T00:44:50.232Z";
  const now = Date.parse("2026-12-17T01:03:21.121Z");
  const tx = { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } }, meta: { err: null,
    preTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "1000000000", decimals: 9 } }
    ],
    postTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "3000000000", decimals: 9 } }
    ]
  }};
  const foundSignature = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const intentBlockTime = Math.floor((Date.parse(createdAt) + 30_000) / 1000);
  const rpc = {
    async getSignatureStatuses() { throw new Error("exact signature lookup not expected"); },
    async getSignaturesForAddress(address, options, commitment) {
      assert.equal(address.toBase58(), wallet);
      assert.equal(options.limit, 100);
      assert.equal(commitment, "confirmed");
      return [{ signature: foundSignature, blockTime: intentBlockTime, err: null }];
    },
    async getTransaction(sig, options) {
      assert.equal(sig, foundSignature);
      assert.equal(options.commitment, "finalized");
      return tx;
    }
  };
  const lookup = createSolanaPendingOrderLookup({ connection: rpc, now: () => now });
  const result = await lookup({ walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt });
  assert.equal(result.status, "FILLED");
  assert.equal(result.fill.orderId, foundSignature);
  assert.equal(result.fill.costUsd, 20);
  assert.equal(result.fill.tokenAmount, "2000000000");
});

test("keeps a signature-less absence unresolved until the conservative expiry grace passes", async () => {
  const createdAt = "2026-12-17T00:44:50.232Z";
  const lookup = createSolanaPendingOrderLookup({
    now: () => Date.parse(createdAt) + NO_SUBMISSION_GRACE_MS - 1,
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() { return []; },
      async getTransaction() { throw new Error("must not fetch"); }
    }
  });
  assert.deepEqual(await lookup({
    walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt
  }), { status: "NOT_FOUND" });
});

test("does not guess when signature-less wallet history has zero or multiple matching fills", async () => {
  const now = Date.parse("2026-12-17T01:03:21.121Z");
  const createdAt = "2026-12-17T00:44:50.232Z";
  const tx = { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } }, meta: { err: null,
    preTokenBalances: [{ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }],
    postTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "2000000000", decimals: 9 } }
    ]
  }};
  const intentBlockTime = Math.floor((Date.parse(createdAt) + 30_000) / 1000);
  const makeLookup = signatures => createSolanaPendingOrderLookup({
    now: () => now,
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() { return signatures; },
      async getTransaction() { return tx; }
    }
  });
  const entry = { walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt };
  const noFill = await makeLookup([])(entry);
  assert.equal(noFill.status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(noFill.evidence.type, "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL");
  assert.equal(noFill.evidence.commitment, "confirmed");
  assert.equal(noFill.evidence.historyComplete, true);
  assert.equal(noFill.evidence.transactionBodiesComplete, true);
  assert.equal(noFill.evidence.matchingFillCount, 0);
  assert.ok(noFill.evidence.intentAgeMs >= NO_SUBMISSION_GRACE_MS);
  const duplicate = await makeLookup([
    { signature: "signature-one", blockTime: intentBlockTime, err: null },
    { signature: "signature-two", blockTime: intentBlockTime, err: null }
  ])(entry);
  assert.deepEqual(duplicate, { status: "UNRESOLVED", reason: "MULTIPLE_WALLET_HISTORY_FILL_MATCHES" });
});

test("ignores wallet transactions before the pending intent timestamp", async () => {
  const now = Date.parse("2026-12-17T01:03:21.121Z");
  let fetched = false;
  const lookup = createSolanaPendingOrderLookup({
    now: () => now,
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() {
        return [{ signature: "old-signature", blockTime: Math.floor(Date.parse("2026-12-17T00:40:00Z") / 1000), err: null }];
      },
      async getTransaction() { fetched = true; return null; }
    }
  });
  const result = await lookup({ walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt: "2026-12-17T00:44:50.232Z" });
  assert.equal(result.status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.evidence.historyComplete, true);
  assert.equal(result.evidence.successfulTransactionsInspected, 0);
  assert.equal(fetched, false);
});


test("recovers a delayed fill well after the reservation timestamp", async () => {
  const createdAt = "2026-12-17T00:44:50.232Z";
  const now = Date.parse("2026-12-17T01:31:35.000Z");
  const fillTime = Math.floor(Date.parse("2026-12-17T01:12:00.000Z") / 1000);
  const foundSignature = "delayed-finalized-fill";
  const tx = { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } }, meta: { err: null,
    preTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }
    ],
    postTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "2000000000", decimals: 9 } }
    ]
  }};
  const lookup = createSolanaPendingOrderLookup({
    now: () => now,
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress(address, options) {
        assert.equal(address.toBase58(), wallet);
        assert.equal(options.limit, 100);
        return [{ signature: foundSignature, blockTime: fillTime, err: null }];
      },
      async getTransaction(signature, options) {
        assert.equal(signature, foundSignature);
        assert.equal(options.commitment, "finalized");
        return tx;
      }
    }
  });
  const result = await lookup({ walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt });
  assert.equal(result.status, "FILLED");
  assert.equal(result.fill.orderId, foundSignature);
  assert.equal(result.fill.costUsd, 20);
});

test("keeps history incomplete when transaction bodies cannot be fetched", async () => {
  const lookup = createSolanaPendingOrderLookup({
    now: () => Date.parse("2026-12-17T01:31:35.000Z"),
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() {
        return [{ signature: "unavailable-tx", blockTime: Math.floor(Date.parse("2026-12-17T01:12:00Z") / 1000), err: null }];
      },
      async getTransaction() { return null; }
    }
  });
  assert.deepEqual(await lookup({
    walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt: "2026-12-17T00:44:50.232Z"
  }), { status: "UNRESOLVED", reason: "WALLET_HISTORY_TRANSACTION_INCOMPLETE" });
});


test("retries HTTP 429 wallet-history and transaction RPC calls with bounded backoff", async () => {
  const { RPC_MAX_RETRIES, RPC_TRANSACTION_BATCH_SIZE } = require("../solana-pending-order-lookup");
  assert.equal(RPC_TRANSACTION_BATCH_SIZE, 2);
  const createdAt = "2026-12-17T00:44:50.232Z";
  const now = Date.parse("2026-12-17T01:31:35.000Z");
  const fillTime = Math.floor(Date.parse("2026-12-17T01:12:00.000Z") / 1000);
  const foundSignature = "rate-limited-fill";
  const tx = { transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [wallet] } }, meta: { err: null,
    preTokenBalances: [{ mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "100000000", decimals: 6 } }],
    postTokenBalances: [
      { mint: USDC_MINT, owner: wallet, uiTokenAmount: { amount: "80000000", decimals: 6 } },
      { mint: tokenMint, owner: wallet, uiTokenAmount: { amount: "2000000000", decimals: 9 } }
    ]
  }};
  let historyCalls = 0, transactionCalls = 0;
  const delays = [];
  const lookup = createSolanaPendingOrderLookup({
    now: () => now,
    maxRpcRetries: RPC_MAX_RETRIES,
    sleep: async ms => { delays.push(ms); },
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() {
        historyCalls++;
        if (historyCalls === 1) { const error = new Error("429 Too Many Requests"); error.status = 429; throw error; }
        return [{ signature: foundSignature, blockTime: fillTime, err: null }];
      },
      async getTransaction() {
        transactionCalls++;
        if (transactionCalls === 1) { const error = new Error("rate limit"); error.statusCode = 429; throw error; }
        return tx;
      }
    }
  });
  const result = await lookup({ walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt });
  assert.equal(result.status, "FILLED");
  assert.equal(result.fill.orderId, foundSignature);
  assert.equal(historyCalls, 2);
  assert.equal(transactionCalls, 2);
  assert.deepEqual(delays, [250, 250]);
});

test("keeps reconciliation unresolved when rate limits persist beyond retry budget", async () => {
  const delays = [];
  const lookup = createSolanaPendingOrderLookup({
    now: () => Date.parse("2026-12-17T01:31:35.000Z"),
    maxRpcRetries: 2,
    sleep: async ms => { delays.push(ms); },
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getSignaturesForAddress() { const error = new Error("HTTP 429 Too Many Requests"); error.status = 429; throw error; },
      async getTransaction() { throw new Error("must not fetch transaction"); }
    }
  });
  const result = await lookup({
    walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt: "2026-12-17T00:44:50.232Z"
  });
  assert.equal(result.status, "UNRESOLVED");
  assert.deepEqual(delays, [250, 500]);
});


test("releases a missing exact signature after blockhash expiry and complete wallet-history proof", async () => {
  const createdAt = "2026-12-17T01:00:00.000Z";
  const now = Date.parse("2026-12-17T01:02:00.000Z");
  const signedEntry = { ...entry, createdAt, lastValidBlockHeight: 500, orderId: signature };
  const lookup = createSolanaPendingOrderLookup({
    now: () => now,
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getBlockHeight(commitment) { assert.equal(commitment, "finalized"); return 501; },
      async getSignaturesForAddress() { return []; },
      async getTransaction() { throw new Error("no transactions should be fetched"); }
    }
  });
  const result = await lookup(signedEntry);
  assert.equal(result.status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.evidence.type, "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL");
  assert.equal(result.evidence.signature, signature);
  assert.equal(result.evidence.lastValidBlockHeight, 500);
  assert.equal(result.evidence.observedBlockHeight, 501);
});

test("keeps a signed pending order held until its last valid block height expires", async () => {
  const lookup = createSolanaPendingOrderLookup({
    now: () => Date.parse("2026-12-17T01:02:00.000Z"),
    connection: {
      async getSignatureStatuses() { return { value: [null] }; },
      async getBlockHeight() { return 500; },
      async getSignaturesForAddress() { throw new Error("must not scan before expiry"); },
      async getTransaction() { throw new Error("must not fetch"); }
    }
  });
  assert.deepEqual(await lookup({
    ...entry, createdAt: "2026-12-17T01:00:00.000Z", lastValidBlockHeight: 500
  }), { status: "NOT_FOUND" });
});


test("reconciles a sponsored signature-less swap immediately after its blockhash expires", async () => {
  const createdAt = "2026-12-17T01:00:00.000Z";
  const now = Date.parse("2026-12-17T01:01:20.000Z");
  const lookup = createSolanaPendingOrderLookup({
    now: () => now,
    connection: {
      async getSignatureStatuses() { throw new Error("no transaction signature for sponsored order"); },
      async getBlockHeight(commitment) { assert.equal(commitment, "finalized"); return 701; },
      async getSignaturesForAddress() { return []; },
      async getTransaction() { throw new Error("no history entries"); }
    }
  });
  const result = await lookup({
    ...entry, orderId: undefined, createdAt, lastValidBlockHeight: 700
  });
  assert.equal(result.status, "CONFIRMED_NO_SUBMISSION");
  assert.equal(result.evidence.type, "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL");
  assert.equal(result.evidence.lastValidBlockHeight, 700);
  assert.equal(result.evidence.observedBlockHeight, 701);
});


test("refuses to treat malformed or unordered wallet history as complete reconciliation proof", async () => {
  const createdAt = "2026-12-17T00:44:50.232Z";
  const now = Date.parse("2026-12-17T01:31:35.000Z");
  const malformedPages = [
    [{ signature: "bad-time", blockTime: 1.5, err: null }],
    [{ signature: "negative-time", blockTime: -1, err: null }],
    [
      { signature: "newer", blockTime: 100, err: null },
      { signature: "older-then-newer", blockTime: 101, err: null }
    ],
    [
      { signature: "duplicate", blockTime: 100, err: null },
      { signature: "duplicate", blockTime: 99, err: null }
    ]
  ];
  for (const page of malformedPages) {
    const lookup = createSolanaPendingOrderLookup({
      now: () => now,
      connection: {
        async getSignatureStatuses() { return { value: [null] }; },
        async getSignaturesForAddress() { return page; },
        async getTransaction() { throw new Error("malformed history must not fetch transactions"); }
      }
    });
    assert.deepEqual(await lookup({
      walletAddress: wallet, mint: tokenMint, costUsd: 20, createdAt
    }), { status: "UNRESOLVED", reason: "WALLET_HISTORY_ORDER_OR_TIMESTAMP_INVALID" });
  }
});
