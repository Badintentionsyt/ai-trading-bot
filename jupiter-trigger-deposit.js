"use strict";

/*
 * Predator X — validate a Jupiter Trigger V2 OTOCO deposit-craft response.
 *
 * This is deliberately a local validation boundary only. It does not call
 * Jupiter, sign a transaction, submit a deposit, or create an order.
 */

const { PublicKey, VersionedTransaction } = require("@solana/web3.js");

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function publicKey(value, name) {
  if (typeof value !== "string" || !value) throw new Error(name + "_REQUIRED");
  try { return new PublicKey(value).toBase58(); }
  catch { throw new Error(name + "_INVALID"); }
}

function decodeUnsignedTransaction(encoded, expectedWallet) {
  if (typeof encoded !== "string" || !encoded || encoded.length > 200000) {
    throw new Error("DEPOSIT_TRANSACTION_INVALID");
  }
  if (!BASE64_RE.test(encoded)) throw new Error("DEPOSIT_TRANSACTION_BASE64_INVALID");

  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.toString("base64") !== encoded) {
    throw new Error("DEPOSIT_TRANSACTION_BASE64_INVALID");
  }

  let transaction;
  try { transaction = VersionedTransaction.deserialize(bytes); }
  catch { throw new Error("DEPOSIT_TRANSACTION_DESERIALIZE_FAILED"); }

  const message = transaction.message;
  const required = message.header && message.header.numRequiredSignatures;
  if (!Number.isInteger(required) || required < 1 ||
      !message.staticAccountKeys || !message.staticAccountKeys.length) {
    throw new Error("DEPOSIT_TRANSACTION_SIGNER_LAYOUT_INVALID");
  }
  if (message.staticAccountKeys[0].toBase58() !== expectedWallet) {
    throw new Error("DEPOSIT_TRANSACTION_FEE_PAYER_MISMATCH");
  }
  if (required !== 1 || transaction.signatures.length !== 1) {
    throw new Error("DEPOSIT_TRANSACTION_SIGNER_COUNT_UNSUPPORTED");
  }
  if (!transaction.signatures[0].every(byte => byte === 0)) {
    throw new Error("DEPOSIT_TRANSACTION_MUST_BE_UNSIGNED");
  }
  return transaction;
}

function validateOtocoDepositCraftResponse(response, {
  walletAddress,
  vaultAddress,
  inputMint = USDC_MINT,
  amountRaw
} = {}) {
  const wallet = publicKey(walletAddress, "WALLET");
  const vault = publicKey(vaultAddress, "VAULT");
  const mint = publicKey(inputMint, "INPUT_MINT");

  if (mint !== USDC_MINT) throw new Error("OTOCO_INPUT_MUST_BE_USDC");
  const amount = String(amountRaw == null ? "" : amountRaw);
  if (!/^\\d+$/.test(amount) || BigInt(amount) < 10000000n || BigInt(amount) > 20000000n) {
    throw new Error("OTOCO_AMOUNT_OUTSIDE_10_TO_20_USD_LIMIT");
  }
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new Error("DEPOSIT_CRAFT_RESPONSE_INVALID");
  }
  if (typeof response.requestId !== "string" || !REQUEST_ID_RE.test(response.requestId)) {
    throw new Error("DEPOSIT_REQUEST_ID_INVALID");
  }
  if (publicKey(response.receiverAddress, "DEPOSIT_RECEIVER") !== vault) {
    throw new Error("DEPOSIT_RECEIVER_VAULT_MISMATCH");
  }
  if (publicKey(response.mint, "DEPOSIT_MINT") !== mint) {
    throw new Error("DEPOSIT_MINT_MISMATCH");
  }
  if (String(response.amount) !== amount) throw new Error("DEPOSIT_AMOUNT_MISMATCH");
  if (response.tokenDecimals !== 6) throw new Error("DEPOSIT_USDC_DECIMALS_MISMATCH");

  const inputTokenAccount = publicKey(response.inputTokenAccount, "INPUT_TOKEN_ACCOUNT");
  const outputTokenAccount = publicKey(response.outputTokenAccount, "OUTPUT_TOKEN_ACCOUNT");
  const transaction = decodeUnsignedTransaction(response.transaction, wallet);

  return Object.freeze({
    status: "CRAFT_RESPONSE_VALIDATED_UNSIGNED",
    liveExecution: false,
    signed: false,
    submitted: false,
    orderCreated: false,
    requestId: response.requestId,
    walletAddress: wallet,
    vaultAddress: vault,
    inputMint: mint,
    amountRaw: amount,
    tokenDecimals: 6,
    inputTokenAccount,
    outputTokenAccount,
    transaction,
    warning: "Validated unsigned transaction only. Inspect exact instructions and obtain explicit approval before any wallet signing. Passing this result does not authorize signing or order creation."
  });
}

module.exports = { USDC_MINT, decodeUnsignedTransaction, validateOtocoDepositCraftResponse };
