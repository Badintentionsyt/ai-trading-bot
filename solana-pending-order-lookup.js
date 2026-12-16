"use strict";
const { Connection, PublicKey } = require("@solana/web3.js");
const USDC_MINT = "EPjFWdd5AufQSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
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
function createSolanaPendingOrderLookup({ rpcUrl = process.env.SOLANA_RPC_URL, connection, commitment = "finalized" } = {}) {
  if (!rpcUrl && !connection) return null;
  if (!connection) {
    if (typeof rpcUrl !== "string" || !/^https?:\/\//i.test(rpcUrl)) throw new Error("SOLANA_RECONCILIATION_RPC_URL_INVALID");
    connection = new Connection(rpcUrl, commitment);
  }
  if (typeof connection.getSignatureStatuses !== "function" || typeof connection.getTransaction !== "function") throw new Error("SOLANA_RECONCILIATION_CONNECTION_INVALID");
  return async function lookupPendingOrder(entry) {
    if (!entry || typeof entry.orderId !== "string" || !entry.orderId.trim()) return { status: "NOT_FOUND" };
    try {
      const signature = entry.orderId;
      const statusResponse = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      if (statusResponse === null) return { status: "NOT_FOUND" };
      if (!statusResponse || !Array.isArray(statusResponse.value) || statusResponse.value.length !== 1) {
        return { status: "UNRESOLVED" };
      }
      const status = statusResponse.value[0];
      if (status === null) return { status: "NOT_FOUND" };
      if (!status || typeof status !== "object" || Array.isArray(status)) return { status: "UNRESOLVED" };
      if (status.confirmationStatus !== "finalized") return { status: "OPEN" };
      const transaction = await connection.getTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
      if (!transaction || !transaction.meta || typeof transaction.meta !== "object" ||
          !Object.prototype.hasOwnProperty.call(transaction.meta, "err")) {
        return { status: "UNRESOLVED" };
      }
      if (transaction.meta.err !== null) {
        return { status: "FAILED_NO_FILL", orderId: signature, refundConfirmed: true, final: true };
      }
      if (!Array.isArray(transaction.meta.preTokenBalances) ||
          !Array.isArray(transaction.meta.postTokenBalances)) {
        return { status: "UNRESOLVED" };
      }
      const owner = new PublicKey(entry.walletAddress || "").toBase58();
      const mint = new PublicKey(entry.mint || "").toBase58();
      const pre = transaction.meta.preTokenBalances, post = transaction.meta.postTokenBalances;
      const usdcBefore = sumOwnedMintBalances(pre, USDC_MINT, owner).amount;
      const usdcAfter = sumOwnedMintBalances(post, USDC_MINT, owner).amount;
      const tokenBefore = sumOwnedMintBalances(pre, mint, owner), tokenAfter = sumOwnedMintBalances(post, mint, owner);
      if (tokenBefore.decimals !== null && tokenAfter.decimals !== null && tokenBefore.decimals !== tokenAfter.decimals) return { status: "UNRESOLVED" };
      const decimals = tokenAfter.decimals ?? tokenBefore.decimals;
      if (!Number.isInteger(decimals)) return { status: "UNRESOLVED" };
      const usdcDelta = usdcAfter - usdcBefore, tokenDelta = tokenAfter.amount - tokenBefore.amount;
      if (usdcDelta >= 0n || tokenDelta <= 0n ||
          sumOwnedMintBalances(pre, USDC_MINT, owner).decimals !== 6 ||
          sumOwnedMintBalances(post, USDC_MINT, owner).decimals !== 6 ||
          !Number.isFinite(entry.costUsd) || entry.costUsd <= 0 ||
          -usdcDelta > BigInt(Number.MAX_SAFE_INTEGER) ||
          tokenDelta > BigInt(Number.MAX_SAFE_INTEGER)) return { status: "UNRESOLVED" };
      const costUsd = Number(-usdcDelta) / 1_000_000, tokenAmount = tokenDelta.toString();
      const tokenUnits = Number(tokenDelta) / (10 ** decimals), entryPrice = costUsd / tokenUnits;
      if (!Number.isFinite(costUsd) || costUsd <= 0 || costUsd > entry.costUsd + 0.000001 ||
          !Number.isFinite(tokenUnits) || tokenUnits <= 0 ||
          !Number.isFinite(entryPrice) || entryPrice <= 0) return { status: "UNRESOLVED" };
      return { status: "FILLED", fill: { orderId: signature, costUsd, tokenAmount, entryPrice } };
    } catch { return { status: "UNRESOLVED" }; }
  };
}
module.exports = { USDC_MINT, sumOwnedMintBalances, createSolanaPendingOrderLookup };
