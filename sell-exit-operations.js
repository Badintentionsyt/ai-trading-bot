"use strict";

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

function isDefinitiveSolanaTransactionError(error) {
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

const EXIT_PRIORITY = Object.freeze([
  "MANUAL_EXIT_ALL",
  "LIQUIDITY_SHOCK",
  "STOP_LOSS",
  "EARLY_LOSS_EXIT",
  "MOMENTUM_DRAWDOWN_EXIT",
  "MOMENTUM_ROLLOVER_EXIT",
  "TRAILING_PROFIT_EXIT",
  "MAX_HOLD_TIME",
  "STAGNANT_LOSS_EXIT",
  "TAKE_PROFIT"
]);

function chooseExitSignal({
  forceExitAll = false,
  liquidityShock = false,
  earlyLoss = false,
  stopLoss = false,
  momentumDrawdown = false,
  momentumRollover = false,
  trailingProfit = false,
  maxHold = false,
  stagnantLoss = false,
  takeProfit = false
} = {}) {
  const active = new Set([
    ...(forceExitAll ? ["MANUAL_EXIT_ALL"] : []),
    ...(liquidityShock ? ["LIQUIDITY_SHOCK"] : []),
    ...(earlyLoss ? ["EARLY_LOSS_EXIT"] : []),
    ...(stopLoss ? ["STOP_LOSS"] : []),
    ...(momentumDrawdown ? ["MOMENTUM_DRAWDOWN_EXIT"] : []),
    ...(momentumRollover ? ["MOMENTUM_ROLLOVER_EXIT"] : []),
    ...(trailingProfit ? ["TRAILING_PROFIT_EXIT"] : []),
    ...(maxHold ? ["MAX_HOLD_TIME"] : []),
    ...(stagnantLoss ? ["STAGNANT_LOSS_EXIT"] : []),
    ...(takeProfit ? ["TAKE_PROFIT"] : [])
  ]);
  return EXIT_PRIORITY.find(signal => active.has(signal)) || "HOLD";
}

async function reconcilePendingSell({ connection, readTokenBalance, walletAddress, position, exitPending }) {
  if (!connection || typeof readTokenBalance !== "function" ||
      !Number.isSafeInteger(exitPending?.lastValidBlockHeight) ||
      typeof exitPending?.signature !== "string" || !exitPending.signature.trim() ||
      typeof connection.getSignatureStatuses !== "function") {
    // A crash can occur after submission but before the signature is durably
    // recorded. Blockhash expiry alone cannot prove that no sell landed.
    return { status: "SIGNATURE_EVIDENCE_REQUIRED" };
  }
  const finalizedBlockHeight = await connection.getBlockHeight("finalized");
  if (!Number.isSafeInteger(finalizedBlockHeight) ||
      finalizedBlockHeight <= exitPending.lastValidBlockHeight) {
    return { status: "STILL_VALID_OR_UNFINALIZED", finalizedBlockHeight };
  }
  const signatureResponse = await connection.getSignatureStatuses(
    [exitPending.signature], { searchTransactionHistory: true }
  );
  const signatureStatus = signatureResponse?.value?.[0];
  if (!signatureStatus) {
    return {
      status: "SIGNATURE_NOT_FOUND_REQUIRES_MANUAL_RECONCILIATION",
      finalizedBlockHeight,
      signature: exitPending.signature
    };
  }
  if (signatureStatus.confirmationStatus !== "finalized") {
    return {
      status: "SIGNATURE_NOT_FINALIZED",
      finalizedBlockHeight,
      signatureStatus: signatureStatus.confirmationStatus || "unknown"
    };
  }
  if (!Object.prototype.hasOwnProperty.call(signatureStatus, "err") ||
      signatureStatus.err === undefined ||
      (signatureStatus.err !== null && !isDefinitiveSolanaTransactionError(signatureStatus.err))) {
    return {
      status: "SIGNATURE_STATUS_MALFORMED",
      finalizedBlockHeight,
      signature: exitPending.signature
    };
  }
  if (signatureStatus.err === null) {
    return {
      status: "SIGNATURE_FINALIZED_SUCCESS_REQUIRES_BALANCE_RECONCILIATION",
      finalizedBlockHeight,
      signature: exitPending.signature
    };
  }
  const balance = await readTokenBalance(walletAddress, position.mint);
  if (String(balance?.raw) !== String(position.tokenAmount)) {
    return { status: "WALLET_BALANCE_CHANGED", finalizedBlockHeight };
  }
  return {
    status: "CONFIRMED_EXPIRED_NO_FILL",
    finalizedBlockHeight,
    walletTokenAmount: balance.raw,
    signature: exitPending.signature,
    finalizedFailure: true,
    readOnly: true
  };
}

function classifySellOutcome(result) {
  const execution = String(result?.execution || "UNKNOWN");
  const signal = String(result?.signal || "UNKNOWN");
  if (execution === "SWAP_V2_SELL_CONFIRMED" || execution === "SWAP_V2_PARTIAL_SELL_CONFIRMED") {
    return { state: "CONFIRMED", retry: "NOT_NEEDED", attention: false };
  }
  if (execution === "SELL_RETRY_BACKOFF" ||
      (execution === "SELL_PRE_SUBMISSION_FAILED" && typeof result?.retryAt === "string")) {
    return { state: "RETRY_BACKOFF", retry: "WAIT_FOR_BACKOFF", attention: false };
  }
  if (execution === "SELL_RETRY_EXHAUSTED") return { state: "RETRY_EXHAUSTED", retry: "OPERATOR_REVIEW_REQUIRED", attention: true };
  if (execution === "SELL_CONFIRMED_FAILED" || execution === "SELL_PRE_SUBMISSION_FAILED") {
    return { state: "DEFINITIVE_FAILURE", retry: "NEXT_MONITOR_CYCLE", attention: true };
  }
  if (result?.reconciliationRequired === true ||
      execution === "SELL_OUTCOME_UNKNOWN_HOLD" || execution === "HELD_NO_RETRY" ||
      execution === "EXIT_SUBMISSION_UNKNOWN" ||
      execution === "SWAP_V2_SELL_CONFIRMED_RESIDUAL_BALANCE_REQUIRES_RECONCILIATION" ||
      execution === "SELL_QUOTE_VALUE_BELOW_EXECUTION_FLOOR") {
    return { state: "AMBIGUOUS_LOCKED", retry: "BLOCKED_PENDING_RECONCILIATION", attention: true };
  }
  if (signal === "MARK_UNAVAILABLE") {
    return { state: "MARK_UNAVAILABLE", retry: "NEXT_MONITOR_CYCLE", attention: true };
  }
  if (signal !== "HOLD" && execution === "NOT_EXECUTED") {
    return { state: "EXIT_TRIGGER_NOT_EXECUTED", retry: "INVESTIGATE", attention: true };
  }
  if (result?.attention === true) {
    return { state: "ATTENTION_REQUIRED", retry: "OPERATOR_REVIEW_REQUIRED", attention: true };
  }
  return { state: execution, retry: "NONE", attention: false };
}

function buildSellOperationsReport({ results = [], usdcBeforeRaw = null, usdcAfterRaw = null } = {}) {
  const rows = Array.isArray(results) ? results : [];
  const classified = rows.map(result => ({
    mint: typeof result?.mint === "string" ? result.mint : null,
    symbol: typeof result?.symbol === "string" ? result.symbol : "UNKNOWN",
    signal: typeof result?.signal === "string" ? result.signal : "UNKNOWN",
    execution: typeof result?.execution === "string" ? result.execution : "UNKNOWN",
    ...classifySellOutcome(result),
    partialSaleVerification: result?.partialSaleVerification && typeof result.partialSaleVerification === "object"
      ? result.partialSaleVerification : null,
    proceedsRaw: /^\d+$/.test(String(result?.proceedsRaw ?? "")) ? String(result.proceedsRaw) : null,
    proceedsUsd: Number.isFinite(result?.proceedsUsd) ? result.proceedsUsd : null,
    retryAttemptCount: Number.isInteger(result?.retryAttemptCount) ? result.retryAttemptCount : null,
    retryAt: typeof result?.retryAt === "string" ? result.retryAt : null,
    signature: typeof result?.signature === "string" ? result.signature : null,
    reason: typeof result?.reason === "string" ? result.reason.slice(0, 240) : null
  }));
  const confirmed = classified.filter(row => row.state === "CONFIRMED");
  const expectedRaw = confirmed.reduce((sum, row) => sum + BigInt(row.proceedsRaw || "0"), 0n);
  const beforeValid = /^\d+$/.test(String(usdcBeforeRaw ?? ""));
  const afterValid = /^\d+$/.test(String(usdcAfterRaw ?? ""));
  let usdcReconciliation = { status: "UNAVAILABLE", beforeRaw: null, afterRaw: null,
    observedDeltaRaw: null, expectedProceedsRaw: expectedRaw.toString(),
    note: "Read-only USDC balance snapshots are unavailable." };
  if (beforeValid && afterValid) {
    const before = BigInt(usdcBeforeRaw);
    const after = BigInt(usdcAfterRaw);
    const delta = after - before;
    if (confirmed.length === 0) {
      usdcReconciliation = { status: "NOT_APPLICABLE", beforeRaw: before.toString(),
        afterRaw: after.toString(), observedDeltaRaw: delta.toString(),
        expectedProceedsRaw: "0",
        note: "No confirmed bot sell occurred in this monitor run." };
    } else {
      usdcReconciliation = { status: delta === expectedRaw ? "MATCH" : "DELTA_MISMATCH",
        beforeRaw: before.toString(), afterRaw: after.toString(),
        observedDeltaRaw: delta.toString(), expectedProceedsRaw: expectedRaw.toString(),
        note: "Wallet-wide balance deltas can include unrelated transfers; this is a reconciliation signal, not per-transaction proof." };
    }
  }
  const attention = classified.filter(row => row.attention ||
    ["LEDGER_MISMATCH", "WALLET_MISMATCH", "UNAVAILABLE"].includes(row.partialSaleVerification?.status));
  return {
    status: attention.length || usdcReconciliation.status === "DELTA_MISMATCH" ? "ATTENTION_REQUIRED" : "HEALTHY",
    positionsChecked: rows.length,
    exitTriggers: classified.filter(row => row.signal !== "HOLD" && row.signal !== "MARK_UNAVAILABLE").length,
    confirmedFullSells: classified.filter(row => row.execution === "SWAP_V2_SELL_CONFIRMED").length,
    confirmedPartialSells: classified.filter(row => row.execution === "SWAP_V2_PARTIAL_SELL_CONFIRMED").length,
    definitiveFailures: classified.filter(row => row.state === "DEFINITIVE_FAILURE").length,
    retryBackoff: classified.filter(row => row.state === "RETRY_BACKOFF").length,
    retryExhausted: classified.filter(row => row.state === "RETRY_EXHAUSTED").length,
    ambiguousLocked: classified.filter(row => row.state === "AMBIGUOUS_LOCKED").length,
    missedOrBlockedExits: classified.filter(row => row.state === "EXIT_TRIGGER_NOT_EXECUTED").length,
    markUnavailable: classified.filter(row => row.state === "MARK_UNAVAILABLE").length,
    confirmedProceedsRaw: expectedRaw.toString(),
    confirmedProceedsUsd: Number((Number(expectedRaw) / 1_000_000).toFixed(6)),
    retryPolicy: "Only definitive failures may be retried on a later monitor cycle. Ambiguous submissions remain locked until the exact persisted signature has a finalized failure status and the unchanged wallet balance independently confirms no fill.",
    exitPriority: EXIT_PRIORITY,
    usdcReconciliation,
    results: classified.slice(0, 100),
    truncated: classified.length > 100
  };
}

module.exports = { EXIT_PRIORITY, chooseExitSignal, reconcilePendingSell, classifySellOutcome, buildSellOperationsReport };
