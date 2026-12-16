"use strict";

const { Connection, PublicKey } = require("@solana/web3.js");
const { resolveRpcUrl } = require("../read-only-balance-checker");

const DMR_MINT = "63hc4n3M1wjJCie9Ri1t78971Ky51uH3MBkr1dYBpump";
const DEFAULT_ENTRY_SIGNATURE = "5YiFJse2MoQKnXQJqPnsH8HEDF7sTWHJdBp5J3qm4CxCPRtqJKek7y8VeynxCYfDB9Z7DAYWKnKL6VsAqdDSFJLF";
const PAGE_SIZE = 1000;
const MAX_SIGNATURES = 10000;
const TX_CONCURRENCY = 8;

function keyString(key) {
  if (typeof key === "string") return key;
  if (key && typeof key.pubkey === "string") return key.pubkey;
  return key?.pubkey?.toBase58?.() || key?.toBase58?.() || null;
}

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL_MINT = "So11111111111111111111111111111111111111112";

function tokenBalances(items, accountKeys, mints) {
  return (items || []).filter((item) => mints.includes(item.mint)).map((item) => ({
    mint: item.mint,
    accountIndex: item.accountIndex,
    tokenAccount: keyString(accountKeys[item.accountIndex]),
    owner: item.owner || null,
    rawAmount: item.uiTokenAmount?.amount || "0",
    decimals: item.uiTokenAmount?.decimals ?? null
  }));
}

function assetBalanceChanges(preItems, postItems, accountKeys, mints) {
  const pre = tokenBalances(preItems, accountKeys, mints);
  const post = tokenBalances(postItems, accountKeys, mints);
  const keys = new Set([...pre, ...post].map((item) => `${item.mint}:${item.accountIndex}`));
  return [...keys].map((key) => {
    const [mint, indexText] = key.split(":");
    const accountIndex = Number(indexText);
    const before = pre.find((item) => item.mint === mint && item.accountIndex === accountIndex);
    const after = post.find((item) => item.mint === mint && item.accountIndex === accountIndex);
    const rawBefore = BigInt(before?.rawAmount || "0");
    const rawAfter = BigInt(after?.rawAmount || "0");
    return {
      mint,
      accountIndex,
      tokenAccount: keyString(accountKeys[accountIndex]),
      ownerBefore: before?.owner || null,
      ownerAfter: after?.owner || null,
      rawBefore: rawBefore.toString(),
      rawAfter: rawAfter.toString(),
      rawDelta: (rawAfter - rawBefore).toString(),
      decimals: after?.decimals ?? before?.decimals ?? null
    };
  }).filter((item) => item.rawDelta !== "0" || item.ownerBefore !== item.ownerAfter);
}

function parsedDmrInstructions(tx, dmrTokenAccounts) {
  const groups = [
    ...(tx?.transaction?.message?.instructions || []).map((ix) => ({ ix, inner: false })),
    ...((tx?.meta?.innerInstructions || []).flatMap((group) =>
      (group.instructions || []).map((ix) => ({ ix, inner: true })))
    )
  ];
  return groups.filter(({ ix }) => {
    const info = ix?.parsed?.info || {};
    return info.mint === DMR_MINT ||
      (ix?.program === "spl-token" || ix?.program === "spl-token-2022") &&
        [info.source, info.destination, info.account].some((address) => address && dmrTokenAccounts.has(address));
  }).map(({ ix, inner }) => ({
    program: ix.program || null,
    programId: ix.programId?.toBase58?.() || null,
    type: ix.parsed?.type || null,
    inner,
    info: ix.parsed?.info || null
  })).filter((ix) => ix.info?.mint === DMR_MINT || ix.info?.authority || ix.info?.source || ix.info?.destination);
}

async function main() {
  if (!process.env.EXPECTED_WALLET) throw new Error("EXPECTED_WALLET_REQUIRED");
  const owner = new PublicKey(process.env.EXPECTED_WALLET);
  const entrySignature = process.env.DMR_ENTRY_SIGNATURE || DEFAULT_ENTRY_SIGNATURE;
  const connection = new Connection(resolveRpcUrl(), "confirmed");

  let signatures = [];
  let before;
  let entryIndex = -1;
  while (signatures.length < MAX_SIGNATURES && entryIndex === -1) {
    const page = await connection.getSignaturesForAddress(owner, {
      limit: Math.min(PAGE_SIZE, MAX_SIGNATURES - signatures.length),
      ...(before ? { before } : {})
    }, "confirmed");
    if (!page.length) break;
    signatures.push(...page);
    entryIndex = signatures.findIndex((item) => item.signature === entrySignature);
    before = page[page.length - 1].signature;
    if (page.length < PAGE_SIZE) break;
  }

  if (entryIndex === -1) {
    const result = {
      mode: "READ_ONLY_DMR_SOL_USDC_WALLET_HISTORY_TRACE",
      expectedWallet: owner.toBase58(),
      mint: DMR_MINT,
      entrySignature,
      entrySignatureFoundInWalletHistory: false,
      signaturesInspected: signatures.length,
      historyLimit: MAX_SIGNATURES,
      historyComplete: signatures.length < MAX_SIGNATURES,
      explanation: "The entry signature was not found in the queried wallet-signature history. No conclusion about token movement can be made from this run.",
      readOnly: true, transactionCreated: false, transactionSigned: false,
      transactionSubmitted: false, ledgerModified: false
    };
    console.log("DMR SOL/USDC WALLET HISTORY TRACE:", JSON.stringify(result, null, 2));
    process.exitCode = 2;
    return;
  }

  const laterSignatures = signatures.slice(0, entryIndex);
  const transactions = [];
  for (let offset = 0; offset < laterSignatures.length; offset += TX_CONCURRENCY) {
    const batch = laterSignatures.slice(offset, offset + TX_CONCURRENCY);
    const parsed = await Promise.all(batch.map(async (item) => {
      try {
        const tx = await connection.getParsedTransaction(item.signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0
        });
        return { signature: item.signature, blockTime: item.blockTime, slot: item.slot, tx, fetchError: null };
      } catch (error) {
        return { signature: item.signature, blockTime: item.blockTime, slot: item.slot, tx: null, fetchError: error.message };
      }
    }));

    for (const item of parsed) {
      if (!item.tx) {
        transactions.push({
          signature: item.signature, blockTime: item.blockTime, slot: item.slot,
          transactionFound: false, fetchError: item.fetchError
        });
        continue;
      }
      const tx = item.tx;
      const accountKeys = tx.transaction?.message?.accountKeys || [];
      const trackedMints = [DMR_MINT, USDC_MINT, WSOL_MINT];
      const assetChanges = assetBalanceChanges(
        tx.meta?.preTokenBalances, tx.meta?.postTokenBalances, accountKeys, trackedMints
      );
      const walletIndex = accountKeys.findIndex((key) => keyString(key) === owner.toBase58());
      const nativeSolBefore = walletIndex >= 0 ? BigInt(tx.meta?.preBalances?.[walletIndex] ?? 0) : null;
      const nativeSolAfter = walletIndex >= 0 ? BigInt(tx.meta?.postBalances?.[walletIndex] ?? 0) : null;
      const dmrTokenAccounts = new Set(assetChanges
        .filter((balance) => balance.mint === DMR_MINT)
        .map((balance) => balance.tokenAccount).filter(Boolean));
      const instructions = parsedDmrInstructions(tx, dmrTokenAccounts);
      transactions.push({
        signature: item.signature,
        blockTime: item.blockTime,
        slot: item.slot,
        transactionError: tx.meta?.err ?? null,
        feePayer: keyString(accountKeys[0]),
        expectedWalletIsSigner: accountKeys.some((key) => key.signer === true && keyString(key) === owner.toBase58()),
        feeLamports: String(tx.meta?.fee ?? 0),
        nativeSolBalanceBeforeLamports: nativeSolBefore?.toString() ?? null,
        nativeSolBalanceAfterLamports: nativeSolAfter?.toString() ?? null,
        nativeSolBalanceDeltaLamports: nativeSolBefore === null || nativeSolAfter === null
          ? null : (nativeSolAfter - nativeSolBefore).toString(),
        assetBalanceChanges: assetChanges,
        dmrInstructions: instructions
      });
    }
  }

  const result = {
    mode: "READ_ONLY_DMR_SOL_USDC_WALLET_HISTORY_TRACE",
    expectedWallet: owner.toBase58(),
    mint: DMR_MINT,
    entrySignature,
    entrySignatureFoundInWalletHistory: true,
    entrySignatureSlot: signatures[entryIndex].slot,
    entrySignatureBlockTime: signatures[entryIndex].blockTime,
    signaturesInspected: signatures.length,
    laterWalletSignaturesParsed: laterSignatures.length,
    laterWalletTransactionsReported: transactions.length,
    trackedAssets: { DMR_MINT, USDC_MINT, WSOL_MINT, nativeSol: true },
    historyComplete: signatures.length < MAX_SIGNATURES,
    historyLimit: MAX_SIGNATURES,
    transactions,
    caveat: "Only transactions involving the expected wallet address were queried. A token-account authority change or transaction not including this wallet may require a mint/account-level follow-up.",
    readOnly: true,
    transactionCreated: false,
    transactionSigned: false,
    transactionSubmitted: false,
    ledgerModified: false
  };
  console.log("DMR SOL/USDC WALLET HISTORY TRACE:", JSON.stringify(result, null, 2));
  if (transactions.some((item) => item.fetchError)) process.exitCode = 2;
}

main().catch((error) => {
  console.error("DMR_WALLET_HISTORY_TRACE_FAILED:", error.message);
  process.exitCode = 1;
});
