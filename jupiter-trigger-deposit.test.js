"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } = require("@solana/web3.js");
const { USDC_MINT, validateOtocoDepositCraftResponse } = require("./jupiter-trigger-deposit");

function fixture() {
  const wallet = Keypair.generate();
  const vault = Keypair.generate().publicKey;
  const inputTokenAccount = Keypair.generate().publicKey;
  const outputTokenAccount = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: vault,
      lamports: 1
    })]
  }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  return {
    wallet,
    vault,
    inputTokenAccount,
    outputTokenAccount,
    response: {
      transaction: Buffer.from(transaction.serialize()).toString("base64"),
      requestId: "01234567-89ab-cdef-0123-456789abcdef",
      receiverAddress: vault.toBase58(),
      mint: USDC_MINT,
      amount: "20000000",
      tokenDecimals: 6,
      inputTokenAccount: inputTokenAccount.toBase58(),
      outputTokenAccount: outputTokenAccount.toBase58()
    }
  };
}

test("validates a correctly bound unsigned OTOCO deposit-craft response", () => {
  const f = fixture();
  const result = validateOtocoDepositCraftResponse(f.response, {
    walletAddress: f.wallet.publicKey.toBase58(),
    vaultAddress: f.vault.toBase58(),
    amountRaw: "20000000"
  });
  assert.equal(result.status, "CRAFT_RESPONSE_VALIDATED_UNSIGNED");
  assert.equal(result.signed, false);
  assert.equal(result.submitted, false);
  assert.equal(result.orderCreated, false);
  assert.equal(result.transaction.message.staticAccountKeys[0].toBase58(), f.wallet.publicKey.toBase58());
});

test("rejects a response bound to a different vault", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    walletAddress: f.wallet.publicKey.toBase58(),
    vaultAddress: Keypair.generate().publicKey.toBase58(),
    amountRaw: "20000000"
  }), /DEPOSIT_RECEIVER_VAULT_MISMATCH/);
});

test("rejects mismatched amount and mint", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    walletAddress: f.wallet.publicKey.toBase58(),
    vaultAddress: f.vault.toBase58(),
    amountRaw: "15000000"
  }), /DEPOSIT_AMOUNT_MISMATCH/);
  const wrongMint = { ...f.response, mint: Keypair.generate().publicKey.toBase58() };
  assert.throws(() => validateOtocoDepositCraftResponse(wrongMint, {
    walletAddress: f.wallet.publicKey.toBase58(),
    vaultAddress: f.vault.toBase58(),
    amountRaw: "20000000"
  }), /DEPOSIT_MINT_MISMATCH/);
});

test("rejects an unexpected fee payer and a pre-signed transaction", () => {
  const f = fixture();
  assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
    walletAddress: Keypair.generate().publicKey.toBase58(),
    vaultAddress: f.vault.toBase58(),
    amountRaw: "20000000"
  }), /DEPOSIT_TRANSACTION_FEE_PAYER_MISMATCH/);

  const tx = VersionedTransaction.deserialize(Buffer.from(f.response.transaction, "base64"));
  tx.sign([f.wallet]);
  const signedResponse = { ...f.response, transaction: Buffer.from(tx.serialize()).toString("base64") };
  assert.throws(() => validateOtocoDepositCraftResponse(signedResponse, {
    walletAddress: f.wallet.publicKey.toBase58(),
    vaultAddress: f.vault.toBase58(),
    amountRaw: "20000000"
  }), /DEPOSIT_TRANSACTION_MUST_BE_UNSIGNED/);
});

test("enforces the 10-to-20 USDC notional", () => {
  const f = fixture();
  for (const amountRaw of ["9999999", "20000001", "0", "not-a-number"]) {
    assert.throws(() => validateOtocoDepositCraftResponse(f.response, {
      walletAddress: f.wallet.publicKey.toBase58(),
      vaultAddress: f.vault.toBase58(),
      amountRaw
    }), /OTOCO_AMOUNT_OUTSIDE_10_TO_20_USD_LIMIT/);
  }
});
