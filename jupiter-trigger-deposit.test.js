"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram
} = require("@solana/web3.js");
const {
  USDC_MINT,
  SPL_TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  validateOtocoDepositCraftResponse
} = require("./jupiter-trigger-deposit");

const OUTPUT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function fixture({ amount = "20000000", transferAmount = 20000000n, authoritySigner = true, sourceWritable = true } = {}) {
  const wallet = Keypair.generate();
  const vault = Keypair.generate().publicKey;
  const inputTokenAccount = Keypair.generate().publicKey;
  const outputTokenAccount = new PublicKey(
    associatedTokenAddress(vault.toBase58(), OUTPUT_MINT, SPL_TOKEN_PROGRAM_ID)
  );
  const vaultUsdcAccount = new PublicKey(
    associatedTokenAddress(vault.toBase58(), USDC_MINT, SPL_TOKEN_PROGRAM_ID)
  );

  const transferData = Buffer.alloc(10);
  const transferAuthority = authoritySigner ? wallet.publicKey : Keypair.generate().publicKey;
  transferData[0] = 12; // SPL Token TransferChecked
  transferData.writeBigUInt64LE(transferAmount, 1);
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
          { pubkey: outputTokenAccount, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: false },
          { pubkey: new PublicKey(OUTPUT_MINT), isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: new PublicKey(SPL_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false }
        ],
        data: Buffer.from([1])
      }),
      new TransactionInstruction({
        programId: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
        keys: [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: vaultUsdcAccount, isSigner: false, isWritable: true },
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
          { pubkey: inputTokenAccount, isSigner: false, isWritable: sourceWritable },
          { pubkey: new PublicKey(USDC_MINT), isSigner: false, isWritable: false },
          { pubkey: vaultUsdcAccount, isSigner: false, isWritable: true },
          { pubkey: transferAuthority, isSigner: authoritySigner, isWritable: false }
        ],
        data: transferData
      })
    ]
  }).compileToV0Message();

  return {
    wallet,
    vault,
    inputTokenAccount,
    outputTokenAccount,
    response: {
      transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"),
      requestId: "01234567-89ab-cdef-0123-456789abcdef",
      receiverAddress: vault.toBase58(),
      mint: USDC_MINT,
      amount,
      tokenDecimals: 6,
      inputTokenAccount: inputTokenAccount.toBase58(),
      outputTokenAccount: outputTokenAccount.toBase58()
    }
  };
}

const validationOptions = f => ({
  walletAddress: f.wallet.publicKey.toBase58(),
  vaultAddress: f.vault.toBase58(),
  outputMint: OUTPUT_MINT,
  outputTokenProgramId: SPL_TOKEN_PROGRAM_ID,
  amountRaw: "20000000"
});

test("validates a correctly bound unsigned OTOCO deposit and exact USDC transfer", () => {
  const f = fixture();
  const result = validateOtocoDepositCraftResponse(f.response, validationOptions(f));
  assert.equal(result.status, "CRAFT_RESPONSE_VALIDATED_UNSIGNED");
  assert.equal(result.instructionsValidated, true);
  assert.equal(result.instructionValidation.usdcTransferCount, 1);
  assert.equal(result.signed, false);
  assert.equal(result.submitted, false);
  assert.equal(result.orderCreated, false);
  assert.equal(result.transaction.message.staticAccountKeys[0].toBase58(), f.wallet.publicKey.toBase58());
});

test("rejects a response bound to a different vault", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    ...validationOptions(f),
    vaultAddress: Keypair.generate().publicKey.toBase58()
  }), /DEPOSIT_RECEIVER_VAULT_MISMATCH/);
});

test("rejects mismatched amount and mint", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    ...validationOptions(f),
    amountRaw: "15000000"
  }), /DEPOSIT_AMOUNT_MISMATCH/);
  const wrongMint = { ...f.response, mint: Keypair.generate().publicKey.toBase58() };
  assert.throws(() => validateOtocoDepositCraftResponse(wrongMint, validationOptions(f)), /DEPOSIT_MINT_MISMATCH/);
});

test("rejects an unexpected fee payer and a pre-signed transaction", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    ...validationOptions(f),
    walletAddress: Keypair.generate().publicKey.toBase58()
  }), /DEPOSIT_TRANSACTION_FEE_PAYER_MISMATCH/);

  const tx = VersionedTransaction.deserialize(Buffer.from(f.response.transaction, "base64"));
  tx.sign([f.wallet]);
  const signedResponse = { ...f.response, transaction: Buffer.from(tx.serialize()).toString("base64") };
  assert.throws(() => validateOtocoDepositCraftResponse(signedResponse, validationOptions(f)), /DEPOSIT_TRANSACTION_MUST_BE_UNSIGNED/);
});

test("rejects a USDC transfer with the wrong amount", () => {
  const f = fixture({ transferAmount: 19000000n });
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, validationOptions(f)), /DEPOSIT_USDC_TRANSFER_DETAILS_MISMATCH/);
});

test("rejects incorrect signer and writable privileges on the USDC transfer", () => {
  const badAuthority = fixture({ authoritySigner: false });
  assert.throws(() => validateOtocoDepositCraftResponse(
    badAuthority.response, validationOptions(badAuthority)
  ), /DEPOSIT_ACCOUNT_PRIVILEGES_INVALID_TRANSFER_AUTHORITY/);

  const badSource = fixture({ sourceWritable: false });
  assert.throws(() => validateOtocoDepositCraftResponse(
    badSource.response, validationOptions(badSource)
  ), /DEPOSIT_ACCOUNT_PRIVILEGES_INVALID_TRANSFER_SOURCE/);
});

test("rejects direct System Program transfers and unsupported instructions", () => {
  const f = fixture();
  const malicious = new TransactionMessage({
    payerKey: f.wallet.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [SystemProgram.transfer({
      fromPubkey: f.wallet.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1
    })]
  }).compileToV0Message();
  const response = { ...f.response, transaction: Buffer.from(new VersionedTransaction(malicious).serialize()).toString("base64") };
  assert.throws(() => validateOtocoDepositCraftResponse(response, validationOptions(f)), /DEPOSIT_INSTRUCTION_PROGRAM_UNSUPPORTED/);
});

test("enforces the 10-to-20 USDC notional", () => {
  const f = fixture();
  for (const amountRaw of ["9999999", "20000001", "0", "not-a-number"]) {
    assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
      ...validationOptions(f),
      amountRaw
    }), /OTOCO_AMOUNT_OUTSIDE_10_TO_20_USD_LIMIT/);
  }
});
