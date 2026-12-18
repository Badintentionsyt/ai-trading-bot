"use strict";
const { Connection, PublicKey } = require("@solana/web3.js");
const USDC_MINT = "EPjFWdd5AufQSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WALLET_HISTORY_LIMIT = 100;
const MAX_WALLET_HISTORY_SIGNATURES = 1000;
const HISTORY_CLOCK_SKEW_MS = 2 * 60 * 1000;
// Jupiter Swap V2 orders use recent blockhashes. After this conservative grace
// period, complete confirmed wallet history with no matching fill proves the
// ambiguous submission did not land; before then, absence remains unresolved.
const NO_SUBMISSION_GRACE_MS = 15 * 60 * 1000;
const RPC_MAX_RETRIES = 4;
const RPC_RETRY_BASE_DELAY_MS = 250;
const RPC_RETRY_MAX_DELAY_MS = 4000;
const RPC_TRANSACTION_BATCH_SIZE = 2;

function isRateLimitError(error) {
  const message = String(error?.message || error || "");
  return error?.status === 429 || error?.statusCode === 429 ||
    error?.code === 429 || /\b429\b|too many requests|rate.?limit|resource exhausted/i.test(message);
}

async function withRateLimitRetry(operation, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxRetries = RPC_MAX_RETRIES, baseDelayMs = RPC_RETRY_BASE_DELAY_MS,
  maxDelayMs = RPC_RETRY_MAX_DELAY_MS } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isRateLimitError(error) || attempt >= maxRetries) throw error;
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      await sleep(delay);
    }
  }
}

function sumOwnedMintBalances(balances, mint, owner) {
  if (balances !== null && balances !== undefined && !Array.isArray(balances)) {
    throw new Error("SOLANA_RECONCILIATION_TOKEN_BALANCE_LIST_INVALID");
  }
  let amount = 0n, decimals = null;
  for (const item of balances || []) {
    if (item?.mint !== mint || item?.owner !== owner) continue;
    const raw = item.uiTokenAmount?.amount, precision = item.uiTokenAmount?.decimals;
    if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isInteger(precision) || precision < 0 || precision > 18) throw new Error("SOLANA_RECONCILIATION_TOKEN_BALANCE_INVALID");
    if (decimals !== null && decimals !== precision) throw new Error("SOLANA_RECONCILIATION_TOKEN_DECIMALS_CONFLICT");
    amount += BigInt(raw); decimals = precision;
  }
  return { amount, decimals };
}

function resolveSolanaRpcUrl(env = process.env) {
  return env.SOLANA_RPC_URL ||
    (env.HELIUS_API_KEY
      ? "https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(env.HELIUS_API_KEY)
      : null);
}

const SOLANA_TRANSACTION_ERROR_VARIANTS = new Set([
  "AccountInUse", "AccountLoadedTwice", "AccountNotFound", "ProgramAccountNotFound",
  "InsufficientFundsForFee", "InvalidAccountForFee", "AlreadyProcessed", "BlockhashNotFound",
  "InstructionError", "CallChainTooDeep", "MissingSignatureForFee", "InvalidAccountIndex",
  "SignatureFailure", "InvalidProgramForExecution", "SanitizeFailure", "ClusterMaintenance",
  "AccountBorrowOutstanding", "WouldExceedMaxBlockCostLimit", "WouldExceedMaxAccountCostLimit",
  "WouldExceedMaxVoteCostLimit", "WouldExceedAccountDataBlockLimit", "TooManyAccountLocks",
  "AddressLookupTableNotFound", "InvalidAddressLookupTableOwner", "InvalidAddressLookupTableData",
  "InvalidAddressLookupTableIndex", "InvalidRentPayingAccount", "DuplicateInstruction",
  "InsufficientFundsForRent", "MaxLoadedAccountsDataSizeExceeded",
  "InvalidLoadedAccountsDataSizeLimit", "ResanitizationNeeded", "UnbalancedTransaction",
  "ProgramExecutionTemporarilyRestricted"
]);

function isDefinitiveTransactionError(error) {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const variants = Object.keys(error);
  if (variants.length !== 1 || !SOLANA_TRANSACTION_ERROR_VARIANTS.has(variants[0])) return false;
  if (variants[0] === "InstructionError") {
    const detail = error.InstructionError;
    return Array.isArray(detail) && detail.length === 2 &&
      Number.isSafeInteger(detail[0]) && detail[0] >= 0 &&
      (typeof detail[1] === "string" ||
        (detail[1] !== null && typeof detail[1] === "object" && !Array.isArray(detail[1]) &&
          Object.keys(detail[1]).length === 1));
  }
  return true;
}

function transactionIncludesOwnerSigner(transaction, owner) {
  const message = transaction?.transaction?.message;
  const keys = Array.isArray(message?.staticAccountKeys) ? message.staticAccountKeys :
    Array.isArray(message?.accountKeys) ? message.accountKeys : [];
  const required = message?.header?.numRequiredSignatures;
  // Do not guess that the first account is the wallet signer when transaction
  // signer metadata is missing or malformed. Reconciliation must prove control.
  if (!Array.isArray(keys) || keys.length === 0 ||
      !Number.isSafeInteger(required) || required < 1 || required > keys.length) return false;
  const signerKeys = keys.slice(0, required);
  return signerKeys.some(key => {
    const value = typeof key === "string" ? key :
      key?.pubkey?.toBase58?.() || key?.pubkey?.toString?.() ||
      key?.toBase58?.() || key?.toString?.();
    return value === owner;
  });
}

function reconstructFinalizedFill(transaction, signature, entry, owner, mint) {
  if (!transactionIncludesOwnerSigner(transaction, owner) ||
      !transaction || !transaction.meta || typeof transaction.meta !== "object" ||
      transaction.meta.err !== null ||
      !Array.isArray(transaction.meta.preTokenBalances) ||
      !Array.isArray(transaction.meta.postTokenBalances)) return null;
  const pre = transaction.meta.preTokenBalances, post = transaction.meta.postTokenBalances;
  const usdcBefore = sumOwnedMintBalances(pre, USDC_MINT, owner);
  const usdcAfter = sumOwnedMintBalances(post, USDC_MINT, owner);
  const tokenBefore = sumOwnedMintBalances(pre, mint, owner);
  const tokenAfter = sumOwnedMintBalances(post, mint, owner);
  if (usdcBefore.decimals !== 6 || usdcAfter.decimals !== 6 ||
      (tokenBefore.decimals !== null && tokenAfter.decimals !== null &&
       tokenBefore.decimals !== tokenAfter.decimals)) return null;
  const decimals = tokenAfter.decimals ?? tokenBefore.decimals;
  if (!Number.isInteger(decimals)) return null;
  const usdcDelta = usdcAfter.amount - usdcBefore.amount;
  const tokenDelta = tokenAfter.amount - tokenBefore.amount;
  if (usdcDelta >= 0n || tokenDelta <= 0n ||
      !Number.isFinite(entry.costUsd) || entry.costUsd <= 0 ||
      -usdcDelta > BigInt(Number.MAX_SAFE_INTEGER) ||
      tokenDelta > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const costUsd = Number(-usdcDelta) / 1_000_000;
  const tokenAmount = tokenDelta.toString();
  const tokenUnits = Number(tokenDelta) / (10 ** decimals);
  const entryPrice = costUsd / tokenUnits;
  if (!Number.isFinite(costUsd) || costUsd <= 0 || costUsd > entry.costUsd + 0.000001 ||
      !Number.isFinite(tokenUnits) || tokenUnits <= 0 ||
      !Number.isFinite(entryPrice) || entryPrice <= 0) return null;
  return { status: "FILLED", fill: { orderId: signature, mint, costUsd, tokenAmount, entryPrice } };
}

function createSolanaPendingOrderLookup({ rpcUrl = resolveSolanaRpcUrl(), connection, commitment = "finalized",
  now = Date.now, sleep, maxRpcRetries = RPC_MAX_RETRIES } = {}) {
  const retryOptions = { ...(sleep ? { sleep } : {}), maxRetries: maxRpcRetries };
  if (!rpcUrl && !connection) return null;
  if (!connection) {
    if (typeof rpcUrl !== "string" || !/^https?:\/\//i.test(rpcUrl)) throw new Error("SOLANA_RECONCILIATION_RPC_URL_INVALID");
    connection = new Connection(rpcUrl, commitment);
  }
  if (typeof connection.getSignatureStatuses !== "function" ||
      typeof connection.getTransaction !== "function") {
    throw new Error("SOLANA_RECONCILIATION_CONNECTION_INVALID");
  }

  return async function lookupPendingOrder(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { status: "UNRESOLVED" };
    try {
      const owner = new PublicKey(entry.walletAddress || "").toBase58();
      const mint = new PublicKey(entry.mint || "").toBase58();

      // Prefer the exact signature whenever it was persisted. If it is absent
      // after its signed transaction blockhash expires, fall back to a complete
      // confirmed wallet-history proof instead of a fixed 15-minute timer.
      let expiredSignatureEvidence = null;
      let expiredBlockhashEvidence = null;
      if (typeof entry.orderId === "string" && entry.orderId.trim()) {
        const signature = entry.orderId;
        const statusResponse = await withRateLimitRetry(
          () => connection.getSignatureStatuses([signature], { searchTransactionHistory: true }),
          retryOptions
        );
        if (statusResponse !== null &&
            (!statusResponse || !Array.isArray(statusResponse.value) || statusResponse.value.length !== 1)) {
          return { status: "UNRESOLVED" };
        }
        const status = statusResponse?.value?.[0] ?? null;
        if (status !== null) {
          if (!status || typeof status !== "object" || Array.isArray(status)) return { status: "UNRESOLVED" };
          if (status.confirmationStatus !== "finalized") return { status: "OPEN" };
          const transaction = await withRateLimitRetry(
            () => connection.getTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 }),
            retryOptions
          );
          if (!transaction || !transaction.meta || typeof transaction.meta !== "object" ||
              !Object.prototype.hasOwnProperty.call(transaction.meta, "err")) return { status: "UNRESOLVED" };
          if (isDefinitiveTransactionError(transaction.meta.err)) {
            if (!transactionIncludesOwnerSigner(transaction, owner)) return { status: "UNRESOLVED" };
            return {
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
            };
          }
          return reconstructFinalizedFill(transaction, signature, entry, owner, mint) || { status: "UNRESOLVED" };
        }
        if (Number.isSafeInteger(entry.lastValidBlockHeight) &&
            typeof connection.getBlockHeight === "function") {
          const observedBlockHeight = await withRateLimitRetry(
            () => connection.getBlockHeight("finalized"),
            retryOptions
          );
          if (!Number.isSafeInteger(observedBlockHeight) ||
              observedBlockHeight <= entry.lastValidBlockHeight) return { status: "NOT_FOUND" };
          expiredSignatureEvidence = {
            signature,
            lastValidBlockHeight: entry.lastValidBlockHeight,
            observedBlockHeight
          };
        } else {
          const intentCreatedAt = Date.parse(entry.createdAt);
          const currentTime = typeof now === "function" ? now() : now;
          if (!Number.isFinite(intentCreatedAt) || !Number.isFinite(currentTime) ||
              currentTime - intentCreatedAt < NO_SUBMISSION_GRACE_MS) return { status: "NOT_FOUND" };
          expiredSignatureEvidence = {
            signature,
            legacyGraceElapsed: true,
            intentAgeMs: currentTime - intentCreatedAt
          };
        }
      }

      // Sponsored fee-payer orders do not expose the final transaction ID until
      // Jupiter returns it. Their signed order still carries a last-valid block
      // height, allowing a complete wallet-history scan immediately after expiry.
      if (!entry.orderId && Number.isSafeInteger(entry.lastValidBlockHeight) &&
          typeof connection.getBlockHeight === "function") {
        const observedBlockHeight = await withRateLimitRetry(
          () => connection.getBlockHeight("finalized"),
          retryOptions
        );
        if (!Number.isSafeInteger(observedBlockHeight)) return { status: "UNRESOLVED" };
        if (observedBlockHeight > entry.lastValidBlockHeight) {
          expiredBlockhashEvidence = {
            lastValidBlockHeight: entry.lastValidBlockHeight,
            observedBlockHeight
          };
        }
      }

      // Jupiter /execute can time out after the transaction lands but before
      // returning its signature. Search a bounded slice of this wallet's
      // confirmed history for a unique USDC debit + requested-mint credit
      // after the persisted intent timestamp. A match is recoverable; absence
      // becomes proof only after a complete scan and conservative expiry grace.
      if (typeof connection.getSignaturesForAddress !== "function") {
        return { status: "UNRESOLVED", reason: "AUTHORITATIVE_WALLET_HISTORY_LOOKUP_UNAVAILABLE" };
      }
      const createdAt = Date.parse(entry.createdAt);
      const nowMs = typeof now === "function" ? now() : now;
      if (!Number.isFinite(createdAt) || !Number.isFinite(nowMs) || nowMs < createdAt) {
        return { status: "UNRESOLVED" };
      }
      // The reservation timestamp precedes the network submission. Search
      // from that timestamp through now, not just a tiny window around the
      // reservation time; otherwise a delayed execute can never be recovered.
      // Page backwards so a busy wallet cannot silently hide an older match.
      const historyStartMs = createdAt - HISTORY_CLOCK_SKEW_MS;
      const signatures = [];
      const seenHistorySignatures = new Set();
      let previousNewestBlockTime = Infinity;
      let before;
      let historyComplete = false;
      while (signatures.length < MAX_WALLET_HISTORY_SIGNATURES) {
        const pageLimit = Math.min(WALLET_HISTORY_LIMIT, MAX_WALLET_HISTORY_SIGNATURES - signatures.length);
        const page = await withRateLimitRetry(
          () => connection.getSignaturesForAddress(
            new PublicKey(owner),
            { limit: pageLimit, commitment: "confirmed", ...(before ? { before } : {}) },
            "confirmed"
          ),
          retryOptions
        );
        if (!Array.isArray(page)) return { status: "UNRESOLVED", reason: "WALLET_HISTORY_RESPONSE_INVALID" };
        if (page.length === 0) {
          historyComplete = true;
          break;
        }
        for (const item of page) {
          if (!item || typeof item.signature !== "string" || !item.signature.trim() ||
              !Number.isSafeInteger(item.blockTime) || item.blockTime < 0 ||
              seenHistorySignatures.has(item.signature) ||
              item.blockTime > previousNewestBlockTime) {
            return { status: "UNRESOLVED", reason: "WALLET_HISTORY_ORDER_OR_TIMESTAMP_INVALID" };
          }
          seenHistorySignatures.add(item.signature);
          previousNewestBlockTime = item.blockTime;
        }
        signatures.push(...page);
        const oldest = page[page.length - 1];
        if (oldest.blockTime * 1000 < historyStartMs || page.length < pageLimit) {
          historyComplete = true;
          break;
        }
        before = oldest.signature;
      }
      // Never claim uniqueness if the provider's bounded history window was
      // truncated before reaching the intent timestamp.
      if (!historyComplete) return { status: "UNRESOLVED", reason: "WALLET_HISTORY_WINDOW_INCOMPLETE" };
      const recent = signatures.filter(item =>
        item.err == null &&
        item.blockTime * 1000 >= historyStartMs &&
        item.blockTime * 1000 <= nowMs
      );
      const transactions = [];
      // Keep RPC pressure deliberately low. Providers commonly return HTTP 429
      // when wallet history and transaction bodies are fetched concurrently.
      // Two in-flight bodies plus bounded exponential backoff avoids a retry storm.
      for (let offset = 0; offset < recent.length; offset += RPC_TRANSACTION_BATCH_SIZE) {
        const batch = await Promise.all(recent.slice(offset, offset + RPC_TRANSACTION_BATCH_SIZE).map(async item => {
          try {
            const tx = await withRateLimitRetry(
              () => connection.getTransaction(item.signature, {
                // A reconstructed fill is written into the live position ledger.
                // Confirmed-but-not-finalized transactions can still be rolled
                // back, so never use them as authoritative fill evidence.
                commitment: "finalized", maxSupportedTransactionVersion: 0
              }),
              retryOptions
            );
            return { signature: item.signature, transaction: tx };
          } catch {
            return { signature: item.signature, transaction: null };
          }
        }));
        transactions.push(...batch);
      }
      // A missing transaction body could conceal another matching fill.
      if (transactions.some(item => !item.transaction)) {
        return { status: "UNRESOLVED", reason: "WALLET_HISTORY_TRANSACTION_INCOMPLETE" };
      }
      const matches = transactions.map(item =>
        reconstructFinalizedFill(item.transaction, item.signature, entry, owner, mint)
      ).filter(Boolean);
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return { status: "UNRESOLVED", reason: "MULTIPLE_WALLET_HISTORY_FILL_MATCHES" };
      if (expiredSignatureEvidence?.signature) {
        const exactHistoryItem = signatures.find(item => item.signature === entry.orderId);
        if (exactHistoryItem?.err != null) {
          // A failed status alone is not enough to release a reservation:
          // prove the exact failed transaction was signed by this wallet.
          const failedTransaction = await withRateLimitRetry(
            () => connection.getTransaction(entry.orderId, {
              commitment: "finalized", maxSupportedTransactionVersion: 0
            }),
            retryOptions
          );
          if (!failedTransaction || !isDefinitiveTransactionError(failedTransaction.meta?.err) ||
              !transactionIncludesOwnerSigner(failedTransaction, owner)) {
            return { status: "UNRESOLVED", reason: "FAILED_TRANSACTION_WALLET_OWNERSHIP_UNPROVEN" };
          }
          return {
            status: "FAILED_NO_FILL",
            orderId: entry.orderId,
            refundConfirmed: true,
            final: true,
            reconciliationEvidence: {
              type: "FINALIZED_FAILED_TRANSACTION_NO_FILL",
              commitment: "finalized",
              signature: entry.orderId,
              walletSignerVerified: true,
              transactionFailed: true,
              matchingFillCount: 0
            }
          };
        }
        if (exactHistoryItem) {
          return { status: "UNRESOLVED", reason: "EXACT_SIGNATURE_PRESENT_BUT_FILL_NOT_RECONSTRUCTED" };
        }
      }
      if (expiredSignatureEvidence || expiredBlockhashEvidence) {
        return {
          status: "CONFIRMED_NO_SUBMISSION",
          evidence: {
            type: expiredBlockhashEvidence
              ? "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL"
              : expiredSignatureEvidence.legacyGraceElapsed
                ? "SIGNATURE_ABSENT_AFTER_LEGACY_GRACE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL"
                : "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
            commitment: "confirmed",
            historyComplete: true,
            transactionBodiesComplete: true,
            matchingFillCount: 0,
            intentAgeMs: nowMs - createdAt,
            signaturesInspected: signatures.length,
            successfulTransactionsInspected: recent.length,
            ...(expiredSignatureEvidence ? { signatureStatus: "NOT_FOUND" } : {}),
            ...(expiredSignatureEvidence?.legacyGraceElapsed
              ? { graceMs: NO_SUBMISSION_GRACE_MS }
              : {}),
            ...(expiredSignatureEvidence || expiredBlockhashEvidence)
          }
        };
      }
      if (nowMs - createdAt >= NO_SUBMISSION_GRACE_MS) {
        return {
          status: "CONFIRMED_NO_SUBMISSION",
          evidence: {
            type: "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
            commitment: "confirmed",
            historyComplete: true,
            transactionBodiesComplete: true,
            matchingFillCount: 0,
            intentAgeMs: nowMs - createdAt,
            graceMs: NO_SUBMISSION_GRACE_MS,
            signaturesInspected: signatures.length,
            successfulTransactionsInspected: recent.length
          }
        };
      }
      return { status: "NOT_FOUND" };
    } catch {
      return { status: "UNRESOLVED" };
    }
  };
}

module.exports = {
   USDC_MINT, WALLET_HISTORY_LIMIT, RPC_MAX_RETRIES, RPC_TRANSACTION_BATCH_SIZE, NO_SUBMISSION_GRACE_MS, isRateLimitError, withRateLimitRetry,
  sumOwnedMintBalances, resolveSolanaRpcUrl, reconstructFinalizedFill, createSolanaPendingOrderLookup
};
