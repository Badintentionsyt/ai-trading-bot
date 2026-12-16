"use strict";

// Read-only reconciliation of the recorded DMR entry transaction.
// This script never signs, submits, or modifies a transaction or position ledger.
const { Connection, PublicKey } = require("@solana/web3.js");
const { resolveRpcUrl, TOKEN_PROGRAM_IDS } = require("../read-only-balance-checker");

const DEFAULT_SIGNATURE = "5YiFJse2MoQKnXQJqPnsH8HEDF7sTWHJdBp5J3qm4CxCPRtqJKek7y8VeynxCYfDB9Z7DAYWKnKL6VsAqdDSFJLF";
const DMR_MINT = "63hc4n3M1wjJCie9Ri1t78971Ky51uH3MBkr1dYBpump";

async function main() {
  const signature = process.env.DMR_ENTRY_SIGNATURE || DEFAULT_SIGNATURE;
  const expectedWallet = process.env.EXPECTED_WALLET;
  if (!expectedWallet) throw new Error("EXPECTED_WALLET_REQUIRED");
  const owner = new PublicKey(expectedWallet);
  const mint = new PublicKey(DMR_MINT);
  const connection = new Connection(resolveRpcUrl(), "confirmed");

  const [tx, mintInfo, legacy, token2022] = await Promise.all([
    connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
      encoding: "jsonParsed"
    }),
    connection.getAccountInfo(mint, "confirmed"),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_IDS[0] }, "confirmed"),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_IDS[1] }, "confirmed")
  ]);

  const tokenAccounts = [...legacy.value, ...token2022.value].map((entry) => {
    const info = entry.account?.data?.parsed?.info || {};
    const amount = info.tokenAmount || {};
    return {
      address: entry.pubkey?.toBase58?.() || null,
      mint: info.mint || null,
      owner: info.owner || null,
      rawAmount: amount.amount || null,
      decimals: Number.isInteger(amount.decimals) ? amount.decimals : null,
      programId: entry.account?.owner?.toBase58?.() || null
    };
  });

  const tokenBalances = (tx?.meta?.postTokenBalances || [])
    .filter((x) => x.mint === DMR_MINT)
    .map((x) => ({
      accountIndex: x.accountIndex,
      owner: x.owner || null,
      mint: x.mint,
      rawAmount: x.uiTokenAmount?.amount || null,
      decimals: x.uiTokenAmount?.decimals ?? null,
      programId: x.programId || null
    }));

  const preTokenBalances = (tx?.meta?.preTokenBalances || [])
    .filter((x) => x.mint === DMR_MINT)
    .map((x) => ({
      accountIndex: x.accountIndex,
      owner: x.owner || null,
      rawAmount: x.uiTokenAmount?.amount || null,
      decimals: x.uiTokenAmount?.decimals ?? null,
      programId: x.programId || null
    }));

  const accountKeys = tx?.transaction?.message?.accountKeys || [];
  const signers = accountKeys
    .filter((x) => x.signer === true)
    .map((x) => typeof x.pubkey === "string" ? x.pubkey : x.pubkey?.toBase58?.());

  const result = {
    mode: "READ_ONLY_DMR_ENTRY_RECONCILIATION",
    signature,
    transactionFound: Boolean(tx),
    transactionError: tx?.meta?.err ?? null,
    slot: tx?.slot ?? null,
    blockTime: tx?.blockTime ?? null,
    expectedWallet: owner.toBase58(),
    expectedWalletIsSigner: signers.includes(owner.toBase58()),
    feePayer: accountKeys[0]
      ? (typeof accountKeys[0].pubkey === "string" ? accountKeys[0].pubkey : accountKeys[0].pubkey?.toBase58?.())
      : null,
    signers,
    mint: DMR_MINT,
    mintProgramOwner: mintInfo?.owner?.toBase58?.() || null,
    preTokenBalances,
    postTokenBalances: tokenBalances,
    currentWalletTokenAccounts: tokenAccounts.filter((x) => x.mint === DMR_MINT),
    currentWalletDmrRawTotal: tokenAccounts
      .filter((x) => x.mint === DMR_MINT && x.owner === owner.toBase58())
      .reduce((sum, x) => sum + BigInt(x.rawAmount || "0"), 0n).toString(),
    readOnly: true,
    transactionCreated: false,
    transactionSigned: false,
    transactionSubmitted: false,
    ledgerModified: false
  };
  console.log("DMR ENTRY RECONCILIATION:", JSON.stringify(result, null, 2));
  if (!tx) process.exitCode = 2;
}

main().catch((error) => {
  console.error("DMR_ENTRY_RECONCILIATION_FAILED:", error.message);
  process.exitCode = 1;
});
