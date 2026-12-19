"use strict";

/*
 * Predator X — Jupiter Swap API V2 Meta-Aggregator executor.
 *
 * The scheduled bot uses /order + /execute for wallet-signed swaps. Signing
 * requires the exact live confirmation and a wallet matching EXPECTED_WALLET.
 * Jupiter handles managed landing and any JupiterZ market-maker signature.
 */

const { VersionedTransaction } = require("@solana/web3.js");
const bs58 = require("bs58");

const BASE_URL = "https://api.jup.ag/swap/v2";
const LIVE_CONFIRMATION = "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK";

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(name + " is required.");
  }
  return value.trim();
}

function normalizeLastValidBlockHeight(value) {
  if (value == null) return null;
  const parsed = typeof value === "string" && /^\d+$/.test(value)
    ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("JUPITER_LAST_VALID_BLOCK_HEIGHT_INVALID");
  }
  return parsed;
}

function validateRequestId(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 256 ||
      /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Jupiter order response is missing requestId or contains an invalid requestId.");
  }
  return value;
}

function validateRequestIdForEnvelope(value) {
  return typeof value === "string" && value.trim().length > 0 &&
    value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

function validateAmount(amount) {
  const value = String(amount);
  if (!/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new Error("Amount must be a positive integer in the token's smallest unit.");
  }
  return value;
}

function validateSignature(signature) {
  if (typeof signature !== "string" || !signature.trim()) {
    throw new Error("JUPITER_EXECUTION_SIGNATURE_INVALID");
  }
  try {
    const bytes = bs58.decode(signature);
    if (bytes.length !== 64 || bs58.encode(bytes) !== signature) {
      throw new Error("invalid");
    }
  } catch {
    throw new Error("JUPITER_EXECUTION_SIGNATURE_INVALID");
  }
  return signature;
}

function validateMint(mint, name) {
  const value = requireString(mint, name);
  // Solana public keys are base58 strings. PublicKey performs full validation.
  const { PublicKey } = require("@solana/web3.js");
  try {
    new PublicKey(value);
  } catch {
    throw new Error(name + " is not a valid Solana public key.");
  }
  return value;
}

function createKeypairFromEnvironment(env = process.env) {
  const encoded = requireString(env.BS58_PRIVATE_KEY, "BS58_PRIVATE_KEY");
  const expected = requireString(env.EXPECTED_WALLET, "EXPECTED_WALLET");
  const secret = bs58.decode(encoded);
  if (secret.length !== 64) {
    throw new Error("BS58_PRIVATE_KEY must decode to a 64-byte Solana secret key.");
  }
  const { Keypair } = require("@solana/web3.js");
  const keypair = Keypair.fromSecretKey(secret);
  if (keypair.publicKey.toBase58() !== expected) {
    throw new Error("Configured signing key does not match EXPECTED_WALLET.");
  }
  return keypair;
}

class JupiterExecutor {
  constructor({
    apiKey = process.env.JUPITER_API_KEY,
    fetchImpl = global.fetch,
    baseUrl = BASE_URL,
    timeoutMs = 15_000,
    rateLimitRetries = 3,
    retryDelayMs = 1500,
    waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now()
  } = {}) {
    this.apiKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.fetchImpl = fetchImpl;
    if (typeof baseUrl !== "string" || !baseUrl.trim()) {
      throw new Error("JUPITER_BASE_URL_INVALID");
    }
    let parsedBaseUrl;
    try {
      parsedBaseUrl = new URL(baseUrl);
    } catch {
      throw new Error("JUPITER_BASE_URL_INVALID");
    }
    if (parsedBaseUrl.protocol !== "https:" || parsedBaseUrl.username ||
        parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash) {
      throw new Error("JUPITER_BASE_URL_INVALID");
    }
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    if (typeof this.fetchImpl !== "function") {
      throw new Error("A fetch implementation is required.");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new Error("JUPITER_HTTP_TIMEOUT_INVALID");
    }
    this.timeoutMs = timeoutMs;
    if (!Number.isInteger(rateLimitRetries) || rateLimitRetries < 0 || rateLimitRetries > 5 ||
        !Number.isFinite(retryDelayMs) || retryDelayMs < 100 || retryDelayMs > 30_000 ||
        typeof waitImpl !== "function" || typeof now !== "function") {
      throw new Error("JUPITER_RATE_LIMIT_RETRY_SETTINGS_INVALID");
    }
    this.rateLimitRetries = rateLimitRetries;
    this.retryDelayMs = retryDelayMs;
    this.waitImpl = waitImpl;
    this.now = now;
    this.readNow();
  }

  readNow() {
    const value = this.now();
    if (!Number.isFinite(value)) throw new Error("JUPITER_CLOCK_INVALID");
    return value;
  }

  retryAfterMs(response, attempt) {
    const raw = response?.headers?.get?.("retry-after");
    if (raw) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.max(250, seconds * 1000));
      const date = Date.parse(raw);
      if (Number.isFinite(date)) return Math.min(30_000, Math.max(250, date - this.readNow()));
    }
    return Math.min(15_000, this.retryDelayMs * (2 ** attempt));
  }

  async fetchJsonWithTimeout(url, options = {}) {
    const startedAt = this.readNow();
    const retryableGet = String(options.method || "GET").toUpperCase() === "GET";
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      let timeout;
      const timedOut = new Promise((resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          const error = new Error("The operation was aborted (JUPITER_HTTP_TIMEOUT)");
          error.name = "AbortError";
          reject(error);
        }, this.timeoutMs);
      });
      const request = (async () => {
        const response = await this.fetchImpl(url, { ...options, signal: controller.signal });
        if (!response || typeof response !== "object" || typeof response.ok !== "boolean") {
          throw new Error("JUPITER_HTTP_RESPONSE_INVALID");
        }
        if (response.ok) {
          if (typeof response.json !== "function") throw new Error("JUPITER_HTTP_RESPONSE_BODY_INVALID");
          return { response, payload: await response.json(), durationMs: Math.max(0, this.readNow() - startedAt), attemptCount: attempt + 1 };
        }
        let payload = "";
        if (typeof response.text === "function") {
          try { payload = await response.text(); } catch { payload = ""; }
        }
        return { response, payload, durationMs: Math.max(0, this.now() - startedAt), attemptCount: attempt + 1 };
      })();
      let result;
      try {
        result = await Promise.race([request, timedOut]);
      } catch (error) {
        clearTimeout(timeout);
        const transientNetworkFailure = error?.name === "AbortError" ||
          error instanceof TypeError ||
          /ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|UND_ERR|socket hang up|fetch failed/i
            .test(String(error?.message || ""));
        if (!retryableGet || !transientNetworkFailure || attempt >= this.rateLimitRetries) {
          throw error;
        }
        await this.waitImpl(this.retryAfterMs(null, attempt));
        continue;
      } finally {
        clearTimeout(timeout);
      }
      const status = result.response.status;
      const transientHttpFailure = status === 408 || status === 425 || status === 429 ||
        (Number.isInteger(status) && status >= 500 && status <= 599);
      if (!retryableGet || !transientHttpFailure || attempt >= this.rateLimitRetries) return result;
      await this.waitImpl(this.retryAfterMs(result.response, attempt));
    }
  }

  headers(json = false) {
    return {
      ...(this.apiKey ? { "x-api-key": this.apiKey } : {}),
      accept: "application/json",
      ...(json ? { "content-type": "application/json" } : {})
    };
  }

  async getOrder({ inputMint, outputMint, amount, taker }) {
    const input = validateMint(inputMint, "inputMint");
    const output = validateMint(outputMint, "outputMint");
    if (input === output) throw new Error("Input and output mints must differ.");

    const wallet = taker == null || taker === "" ? null : validateMint(taker, "taker");
    const rawAmount = validateAmount(amount);
    const params = new URLSearchParams({
      inputMint: input,
      outputMint: output,
      amount: rawAmount,
      // web3.js v1.x supports v0 transactions; do not request v1.
      maxSupportedTransactionVersion: "0"
    });
    if (wallet) params.set("taker", wallet);

    const quoteRequest = await this.fetchJsonWithTimeout(
      this.baseUrl + "/order?" + params.toString(),
      { method: "GET", headers: this.headers() }
    );
    const { response, payload: order } = quoteRequest;

    if (!response.ok) {
      const detail = typeof order === "string" ? order : "";
      throw new Error("Jupiter /order failed (" + response.status + "): " + detail.slice(0, 300));
    }
    if (!order || typeof order !== "object" || Array.isArray(order)) {
      throw new Error("Jupiter returned an invalid order response.");
    }
    if (order.errorCode || order.errorMessage) {
      throw new Error("Jupiter order rejected: " + String(order.errorMessage || order.errorCode));
    }
    if (wallet && (!order.transaction || typeof order.transaction !== "string")) {
      throw new Error("Jupiter returned a taker order without a signable transaction.");
    }
    if (!wallet && order.transaction != null) {
      throw new Error("Jupiter quote-only response unexpectedly included a transaction.");
    }
    validateRequestId(order.requestId);
    // Bind the returned quote to the exact request before it can be considered
    // for signing. Jupiter documents these fields on the V2 /order response.
    if (order.inputMint !== input || order.outputMint !== output) {
      throw new Error("Jupiter order mint fields do not match the request.");
    }
    if (String(order.inAmount || "") !== rawAmount) {
      throw new Error("Jupiter order input amount does not match the request.");
    }
    if (!/^\d+$/.test(String(order.outAmount || "")) || BigInt(order.outAmount) <= 0n) {
      throw new Error("Jupiter order has an invalid output amount.");
    }
    const lastValidBlockHeight = normalizeLastValidBlockHeight(order.lastValidBlockHeight);
    const normalizedOrder = lastValidBlockHeight == null
      ? order : { ...order, lastValidBlockHeight };

    // Keep the exact request details alongside the response for later checks.
    return Object.freeze({
      request: Object.freeze({
        inputMint: input,
        outputMint: output,
        amount: rawAmount,
        taker: wallet
      }),
      response: Object.freeze(normalizedOrder),
      telemetry: Object.freeze({
        requestType: "QUOTE",
        attemptCount: quoteRequest.attemptCount,
        durationMs: quoteRequest.durationMs,
        httpStatus: response.status ?? null
      })
    });
  }

  async executeOrder(orderEnvelope, {
    keypair = createKeypairFromEnvironment(),
    confirmation = process.env.PREDATOR_X_LIVE_CONFIRMATION,
    onSigned = null,
    requireOnSigned = false
  } = {}) {
    if (typeof requireOnSigned !== "boolean") {
      throw new Error("JUPITER_REQUIRE_ON_SIGNED_INVALID");
    }
    if (onSigned !== null && typeof onSigned !== "function") {
      const error = new Error("JUPITER_ON_SIGNED_CALLBACK_INVALID");
      error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
      error.definitive = true;
      error.executionSubmitted = false;
      throw error;
    }
    if (requireOnSigned && typeof onSigned !== "function") {
      const error = new Error("JUPITER_SIGNED_INTENT_CALLBACK_REQUIRED");
      error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
      error.definitive = true;
      error.executionSubmitted = false;
      throw error;
    }
    if (confirmation !== LIVE_CONFIRMATION) {
      throw new Error("LIVE_EXECUTION_LOCKED: explicit confirmation is not configured.");
    }
    if (!orderEnvelope || !orderEnvelope.request || !orderEnvelope.response) {
      throw new Error("A valid order returned by getOrder is required.");
    }

    const { request, response: order } = orderEnvelope;
    if (!request || typeof request !== "object" || !order || typeof order !== "object") {
      throw new Error("JUPITER_ORDER_ENVELOPE_INVALID");
    }
    if (!request.taker) {
      throw new Error("Quote-only orders cannot be executed.");
    }
    const inputMint = validateMint(request.inputMint, "request.inputMint");
    const outputMint = validateMint(request.outputMint, "request.outputMint");
    const amount = validateAmount(request.amount);
    const taker = validateMint(request.taker, "request.taker");
    let lastValidBlockHeight;
    try {
      lastValidBlockHeight = normalizeLastValidBlockHeight(order.lastValidBlockHeight);
    } catch {
      throw new Error("JUPITER_ORDER_ENVELOPE_MISMATCH");
    }
    if (inputMint === outputMint || taker !== request.taker ||
        order.inputMint !== inputMint || order.outputMint !== outputMint ||
        String(order.inAmount || "") !== amount ||
        !/^\d+$/.test(String(order.outAmount || "")) || BigInt(order.outAmount) <= 0n ||
        !validateRequestIdForEnvelope(order.requestId) ||
        typeof order.transaction !== "string" || !order.transaction.trim()) {
      throw new Error("JUPITER_ORDER_ENVELOPE_MISMATCH");
    }
    if (typeof keypair?.publicKey?.toBase58 !== "function" ||
        keypair.publicKey.toBase58() !== taker) {
      throw new Error("Signing wallet does not match the order taker.");
    }
    // Buffer.from(base64) is permissive; reject malformed encodings before
    // deserializing so truncated or substituted transaction bytes cannot pass.
    if (order.transaction.length > 4096 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(order.transaction)) {
      throw new Error("JUPITER_TRANSACTION_BASE64_INVALID");
    }
    const transactionBytes = Buffer.from(order.transaction, "base64");
    if (!transactionBytes.length || transactionBytes.length > 1232 ||
        transactionBytes.toString("base64") !== order.transaction) {
      throw new Error("JUPITER_TRANSACTION_SIZE_OR_ENCODING_INVALID");
    }
    const transaction = VersionedTransaction.deserialize(transactionBytes);
    const message = transaction.message;
    const staticKeys = message?.staticAccountKeys || message?.accountKeys;
    const feePayer = staticKeys?.[0]?.toBase58?.();
    const requiredSignerCount = message?.header?.numRequiredSignatures;
    const requiredSignerKeys = Number.isInteger(requiredSignerCount) && requiredSignerCount > 0
      ? staticKeys.slice(0, requiredSignerCount).map(key => key?.toBase58?.())
      : [];
    if (!requiredSignerKeys.includes(taker)) {
      const error = new Error("JUPITER_TRANSACTION_TAKER_SIGNATURE_MISSING");
      error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
      error.definitive = true;
      error.executionSubmitted = false;
      throw error;
    }
    // Jupiter Swap V2 may legitimately assemble sponsored or JupiterZ RFQ
    // transactions with a fee payer other than the taker. Trust only the
    // explicit fee-payer identity returned in this exact /order response.
    if (feePayer !== taker) {
      let declaredFeePayer = null;
      try {
        declaredFeePayer = validateMint(order.signatureFeePayer, "signatureFeePayer");
      } catch {
        declaredFeePayer = null;
      }
      if (order.gasless !== true || !declaredFeePayer || declaredFeePayer !== feePayer) {
        const error = new Error("JUPITER_TRANSACTION_FEE_PAYER_MISMATCH");
        error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
        error.definitive = true;
        error.executionSubmitted = false;
        throw error;
      }
    }
    transaction.sign([keypair]);
    const takerSignerIndex = staticKeys.findIndex(key => key?.toBase58?.() === taker);
    const takerSignatureBytes = transaction.signatures[takerSignerIndex];
    if (!takerSignatureBytes || takerSignatureBytes.every(byte => byte === 0)) {
      const error = new Error("JUPITER_TAKER_SIGNATURE_NOT_CREATED");
      error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
      error.definitive = true;
      error.executionSubmitted = false;
      throw error;
    }
    // Solana's transaction ID is the fee-payer's first signature. For a
    // sponsored JupiterZ order that signature is added by the sponsor after
    // this client submits, so never mistake the taker's signature for the tx ID.
    let signedSignature = null;
    if (feePayer === taker) {
      const transactionIdBytes = transaction.signatures[0];
      if (!transactionIdBytes || transactionIdBytes.every(byte => byte === 0)) {
        const error = new Error("JUPITER_TRANSACTION_ID_SIGNATURE_NOT_CREATED");
        error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
        error.definitive = true;
        error.executionSubmitted = false;
        throw error;
      }
      signedSignature = validateSignature(bs58.encode(transactionIdBytes));
    }
    if (onSigned) {
      try {
        await onSigned({
          signature: signedSignature,
          lastValidBlockHeight
        });
      } catch (cause) {
        const error = new Error("JUPITER_SIGNED_INTENT_PERSIST_FAILED");
        error.code = "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED";
        error.definitive = true;
        error.executionSubmitted = false;
        error.cause = cause;
        throw error;
      }
    }

    const signedTransaction = Buffer.from(transaction.serialize()).toString("base64");
    const executionRequest = await this.fetchJsonWithTimeout(this.baseUrl + "/execute", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({
        signedTransaction,
        requestId: order.requestId,
        ...(lastValidBlockHeight != null ? { lastValidBlockHeight: String(lastValidBlockHeight) } : {})
      })
    });

    const { response, payload: result } = executionRequest;
    if (!response.ok) {
      const detail = typeof result === "string" ? result : "";
      throw new Error("Jupiter /execute failed (" + response.status + "): " + detail.slice(0, 300));
    }
    if (result && result.status === "Failed" && Number.isInteger(result.code) && result.code !== 0) {
      const error = new Error("Jupiter confirmed the swap failed (code " + result.code + ").");
      error.code = "JUPITER_EXECUTION_FAILED";
      error.definitive = true;
      // Only a canonical 64-byte Solana transaction signature may be
      // handed to the reconciliation ledger. An invalid provider value keeps
      // the order ambiguous rather than becoming a lookup key.
      try {
        error.signature = result.signature ? validateSignature(result.signature) : null;
      } catch {
        error.signature = null;
        error.signatureValidationError = true;
      }
      throw error;
    }
    if (!result || result.status !== "Success" || result.code !== 0) {
      const error = new Error("Jupiter execution outcome was not confirmed.");
      error.code = "JUPITER_EXECUTION_OUTCOME_UNKNOWN";
      error.requestId = order.requestId;
      throw error;
    }
    const signature = validateSignature(result.signature);
    const totalInputAmount = validateAmount(result.totalInputAmount);
    const totalOutputAmount = validateAmount(result.totalOutputAmount);

    return {
      status: "Success",
      signature,
      requestId: order.requestId,
      executionTelemetry: Object.freeze({
        requestType: "EXECUTE",
        attemptCount: 1,
        durationMs: executionRequest.durationMs,
        httpStatus: response.status ?? null,
        retryPolicy: "NO_AUTOMATIC_RETRY_AFTER_SUBMISSION"
      }),
      totalInputAmount,
      inputAmountResult: result.inputAmountResult || null,
      outputAmountResult: result.outputAmountResult || null,
      totalOutputAmount,
      solscanUrl: "https://solscan.io/tx/" + signature
    };
  }
}

module.exports = {
  JupiterExecutor,
  createKeypairFromEnvironment,
  validateAmount,
  validateMint,
  validateSignature,
  LIVE_CONFIRMATION
};
