"use strict";

// Read-only Phantom wallet cash tracker. Phantom has no separate on-chain
// "cash" bucket: this tracks native SOL and USDC held by EXPECTED_WALLET,
// plus their transaction-level movements. It never signs or submits anything.
const { Connection, PublicKey } = require("@solana/web3.js");
const { resolveRpcUrl } = require("../read-only-balance-checker");

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM_IDS = [
  new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
];
const LAMPORTS_PER_SOL = 1_000_000_000n;
const USDC_SCALE = 1_000_000n;

function keyString(key) {
  if (typeof key === "string") return key;
  return key?.pubkey?.toBase58?.() || key?.toBase58?.() || null;
}

function sumRaw(values, name) {
  let total = 0n;
  for (const value of values) {
    const raw = String(value ?? "");
    if (!/^\d+$/.test(raw)) throw new Error(name + "_INVALID");
    total += BigInt(raw);
  }
  return total;
}

function aggregateUsdcBalances(accounts, ownerAddress) {
  if (!Array.isArray(accounts)) throw new Error("USDC_ACCOUNT_LIST_INVALID");
  const matching = accounts.filter((account) => {
    const info = account?.account?.data?.parsed?.info;
    if (!info || typeof info.mint !== "string" || typeof info.owner !== "string") {
      throw new Error("USDC_ACCOUNT_IDENTITY_INVALID");
    }
    if (info.owner !== ownerAddress) throw new Error("USDC_ACCOUNT_OWNER_MISMATCH");
    return info.mint === USDC_MINT;
  });
  const amounts = matching.map((account) => {
    const tokenAmount = account.account.data.parsed.info.tokenAmount;
    if (!tokenAmount || tokenAmount.decimals !== 6) throw new Error("USDC_DECIMALS_INVALID");
    return tokenAmount.amount;
  });
  const raw = sumRaw(amounts, "USDC_RAW_BALANCE");
  return { raw: raw.toString(), usdc: Number(raw) / Number(USDC_SCALE), accounts: matching.length };
}

function transactionCashFlow(tx, ownerAddress) {
  if (!tx?.transaction?.message || !tx?.meta) throw new Error("CASH_TRANSACTION_DATA_INVALID");
  const keys = tx.transaction.message.accountKeys || [];
  const ownerIndex = keys.findIndex((key) => keyString(key) === ownerAddress);
  if (ownerIndex < 0) return null;
  const preLamports = BigInt(tx.meta.preBalances?.[ownerIndex] ?? 0);
  const postLamports = BigInt(tx.meta.postBalances?.[ownerIndex] ?? 0);
  const usdcByAccount = new Map();
  for (const item of tx.meta.preTokenBalances || []) {
    if (item.mint === USDC_MINT && item.owner === ownerAddress) {
      usdcByAccount.set(item.accountIndex, { before: BigInt(item.uiTokenAmount?.amount || "0"), after: 0n });
    }
  }
  for (const item of tx.meta.postTokenBalances || []) {
    if (item.mint === USDC_MINT && item.owner === ownerAddress) {
      const entry = usdcByAccount.get(item.accountIndex) || { before: 0n, after: 0n };
      entry.after = BigInt(item.uiTokenAmount?.amount || "0");
      usdcByAccount.set(item.accountIndex, entry);
    }
  }
  let usdcDelta = 0n;
  for (const entry of usdcByAccount.values()) usdcDelta += entry.after - entry.before;

  // Record owner-held SPL / Token-2022 balance changes by mint so wallet
  // sales can be reconciled to exact transaction signatures.
  const tokenAccounts = new Map();
  for (const item of tx.meta.preTokenBalances || []) {
    if (item.owner !== ownerAddress || typeof item.mint !== "string") continue;
    const key = item.accountIndex + ":" + item.mint;
    tokenAccounts.set(key, {
      mint: item.mint,
      decimals: item.uiTokenAmount?.decimals,
      before: BigInt(item.uiTokenAmount?.amount || "0"),
      after: 0n
    });
  }
  for (const item of tx.meta.postTokenBalances || []) {
    if (item.owner !== ownerAddress || typeof item.mint !== "string") continue;
    const key = item.accountIndex + ":" + item.mint;
    const entry = tokenAccounts.get(key) || {
      mint: item.mint, decimals: item.uiTokenAmount?.decimals, before: 0n, after: 0n
    };
    entry.after = BigInt(item.uiTokenAmount?.amount || "0");
    if (Number.isInteger(item.uiTokenAmount?.decimals)) entry.decimals = item.uiTokenAmount.decimals;
    tokenAccounts.set(key, entry);
  }
  const byMint = new Map();
  for (const entry of tokenAccounts.values()) {
    const prior = byMint.get(entry.mint) || { rawDelta: 0n, decimals: entry.decimals };
    prior.rawDelta += entry.after - entry.before;
    if (Number.isInteger(entry.decimals)) prior.decimals = entry.decimals;
    byMint.set(entry.mint, prior);
  }
  const tokenDeltas = [...byMint.entries()].map(([mint, entry]) => ({
    mint, rawDelta: entry.rawDelta.toString(),
    decimals: Number.isInteger(entry.decimals) ? entry.decimals : null
  })).filter(item => item.rawDelta !== "0");

  return {
    solDeltaLamports: (postLamports - preLamports).toString(),
    usdcDeltaRaw: usdcDelta.toString(),
    tokenDeltas,
    feeLamports: String(tx.meta.fee ?? 0),
    transactionError: tx.meta.err ?? null
  };
}

async function getWalletCashSnapshot(connection, owner) {
  const [lamports, tokenResponses] = await Promise.all([
    connection.getBalance(owner, "confirmed"),
    Promise.all(TOKEN_PROGRAM_IDS.map((programId) =>
      connection.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed")
    ))
  ]);
  if (!Number.isSafeInteger(lamports) || lamports < 0) throw new Error("SOL_BALANCE_INVALID");
  const accounts = tokenResponses.flatMap((response) => {
    if (!response || !Array.isArray(response.value)) throw new Error("TOKEN_BALANCE_RESPONSE_INVALID");
    return response.value;
  });
  const usdc = aggregateUsdcBalances(accounts, owner.toBase58());
  return {
    wallet: owner.toBase58(),
    observedAt: new Date().toISOString(),
    nativeSolLamports: String(lamports),
    nativeSol: Number(BigInt(lamports)) / Number(LAMPORTS_PER_SOL),
    usdcRaw: usdc.raw,
    usdc: usdc.usdc,
    usdcTokenAccounts: usdc.accounts,
    cashEquivalent: { asset: "USDC", raw: usdc.raw, amount: usdc.usdc },
    separateLiquidAsset: { asset: "SOL", lamports: String(lamports), amount: Number(BigInt(lamports)) / Number(LAMPORTS_PER_SOL) },
    readOnly: true,
    transactionCreated: false,
    transactionSigned: false,
    transactionSubmitted: false,
    fundsMoved: false
  };
}

async function traceCashMovements(connection, owner, limit = 250) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 1000) throw new Error("HISTORY_LIMIT_INVALID");
  if (limit === 0) {
    return { signaturesInspected: 0, historyLimit: 0, historyMayBeIncomplete: false, movements: [], snapshotOnly: true };
  }
  const signatures = await connection.getSignaturesForAddress(owner, { limit }, "confirmed");
  const movements = [];
  for (let offset = 0; offset < signatures.length; offset += 8) {
    const batch = signatures.slice(offset, offset + 8);
    const parsed = await Promise.all(batch.map(async (item) => ({
      item,
      tx: await connection.getParsedTransaction(item.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0
      }).catch(() => null)
    })));
    for (const { item, tx } of parsed) {
      if (!tx) {
        movements.push({ signature: item.signature, slot: item.slot, transactionFound: false });
        continue;
      }
      const flow = transactionCashFlow(tx, owner.toBase58());
      if (!flow) continue;
      movements.push({
        signature: item.signature,
        slot: item.slot,
        blockTime: item.blockTime,
        ...flow
      });
    }
  }
  return {
    signaturesInspected: signatures.length,
    historyLimit: limit,
    historyMayBeIncomplete: signatures.length === limit,
    movements
  };
}

async function main() {
  const walletValue = process.env.EXPECTED_WALLET;
  if (!walletValue) throw new Error("EXPECTED_WALLET_REQUIRED");
  const owner = new PublicKey(walletValue);
  const connection = new Connection(resolveRpcUrl(), "confirmed");
  const [snapshot, history] = await Promise.all([
    getWalletCashSnapshot(connection, owner),
    traceCashMovements(connection, owner, Number(process.env.PHANTOM_CASH_HISTORY_LIMIT || 250))
  ]);
  const result = {
    mode: "READ_ONLY_PHANTOM_SOL_USDC_CASH_TRACKER",
    wallet: snapshot.wallet,
    snapshot,
    history,
    interpretation: "Phantom wallet cash-equivalent is the wallet's on-chain USDC balance. Native SOL is reported separately. SOL/USDC movements are transaction deltas, not assumed sale proceeds; reconcile by signature and trade context.",
    readOnly: true,
    transactionCreated: false,
    transactionSigned: false,
    transactionSubmitted: false,
    ledgerModified: false
  };
  console.log("PHANTOM CASH TRACKER:", JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error("PHANTOM_CASH_TRACKER_FAILED:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  USDC_MINT,
  aggregateUsdcBalances,
  transactionCashFlow,
  getWalletCashSnapshot,
  traceCashMovements
};
