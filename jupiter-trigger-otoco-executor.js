"use strict";

const crypto = require("node:crypto");
const { PublicKey, VersionedTransaction } = require("@solana/web3.js");
const { USDC_MINT, MAX_TRADE_USD } = require("./jupiter-trigger-otoco");
const { validateOtocoDepositCraftResponse } = require("./jupiter-trigger-deposit");

const LIVE_CONFIRMATION = "I_APPROVE_THIS_EXACT_PREDATOR_X_OTOCO_ORDER";
const ALLOWED_DEPOSIT_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
]);

function hashOtocoPlan(plan) {
  if (!plan || !plan.deposit || !plan.order) throw new Error("OTOCO_PLAN_INVALID");
  return crypto.createHash("sha256")
    .update(JSON.stringify({ deposit: plan.deposit, order: plan.order, tokenProgram: plan.tokenProgram }))
    .digest("hex");
}

function validatePlan(plan, walletAddress) {
  if (!plan || plan.mode !== "OTOCO_PLAN_ONLY" || plan.liveExecution !== false ||
      plan.requiresExplicitApproval !== true) {
    throw new Error("OTOCO_PLAN_NOT_APPROVABLE");
  }
  if (plan.deposit.userAddress !== walletAddress || plan.order.userPubkey !== walletAddress) {
    throw new Error("OTOCO_PLAN_WALLET_MISMATCH");
  }
  if (plan.deposit.orderType !== "price" || plan.deposit.orderSubType !== "otoco" ||
      plan.order.orderType !== "otoco") {
    throw new Error("OTOCO_ORDER_TYPE_MISMATCH");
  }
  if (![require("./jupiter-token-safety").SPL_TOKEN_PROGRAM_ID, require("./jupiter-token-safety").TOKEN_2022_PROGRAM_ID].includes(plan.tokenProgram)) {
    throw new Error("OTOCO_TOKEN_PROGRAM_UNSUPPORTED");
  }
  if (plan.deposit.inputMint !== USDC_MINT ||
      plan.deposit.outputMint !== plan.order.outputMint ||
      plan.deposit.inputMint !== plan.order.inputMint ||
      plan.order.outputMint === USDC_MINT ||
      plan.deposit.amount !== plan.order.inputAmount ||
      !/^\d+$/.test(String(plan.deposit.amount)) ||
      BigInt(plan.deposit.amount) < 10_000_000n ||
      BigInt(plan.deposit.amount) > BigInt(MAX_TRADE_USD) * 1_000_000n ||
      plan.order.triggerMint !== plan.order.outputMint ||
      plan.order.triggerCondition !== "below") {
    throw new Error("OTOCO_PLAN_FIELDS_MISMATCH");
  }
  for (const [value, name] of [
    [plan.order.slippageBps, "PARENT"],
    [plan.order.tpSlippageBps, "TP"],
    [plan.order.slSlippageBps, "SL"]
  ]) {
    if (!Number.isInteger(value) || value < 1 || value > 500) {
      throw new Error("OTOCO_" + name + "_SLIPPAGE_OUT_OF_BOUNDS");
    }
  }
  if (!(plan.order.tpPriceUsd > plan.order.slPriceUsd) ||
      !Number.isFinite(plan.order.triggerPriceUsd) || plan.order.triggerPriceUsd <= 0 ||
      !Number.isFinite(plan.order.tpPriceUsd) || plan.order.tpPriceUsd <= 0 ||
      !Number.isFinite(plan.order.slPriceUsd) || plan.order.slPriceUsd <= 0 ||
      !Number.isSafeInteger(plan.order.expiresAt) ||
      plan.order.expiresAt <= Date.now() ||
      plan.order.expiresAt > Date.now() + 72 * 60 * 60 * 1000) {
    throw new Error("OTOCO_PRICE_OR_EXPIRY_INVALID");
  }
}

function validateDepositTransaction(deposit, vault, walletAddress, plan) {
  const validated = validateOtocoDepositCraftResponse(deposit, {
    walletAddress,
    vaultAddress: vault.vaultPubkey,
    inputMint: plan.deposit.inputMint,
    outputMint: plan.order.outputMint,
    outputTokenProgramId: plan.tokenProgram,
    amountRaw: plan.deposit.amount
  });

  const transaction = validated.transaction;
  const message = transaction.message;
  const compiled = message.compiledInstructions || [];
  if (!compiled.length) throw new Error("OTOCO_DEPOSIT_HAS_NO_INSTRUCTIONS");
  for (const instruction of compiled) {
    const programId = message.staticAccountKeys?.[instruction.programIdIndex]?.toBase58?.();
    if (!programId || !ALLOWED_DEPOSIT_PROGRAMS.has(programId)) {
      throw new Error("OTOCO_DEPOSIT_PROGRAM_NOT_ALLOWLISTED");
    }
  }
  return transaction;
}

async function validateSourceUsdcAccount(connection, deposit, walletAddress, amountRaw) {
  if (!connection || typeof connection.getParsedAccountInfo !== "function") {
    throw new Error("DEPOSIT_SOURCE_ACCOUNT_VERIFIER_REQUIRED");
  }
  const account = await connection.getParsedAccountInfo(
    new PublicKey(deposit.inputTokenAccount),
    "confirmed"
  );
  const value = account?.value;
  const parsed = value?.data?.parsed;
  const info = parsed?.info;
  const ownerProgram = value?.owner?.toBase58?.();
  if (!value || ownerProgram !== require("./jupiter-token-safety").SPL_TOKEN_PROGRAM_ID ||
      parsed?.type !== "account" || !info ||
      info.mint !== USDC_MINT || info.owner !== walletAddress ||
      String(info.tokenAmount?.amount || "") === "" ||
      !/^\\d+$/.test(String(info.tokenAmount.amount)) ||
      BigInt(String(info.tokenAmount.amount)) < BigInt(amountRaw)) {
    throw new Error("DEPOSIT_SOURCE_USDC_ACCOUNT_MISMATCH_OR_INSUFFICIENT");
  }
  return Object.freeze({
    verified: true,
    mint: info.mint,
    owner: info.owner,
    availableAmountRaw: String(info.tokenAmount.amount)
  });
}

class JupiterTriggerOtocoExecutor {
  constructor({ client, connection, env = process.env } = {}) {
    if (!client || typeof client.request !== "function" ||
        typeof client.getVault !== "function" || !client.wallet ||
        typeof client.walletAddress !== "string") {
      throw new Error("JUPITER_TRIGGER_AUTHENTICATED_CLIENT_REQUIRED");
    }
    if (!client.wallet.publicKey || client.wallet.publicKey.toBase58() !== client.walletAddress) {
      throw new Error("JUPITER_TRIGGER_WALLET_IDENTITY_MISMATCH");
    }
    this.client = client;
    this.connection = connection;
    this.env = env;
  }

  async submit(plan, { approvalHash, confirmation = this.env.PREDATOR_X_LIVE_CONFIRMATION } = {}) {
    if (this.env.PREDATOR_X_LIVE_TRADING_ENABLED !== "true") {
      throw new Error("LIVE_TRADING_DISABLED");
    }
    if (confirmation !== LIVE_CONFIRMATION) {
      throw new Error("LIVE_OTOCO_CONFIRMATION_REQUIRED");
    }
    validatePlan(plan, this.client.walletAddress);
    const expectedHash = hashOtocoPlan(plan);
    if (approvalHash !== expectedHash) throw new Error("OTOCO_APPROVAL_HASH_MISMATCH");

    const vault = await this.client.getVault();
    if (!vault || vault.userPubkey !== this.client.walletAddress ||
        typeof vault.vaultPubkey !== "string" ||
        vault.vaultPubkey === this.client.walletAddress) {
      throw new Error("JUPITER_VAULT_IDENTITY_MISMATCH");
    }

    // Crafting is unsigned. The deposit lands only when the signed transaction
    // is included in the subsequent create-order request.
    const deposit = await this.client.request("/deposit/craft", {
      method: "POST",
      body: plan.deposit
    });
    const transaction = validateDepositTransaction(
      deposit, vault, this.client.walletAddress, plan
    );
    // Verify the source account against confirmed chain state before signing.
    // No fallback to trusting Jupiter's craft response is permitted.
    const sourceAccount = await validateSourceUsdcAccount(
      this.connection, deposit, this.client.walletAddress, plan.deposit.amount
    );
    transaction.sign([this.client.wallet]);
    const depositSignedTx = Buffer.from(transaction.serialize()).toString("base64");

    // This POST submits the signed deposit and creates the OTOCO order.
    // Never retry automatically: a timeout can leave the submission outcome unknown.
    let created;
    try {
      created = await this.client.request("/orders/price", {
        method: "POST",
        body: {
          ...plan.order,
          depositRequestId: deposit.requestId,
          depositSignedTx
        }
      });
    } catch (error) {
      return {
        status: "SUBMISSION_UNKNOWN",
        depositRequestId: deposit.requestId,
        planHash: expectedHash,
        reason: String(error.message || "OTOCO_CREATE_REQUEST_FAILED").slice(0, 180),
        warning: "The signed create request may have reached Jupiter. Do not retry; reconcile order history and the deposit signature first."
      };
    }
    if (!created || typeof created.id !== "string" || !created.id ||
        typeof created.txSignature !== "string" || !created.txSignature ||
        created.depositConfirmed !== true) {
      return {
        status: "SUBMISSION_UNKNOWN",
        orderId: typeof created?.id === "string" ? created.id : null,
        depositSignature: typeof created?.txSignature === "string" ? created.txSignature : null,
        depositRequestId: deposit.requestId,
        depositConfirmed: created?.depositConfirmed === true,
        planHash: expectedHash,
        warning: "Jupiter did not confirm the complete order response. Do not retry; reconcile order history and the deposit signature first."
      };
    }
    return {
      status: "SUBMITTED",
      orderId: created.id,
      depositSignature: created.txSignature,
      depositConfirmed: true,
      sourceAccountVerified: sourceAccount.verified,
      planHash: expectedHash,
      warning: "Order submission is not a fill. Reconcile the parent and child OCO lifecycle before treating the position as protected."
    };
  }
}

module.exports = {
  JupiterTriggerOtocoExecutor,
  hashOtocoPlan,
  validatePlan,
  validateDepositTransaction,
  validateSourceUsdcAccount,
  LIVE_CONFIRMATION,
  ALLOWED_DEPOSIT_PROGRAMS
};
