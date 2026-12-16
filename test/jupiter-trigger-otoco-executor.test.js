"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const nacl = require("tweetnacl");
const {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  ComputeBudgetProgram,
  TransactionMessage,
  VersionedTransaction
} = require("@solana/web3.js");
const { buildCandidateOtocoPlan } = require("../otoco-strategy");
const {
  JupiterTriggerOtocoExecutor,
  hashOtocoPlan,
  LIVE_CONFIRMATION
} = require("../jupiter-trigger-otoco-executor");
const { USDC_MINT } = require("../jupiter-trigger-otoco");
const { SPL_TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, associatedTokenAddress } = require("../jupiter-trigger-deposit");

const ENV = {
  PREDATOR_X_LIVE_TRADING_ENABLED: "true",
  PREDATOR_X_ENTRY_PULLBACK_PERCENT: "2",
  PREDATOR_X_PARENT_SLIPPAGE_BPS: "100",
  PREDATOR_X_TP_SLIPPAGE_BPS: "150",
  PREDATOR_X_SL_SLIPPAGE_BPS: "200"
};
const TOKEN_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function makePlan(walletAddress) {
  return buildCandidateOtocoPlan({
    token: { address: TOKEN_MINT, price: 0.1 },
    walletAddress,
    env: ENV,
    now: Date.now()
  });
}

function makeUnsignedDepositTx(wallet, vaultPubkey, inputTokenAccount, outputTokenAccount) {
  const vault = new PublicKey(vaultPubkey);
  const input = new PublicKey(inputTokenAccount);
  const output = new PublicKey(outputTokenAccount);
  const vaultUsdc = new PublicKey(associatedTokenAddress(vaultPubkey, USDC_MINT, SPL_TOKEN_PROGRAM_ID));
  const outputMint = new PublicKey(TOKEN_MINT);
  const transferData = Buffer.alloc(10);
  transferData[0] = 12;
  transferData.writeBigUInt64LE(20000000n, 1);
  transferData[9] = 6;
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }),
      new TransactionInstruction({
        programId: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
        keys: [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: output, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: false },
          { pubkey: outputMint, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: new PublicKey(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false }
        ],
        data: Buffer.from([1])
      }),
      new TransactionInstruction({
        programId: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
        keys: [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: vaultUsdc, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: false },
          { pubkey: new PublicKey(USDC_MINT), isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: new PublicKey(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false }
        ],
        data: Buffer.from([1])
      }),
      new TransactionInstruction({
        programId: new PublicKey(SPL_TOKEN_PROGRAM_ID),
        keys: [
          { pubkey: input, isSigner: false, isWritable: true },
          { pubkey: new PublicKey(USDC_MINT), isSigner: false, isWritable: false },
          { pubkey: vaultUsdc, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: false }
        ],
        data: transferData
      })
    ]
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

function addUnusedRequiredSigners(encoded) {
  const transaction = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
  const message = transaction.message;
  const extraSigners = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const shift = index => index >= 1 ? index + extraSigners.length : index;
  message.staticAccountKeys = [
    message.staticAccountKeys[0],
    ...extraSigners,
    ...message.staticAccountKeys.slice(1)
  ];
  message.compiledInstructions = message.compiledInstructions.map(instruction => ({
    ...instruction,
    programIdIndex: shift(instruction.programIdIndex),
    accountKeyIndexes: instruction.accountKeyIndexes.map(shift)
  }));
  message.header = {
    ...message.header,
    numRequiredSignatures: 3,
    numReadonlySignedAccounts: 2
  };
  transaction.signatures = [new Uint8Array(64), new Uint8Array(64), new Uint8Array(64)];
  return Buffer.from(transaction.serialize()).toString("base64");
}

function fakeClient({ wallet, vaultUser, depositOverrides = {}, createResult, createError } = {}) {
  const actualWallet = wallet || Keypair.generate();
  const walletAddress = actualWallet.publicKey.toBase58();
  const vaultPubkey = Keypair.generate().publicKey.toBase58();
  const requests = [];
  const inputTokenAccount = Keypair.generate().publicKey.toBase58();
  const outputTokenAccount = associatedTokenAddress(vaultPubkey, TOKEN_MINT, SPL_TOKEN_PROGRAM_ID);
  const deposit = {
    transaction: makeUnsignedDepositTx(actualWallet, vaultPubkey, inputTokenAccount, outputTokenAccount),
    requestId: "deposit-request-123",
    receiverAddress: vaultPubkey,
    mint: USDC_MINT,
    amount: "20000000",
    tokenDecimals: 6,
    inputTokenAccount,
    outputTokenAccount,
    ...depositOverrides
  };
  const connection = {
    async getParsedAccountInfo() {
      return {
        value: {
          owner: new PublicKey(SPL_TOKEN_PROGRAM_ID),
          data: {
            parsed: {
              type: "account",
              info: {
                mint: USDC_MINT,
                owner: walletAddress,
                tokenAmount: { amount: "20000000" }
              }
            }
          }
        }
      };
    }
  };
  const client = {
    wallet: actualWallet,
    walletAddress,
    async getVault() {
      return { userPubkey: vaultUser || walletAddress, vaultPubkey };
    },
    async request(path, options) {
      requests.push({ path, options });
      if (path === "/deposit/craft") return deposit;
      if (path === "/orders/price") {
        if (createError) throw createError;
        return createResult || {
          id: "otoco-order-123",
          txSignature: "deposit-signature-123",
          depositConfirmed: true
        };
      }
      throw new Error("UNEXPECTED_PATH");
    }
  };
  return { client, connection, requests, deposit, walletAddress, vaultPubkey };
}

async function prepare(fixture, env = ENV) {
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env
  });
  const plan = makePlan(fixture.walletAddress);
  const prepared = await executor.prepare(plan);
  return { executor, plan, prepared };
}

test("normalizes extra required signer slots only when those signer keys are unused", async () => {
  const fixture = fakeClient();
  fixture.deposit.transaction = addUnusedRequiredSigners(fixture.deposit.transaction);
  const { executor, prepared } = await prepare(fixture);
  assert.equal(prepared.status, "PREPARED_REQUIRES_EXPLICIT_APPROVAL");
  const result = await executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  });
  assert.equal(result.status, "SUBMITTED");
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft", "/orders/price"]);
});

test("prepares a review without signing or creating an order when live switch is off", async () => {
  const fixture = fakeClient();
  const { executor, prepared } = await prepare(fixture, {});
  assert.equal(prepared.status, "PREPARED_REQUIRES_EXPLICIT_APPROVAL");
  assert.equal(prepared.review.amountUsd, 20);
  assert.equal(prepared.review.vault, fixture.vaultPubkey);
  assert.match(prepared.approvalHash, /^[a-f0-9]{64}$/);
  await assert.rejects(executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  }), /LIVE_TRADING_DISABLED/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("requires exact review hash and explicit confirmation before creating an order", async () => {
  const fixture = fakeClient();
  const { executor, plan, prepared } = await prepare(fixture);
  await assert.rejects(executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: "yes"
  }), /LIVE_OTOCO_CONFIRMATION_REQUIRED/);
  await assert.rejects(executor.submitPrepared(prepared.handle, {
    approvalHash: hashOtocoPlan(plan),
    confirmation: LIVE_CONFIRMATION
  }), /OTOCO_EXACT_REVIEW_APPROVAL_HASH_MISMATCH/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("validates wallet identity and vault identity before deposit crafting", async () => {
  const fixture = fakeClient({ vaultUser: "DifferentWallet111111111111111111111111111" });
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env: ENV
  });
  await assert.rejects(executor.prepare(makePlan(fixture.walletAddress)), /JUPITER_VAULT_IDENTITY_MISMATCH/);
  assert.equal(fixture.requests.length, 0);
});

test("rejects a deposit draft whose amount or receiver differs from the approved plan", async () => {
  const fixture = fakeClient({ depositOverrides: { amount: "19000000" } });
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env: ENV
  });
  await assert.rejects(executor.prepare(makePlan(fixture.walletAddress)), /DEPOSIT_AMOUNT_MISMATCH/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("rejects deposit transactions containing a program outside the allowlist", async () => {
  const wallet = Keypair.generate();
  const fixture = fakeClient({ wallet });
  const maliciousMessage = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [{
      programId: Keypair.generate().publicKey,
      keys: [],
      data: Buffer.from([1])
    }]
  }).compileToV0Message();
  fixture.deposit.transaction = Buffer.from(new VersionedTransaction(maliciousMessage).serialize()).toString("base64");
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env: ENV
  });
  await assert.rejects(executor.prepare(makePlan(fixture.walletAddress)), /DEPOSIT_INSTRUCTION_PROGRAM_UNSUPPORTED/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("rejects a pre-signed deposit draft before creating an order", async () => {
  const fixture = fakeClient();
  const signed = VersionedTransaction.deserialize(Buffer.from(fixture.deposit.transaction, "base64"));
  signed.sign([fixture.client.wallet]);
  fixture.deposit.transaction = Buffer.from(signed.serialize()).toString("base64");
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env: ENV
  });
  await assert.rejects(executor.prepare(makePlan(fixture.walletAddress)), /DEPOSIT_TRANSACTION_MUST_BE_UNSIGNED/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("submits only the exact prepared transaction and reviewed OTOCO payload", async () => {
  const fixture = fakeClient();
  const { executor, prepared } = await prepare(fixture);
  const result = await executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  });

  assert.equal(result.status, "SUBMITTED");
  assert.equal(result.orderId, "otoco-order-123");
  assert.equal(result.depositConfirmed, true);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft", "/orders/price"]);
  const createBody = fixture.requests[1].options.body;
  assert.equal(createBody.depositRequestId, "deposit-request-123");
  assert.equal(createBody.userPubkey, fixture.walletAddress);
  assert.equal(createBody.inputAmount, "20000000");
  const signed = VersionedTransaction.deserialize(Buffer.from(createBody.depositSignedTx, "base64"));
  assert.equal(signed.signatures.length, 1);
  assert.equal(nacl.sign.detached.verify(
    signed.message.serialize(),
    signed.signatures[0],
    signed.message.staticAccountKeys[0].toBytes()
  ), true);
});

test("fails closed when the source USDC account is not owned by the wallet", async () => {
  const fixture = fakeClient();
  fixture.connection.getParsedAccountInfo = async () => ({
    value: {
      owner: new PublicKey(SPL_TOKEN_PROGRAM_ID),
      data: { parsed: { type: "account", info: {
        mint: USDC_MINT,
        owner: Keypair.generate().publicKey.toBase58(),
        tokenAmount: { amount: "20000000" }
      } } }
    }
  });
  const executor = new JupiterTriggerOtocoExecutor({
    client: fixture.client, connection: fixture.connection, env: ENV
  });
  await assert.rejects(executor.prepare(makePlan(fixture.walletAddress)), /DEPOSIT_SOURCE_USDC_ACCOUNT_MISMATCH_OR_INSUFFICIENT/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft"]);
});

test("does not retry an uncertain create-order submission and consumes its prepared handle", async () => {
  const fixture = fakeClient({ createError: new Error("network timeout") });
  const { executor, prepared } = await prepare(fixture);
  const result = await executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  });
  assert.equal(result.status, "SUBMISSION_UNKNOWN");
  assert.equal(result.reason, "network timeout");
  await assert.rejects(executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  }), /OTOCO_PREPARED_HANDLE_ALREADY_USED/);
  assert.deepEqual(fixture.requests.map(item => item.path), ["/deposit/craft", "/orders/price"]);
});

test("requires a fully confirmed order response before reporting submission success", async () => {
  const fixture = fakeClient({
    createResult: { id: "order-pending", txSignature: "sig-pending", depositConfirmed: false }
  });
  const { executor, prepared } = await prepare(fixture);
  const result = await executor.submitPrepared(prepared.handle, {
    approvalHash: prepared.approvalHash,
    confirmation: LIVE_CONFIRMATION
  });
  assert.equal(result.status, "SUBMISSION_UNKNOWN");
  assert.equal(result.orderId, "order-pending");
  assert.equal(result.depositConfirmed, false);
});
