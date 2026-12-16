"use strict";

// Verifies that the configured Solana signing key belongs to the
// expected bot wallet. This script NEVER submits a transaction.
const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");

function fail(message) {
  console.error("WALLET CHECK FAILED:", message);
  process.exit(1);
}

const encodedSecret = process.env.BS58_PRIVATE_KEY;
const expectedAddress = process.env.EXPECTED_WALLET;

if (!encodedSecret || !expectedAddress) {
  fail("BS58_PRIVATE_KEY and EXPECTED_WALLET must both be configured as runtime secrets.");
}

try {
  const secretBytes = bs58.decode(encodedSecret.trim());

  if (secretBytes.length !== 64) {
    fail("The Solana private key must decode to 64 bytes. Check that you used Phantom's Solana private key, not the recovery phrase.");
  }

  const keypair = Keypair.fromSecretKey(secretBytes);
  const derivedAddress = keypair.publicKey.toBase58();

  if (derivedAddress !== expectedAddress.trim()) {
    fail("The private key does not match EXPECTED_WALLET. No transaction was sent.");
  }

  console.log("WALLET CHECK PASSED");
  console.log("Derived public address matches EXPECTED_WALLET.");
  console.log("No transaction was created or sent.");
} catch (error) {
  if (error && error.message && error.message.startsWith("WALLET CHECK FAILED:")) {
    throw error;
  }
  fail("Could not decode or validate the Solana private key. Confirm the Phantom Solana private-key export format.");
}
