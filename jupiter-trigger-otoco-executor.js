"use strict";

const crypto = require("node:crypto");
const { PublicKey, VersionedTransaction } = require("@solana/web3.js");
const { USDC_MINT, MAX_TRADE_USD } = require("./jupiter-trigger-otoco");
const { validateOtocoDepositCraftResponse } = require("./jupiter-trigger-deposit");
const { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require("./jupiter-token-safety");

const LIVE_CONFIRMATION = "I_APPROVE_THIS_EXACT_PREDATOR_X_OTOCO_ORDER";
const ALLOWED_DEPOSIT_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
]);

// Handles are opaque, process-local capabilities. Raw transactions and plans
// are never serialized to disk or exposed in the returned review object.
const PREPARED_HANDLES = new WeakMap();

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ":" + stableStringify(value[key])
  ).join(",") + "}";
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function hashOtocoPlan(plan) {
  if (!plan || !plan.deposit || !plan.order) throw new Error("OTOCO_PLAN_INVALID");
  return sha256(stableStringify({
    deposit: plan.deposit,
    order: plan.order,
    tokenProgram: plan.tokenProgram
  }));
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
  if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(plan.tokenProgram)) {
    throw new Error("OTOCO_TOKEN_PROGRAM_UNSUPPORTED");
  }
  if (plan.deposit.inputMint !== USDC_MINT ||
      plan.deposit.outputMint !== plan.order.outputMint ||
      plan.deposit.inputMint !== plan.order.inputMint ||
      plan.order.outputMint === USDC_MINT ||
      plan.deposit.amount !== plan.order.inputAmount ||
      !/^\\d+$/.test(String(plan.deposit.amount)) ||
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
  if (!value || ownerProgram !== SPL_TOKEN_PROGRAM_ID ||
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
    tokenAccount: deposit.inputTokenAccount,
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

  // Phase 1: craft and validate an unsigned deposit, then return a review
  // whose hash commits to the exact unsigned transaction bytes and every
  // order field. This method never signs or submits an order.
  async prepare(plan) {
    validatePlan(plan, this.client.walletAddress);
    const vault = await this.client.getVault();
    if (!vault || vault.userPubkey !== this.client.walletAddress ||
        typeof vault.vaultPubkey !== "string" ||
        vault.vaultPubkey === this.client.walletAddress) {
      throw new Error("JUPITER_VAULT_IDENTITY_MISMATCH");
    }

    const deposit = await this.client.request("/deposit/craft", {
      method: "POST",
      body: plan.deposit
    });
    const transaction = validateDepositTransaction(
      deposit, vault, this.client.walletAddress, plan
    );
    const sourceAccount = await validateSourceUsdcAccount(
      this.connection, deposit, this.client.walletAddress, plan.deposit.amount
    );
    const unsignedBytes = Buffer.from(transaction.serialize());
    const orderPayload = { ...plan.order };
    const review = deepFreeze({
      wallet: this.client.walletAddress,
      vault: vault.vaultPubkey,
      depositRequestId: deposit.requestId,
      inputMint: plan.deposit.inputMint,
      outputMint: plan.order.outputMint,
      amountRaw: plan.deposit.amount,
      amountUsd: Number(BigInt(plan.deposit.amount)) / 1_000_000,
      triggerPriceUsd: plan.order.triggerPriceUsd,
      takeProfitPriceUsd: plan.order.tpPriceUsd,
      stopLossPriceUsd: plan.order.slPriceUsd,
      parentSlippageBps: plan.order.slippageBps,
      takeProfitSlippageBps: plan.order.tpSlippageBps,
      stopLossSlippageBps: plan.order.slSlippageBps,
      expiresAt: plan.order.expiresAt,
      sourceTokenAccount: sourceAccount.tokenAccount,
      sourceBalanceRawAtReview: sourceAccount.availableAmountRaw,
      unsignedDepositTransactionSha256: sha256(unsignedBytes),
      orderPayload
    });
    const approvalHash = sha256(stableStringify(review));
    const handle = Object.freeze({});
    PREPARED_HANDLES.set(handle, {
      plan: {
        ...plan,
        deposit: { ...plan.deposit },
        order: orderPayload
      },
      vaultPubkey: vault.vaultPubkey,
      depositRequestId: deposit.requestId,
      deposit,
      transaction,
      unsignedBytes,
      review,
      approvalHash,
      consumed: false
    });
    return Object.freeze({
      handle,
      review,
      approvalHash,
      status: "PREPARED_REQUIRES_EXPLICIT_APPROVAL",
      warning: "No transaction has been signed or submitted. Approval must match this exact transaction hash and complete order review."
    });
  }

  // Phase 2: accepts only an opaque handle created by prepare() in this
  // process. A plan hash alone is never sufficient authorization.
  async submitPrepared(handle, {
    approvalHash,
    confirmation = this.env.PREDATOR_X_LIVE_CONFIRMATION
  } = {}) {
    if (this.env.PREDATOR_X_LIVE_TRADING_ENABLED !== "true") {
      throw new Error("LIVE_TRADING_DISABLED");
    }
    if (confirmation !== LIVE_CONFIRMATION) {
      throw new Error("LIVE_OTOCO_CONFIRMATION_REQUIRED");
    }
    const prepared = handle && PREPARED_HANDLES.get(handle);
    if (!prepared) throw new Error("OTOCO_PREPARED_HANDLE_INVALID");
    if (prepared.consumed) throw new Error("OTOCO_PREPARED_HANDLE_ALREADY_USED");
    if (approvalHash !== prepared.approvalHash) {
      throw new Error("OTOCO_EXACT_REVIEW_APPROVAL_HASH_MISMATCH");
    }
    validatePlan(prepared.plan, this.client.walletAddress);

    const vault = await this.client.getVault();
    if (!vault || vault.userPubkey !== this.client.walletAddress ||
        vault.vaultPubkey !== prepared.vaultPubkey) {
      throw new Error("JUPITER_VAULT_IDENTITY_CHANGED_AFTER_REVIEW");
    }
    const sourceAccount = await validateSourceUsdcAccount(
      this.connection,
      prepared.deposit,
      this.client.walletAddress,
      prepared.plan.deposit.amount
    );
    if (sourceAccount.tokenAccount !== prepared.review.sourceTokenAccount) {
      throw new Error("DEPOSIT_SOURCE_ACCOUNT_CHANGED_AFTER_REVIEW");
    }
    const currentUnsignedBytes = Buffer.from(prepared.transaction.serialize());
    if (!currentUnsignedBytes.equals(prepared.unsignedBytes) ||
        sha256(currentUnsignedBytes) !== prepared.review.unsignedDepositTransactionSha256) {
      throw new Error("OTOCO_DEPOSIT_TRANSACTION_CHANGED_AFTER_REVIEW");
    }

    // Consume before signing/network I/O. An ambiguous outcome must be
    // reconciled; this capability cannot be replayed to duplicate an order.
    prepared.consumed = true;
    prepared.transaction.sign([this.client.wallet]);
    const depositSignedTx = Buffer.from(prepared.transaction.serialize()).toString("base64");

    let created;
    try {
      created = await this.client.request("/orders/price", {
        method: "POST",
        body: {
          ...prepared.plan.order,
          depositRequestId: prepared.depositRequestId,
          depositSignedTx
        }
      });
    } catch (error) {
      return {
        status: "SUBMISSION_UNKNOWN",
        depositRequestId: prepared.depositRequestId,
        approvalHash: prepared.approvalHash,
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
        depositRequestId: prepared.depositRequestId,
        depositConfirmed: created?.depositConfirmed === true,
        approvalHash: prepared.approvalHash,
        warning: "Jupiter did not confirm the complete order response. Do not retry; reconcile order history and the deposit signature first."
      };
    }
    return {
      status: "SUBMITTED",
      orderId: created.id,
      depositSignature: created.txSignature,
      depositConfirmed: true,
      sourceAccountVerified: sourceAccount.verified,
      approvalHash: prepared.approvalHash,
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
