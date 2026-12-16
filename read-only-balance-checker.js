"use strict";

// Read-only wallet + Jupiter Privy vault balance snapshot.
// This module only calls Solana JSON-RPC read methods and GET /vault.
const { PublicKey, Connection } = require("@solana/web3.js");

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// Never silently fall back to a restricted public RPC for token-account reads.
const DEFAULT_RPC = null;
const TOKEN_PROGRAM_IDS = Object.freeze([
  new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
]);

function resolveRpcUrl({ rpcUrl = process.env.SOLANA_RPC_URL, heliusApiKey = process.env.HELIUS_API_KEY } = {}) {
  const configuredUrl = typeof rpcUrl === "string" ? rpcUrl.trim() : "";
  if (configuredUrl) {
    let parsed;
    try { parsed = new URL(configuredUrl); } catch { throw new Error("SOLANA_RPC_URL_INVALID"); }
    if (parsed.protocol !== "https:") throw new Error("SOLANA_RPC_URL_MUST_USE_HTTPS");
    return configuredUrl;
  }
  const key = typeof heliusApiKey === "string" ? heliusApiKey.trim() : "";
  if (key) return "https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(key);
  throw new Error("SOLANA_RPC_URL_REQUIRED: configure GitHub Actions secret SOLANA_RPC_URL or HELIUS_API_KEY");
}

function publicKey(value, code) {
  try { return new PublicKey(value); }
  catch { throw new Error(code); }
}

function sumTokenAccounts(response, decimalsExpected = 6) {
  if (!response || !Array.isArray(response.value)) throw new Error("TOKEN_BALANCE_RESPONSE_INVALID");
  let raw = 0n;
  for (const account of response.value) {
    const info = account?.account?.data?.parsed?.info;
    const tokenAmount = info?.tokenAmount;
    if (!tokenAmount || !/^\d+$/.test(String(tokenAmount.amount)) ||
        tokenAmount.decimals !== decimalsExpected) {
      throw new Error("TOKEN_ACCOUNT_DATA_INVALID");
    }
    raw += BigInt(tokenAmount.amount);
  }
  return { raw: raw.toString(), amount: Number(raw) / (10 ** decimalsExpected) };
}

function sumMintTokenAccounts(response) {
  if (!response || !Array.isArray(response.value)) throw new Error("TOKEN_BALANCE_RESPONSE_INVALID");
  if (response.value.length === 0) return { raw: "0", decimals: null, amount: 0 };
  let raw = 0n;
  let decimals = null;
  for (const account of response.value) {
    const tokenAmount = account?.account?.data?.parsed?.info?.tokenAmount;
    if (!tokenAmount || !/^\d+$/.test(String(tokenAmount.amount)) ||
        !Number.isInteger(tokenAmount.decimals) || tokenAmount.decimals < 0 ||
        tokenAmount.decimals > 18) {
      throw new Error("TOKEN_ACCOUNT_DATA_INVALID");
    }
    if (decimals !== null && decimals !== tokenAmount.decimals) {
      throw new Error("TOKEN_ACCOUNT_DECIMALS_MISMATCH");
    }
    decimals = tokenAmount.decimals;
    raw += BigInt(tokenAmount.amount);
  }
  return { raw: raw.toString(), decimals, amount: Number(raw) / (10 ** decimals) };
}

class ReadOnlyBalanceChecker {
  constructor({ rpcUrl, heliusApiKey = process.env.HELIUS_API_KEY, connection, usdcMint = USDC_MINT } = {}) {
    this.rpcConfigurationError = null;
    if (connection) {
      this.connection = connection;
    } else {
      try {
        this.connection = new Connection(resolveRpcUrl({ rpcUrl, heliusApiKey }), "confirmed");
      } catch (error) {
        // Defer the configuration error to the read call so the scanner can
        // still produce a report; the position monitor will fail closed.
        this.connection = null;
        this.rpcConfigurationError = error;
      }
    }
    this.usdcMint = publicKey(usdcMint, "USDC_MINT_INVALID");
  }

  assertConnection() {
    if (!this.connection) throw this.rpcConfigurationError || new Error("SOLANA_RPC_CONNECTION_UNAVAILABLE");
  }

  async getTokenBalance(ownerAddress, mintAddress) {
    this.assertConnection();
    const owner = publicKey(ownerAddress, "OWNER_ADDRESS_INVALID");
    const mint = publicKey(mintAddress, "TOKEN_MINT_INVALID");
    // A mint can be owned by either the original SPL Token program or Token-2022.
    // Query both explicitly; web3.js otherwise defaults to the original program,
    // which can incorrectly report zero for a Token-2022 holding.
    const accountResponses = await Promise.all(TOKEN_PROGRAM_IDS.map(programId =>
      this.connection.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed")
    ));
    const accounts = { value: accountResponses.flatMap(response => {
      if (!response || !Array.isArray(response.value)) throw new Error("TOKEN_BALANCE_RESPONSE_INVALID");
      return response.value.filter(account => {
        const info = account?.account?.data?.parsed?.info;
        if (!info || typeof info.mint !== "string" || typeof info.owner !== "string") {
          throw new Error("TOKEN_ACCOUNT_IDENTITY_INVALID");
        }
        if (info.owner !== owner.toBase58()) throw new Error("TOKEN_ACCOUNT_OWNER_MISMATCH");
        return info.mint === mint.toBase58();
      });
    }) };
    const balance = sumMintTokenAccounts(accounts);
    return { owner: owner.toBase58(), mint: mint.toBase58(), ...balance, readOnly: true };
  }

  async getOwnerBalances(ownerAddress) {
    this.assertConnection();
    const owner = publicKey(ownerAddress, "OWNER_ADDRESS_INVALID");
    const [lamports, tokenAccounts] = await Promise.all([
      this.connection.getBalance(owner, "confirmed"),
      this.connection.getParsedTokenAccountsByOwner(owner, { mint: this.usdcMint }, "confirmed")
    ]);
    if (!Number.isSafeInteger(lamports) || lamports < 0) throw new Error("SOL_BALANCE_INVALID");
    const usdc = sumTokenAccounts(tokenAccounts);
    return {
      owner: owner.toBase58(),
      solLamports: String(lamports),
      sol: lamports / 1_000_000_000,
      usdcRaw: usdc.raw,
      usdc: usdc.amount
    };
  }

  async getWalletAndVaultBalances({ walletAddress, vault, expectedWallet = walletAddress }) {
    const wallet = publicKey(walletAddress, "WALLET_ADDRESS_INVALID").toBase58();
    if (!vault || typeof vault.userPubkey !== "string" ||
        typeof vault.vaultPubkey !== "string") {
      throw new Error("TRIGGER_VAULT_RESPONSE_INVALID");
    }
    if (publicKey(vault.userPubkey, "VAULT_USER_INVALID").toBase58() !== wallet ||
        publicKey(expectedWallet, "EXPECTED_WALLET_INVALID").toBase58() !== wallet) {
      throw new Error("VAULT_WALLET_MISMATCH");
    }
    const vaultAddress = publicKey(vault.vaultPubkey, "VAULT_ADDRESS_INVALID").toBase58();
    if (vaultAddress === wallet) throw new Error("VAULT_ADDRESS_MUST_DIFFER_FROM_WALLET");

    const [walletBalances, vaultBalances] = await Promise.all([
      this.getOwnerBalances(wallet),
      this.getOwnerBalances(vaultAddress)
    ]);
    return {
      wallet: walletBalances,
      vault: vaultBalances,
      combined: {
        sol: walletBalances.sol + vaultBalances.sol,
        usdc: walletBalances.usdc + vaultBalances.usdc,
        usdcRaw: (BigInt(walletBalances.usdcRaw) + BigInt(vaultBalances.usdcRaw)).toString()
      },
      readOnly: true,
      transactionCreated: false,
      transactionSigned: false,
      fundsMoved: false,
      orderSubmitted: false
    };
  }
}

module.exports = {
  ReadOnlyBalanceChecker, USDC_MINT, DEFAULT_RPC, TOKEN_PROGRAM_IDS, resolveRpcUrl, sumTokenAccounts, sumMintTokenAccounts
};
