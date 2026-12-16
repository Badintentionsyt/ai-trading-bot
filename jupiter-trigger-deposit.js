"use strict";

/*
 * Predator X — validate a Jupiter Trigger V2 OTOCO deposit-craft response.
 *
 * This is deliberately a local validation boundary only. It does not call
 * Jupiter, sign a transaction, submit a deposit, or create an order.
 */

const { PublicKey, VersionedTransaction } = require("@solana/web3.js");
const {
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID
} = require("./jupiter-token-safety");

const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function publicKey(value, name) {
  if (typeof value !== "string" || !value) throw new Error(name + "_REQUIRED");
  try { return new PublicKey(value).toBase58(); }
  catch { throw new Error(name + "_INVALID"); }
}

function decodeUnsignedTransaction(encoded, expectedWallet) {
  if (typeof encoded !== "string" || !encoded || encoded.length > 200000) {
    throw new Error("DEPOSIT_TRANSACTION_INVALID");
  }
  if (!BASE64_RE.test(encoded)) throw new Error("DEPOSIT_TRANSACTION_BASE64_INVALID");

  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.toString("base64") !== encoded) {
    throw new Error("DEPOSIT_TRANSACTION_BASE64_INVALID");
  }

  let transaction;
  try { transaction = VersionedTransaction.deserialize(bytes); }
  catch { throw new Error("DEPOSIT_TRANSACTION_DESERIALIZE_FAILED"); }

  const message = transaction.message;
  const required = message.header && message.header.numRequiredSignatures;
  if (!Number.isInteger(required) || required < 1 ||
      !message.staticAccountKeys || !message.staticAccountKeys.length) {
    throw new Error("DEPOSIT_TRANSACTION_SIGNER_LAYOUT_INVALID");
  }
  if (message.staticAccountKeys[0].toBase58() !== expectedWallet) {
    throw new Error("DEPOSIT_TRANSACTION_FEE_PAYER_MISMATCH");
  }
  if (required !== 1 || transaction.signatures.length !== 1) {
    // Jupiter has returned transactions with extra required signer slots that
    // are not referenced by any instruction. Remove ONLY those provably unused
    // signer keys and remap compiled instruction indexes. Never drop a signer
    // that an instruction actually uses.
    if (transaction.signatures.length !== required ||
        transaction.signatures.some(signature => !signature.every(byte => byte === 0)) ||
        !Array.isArray(message.compiledInstructions)) {
      throw new Error("DEPOSIT_TRANSACTION_SIGNER_LAYOUT_UNSUPPORTED");
    }
    const removable = [];
    const extraSignerUsage = [];
    for (let index = 1; index < required; index += 1) {
      const uses = message.compiledInstructions.flatMap((instruction, instructionIndex) => {
        const programId = message.staticAccountKeys[instruction.programIdIndex]?.toBase58?.() || "unknown";
        const positions = (instruction.accountKeyIndexes || [])
          .map((accountIndex, accountPosition) => accountIndex === index ? accountPosition : -1)
          .filter(position => position >= 0);
        return positions.map(position => ({
          instructionIndex,
          programId,
          accountPosition: position,
          accountKeys: (instruction.accountKeyIndexes || []).map(accountIndex =>
            message.staticAccountKeys[accountIndex]?.toBase58?.() || "unknown"
          ),
          dataHex: Buffer.from(instruction.data || []).toString("hex")
        }));
      });
      if (uses.length || message.compiledInstructions.some(instruction => instruction.programIdIndex === index)) {
        extraSignerUsage.push({
          signerIndex: index,
          signer: message.staticAccountKeys[index].toBase58(),
          programIdUses: message.compiledInstructions
            .map((instruction, instructionIndex) => instruction.programIdIndex === index ? instructionIndex : -1)
            .filter(value => value >= 0),
          instructionUses: uses
        });
      } else {
        removable.push(index);
      }
    }
    if (extraSignerUsage.length) {
      throw new Error("DEPOSIT_TRANSACTION_EXTRA_SIGNERS_IN_USE:" + JSON.stringify(extraSignerUsage));
    }
    if (message.staticAccountKeys.length < required ||
        message.header.numReadonlySignedAccounts >= required) {
      throw new Error("DEPOSIT_TRANSACTION_SIGNER_LAYOUT_UNSUPPORTED");
    }
    const shiftIndex = index => index - removable.filter(removed => removed < index).length;
    message.compiledInstructions = message.compiledInstructions.map(instruction => ({
      ...instruction,
      programIdIndex: shiftIndex(instruction.programIdIndex),
      accountKeyIndexes: instruction.accountKeyIndexes.map(shiftIndex)
    }));
    message.staticAccountKeys = message.staticAccountKeys.filter((key, index) =>
      !removable.includes(index)
    );
    message.header = {
      ...message.header,
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0
    };
    transaction.signatures = [transaction.signatures[0]];
  }
  if (!transaction.signatures[0].every(byte => byte === 0)) {
    throw new Error("DEPOSIT_TRANSACTION_MUST_BE_UNSIGNED");
  }
  return transaction;
}

function associatedTokenAddress(owner, mint, tokenProgramId) {
  const [address] = PublicKey.findProgramAddressSync([
    new PublicKey(owner).toBuffer(),
    new PublicKey(tokenProgramId).toBuffer(),
    new PublicKey(mint).toBuffer()
  ], new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID));
  return address.toBase58();
}

function staticAccount(message, index) {
  const key = message.staticAccountKeys?.[index];
  if (!key) throw new Error("DEPOSIT_INSTRUCTION_ACCOUNT_LOOKUP_UNSUPPORTED");
  return key.toBase58();
}

function accountPrivileges(message, index) {
  const header = message.header;
  const keys = message.staticAccountKeys || [];
  if (!Number.isInteger(index) || index < 0 || index >= keys.length || !header) {
    throw new Error("DEPOSIT_INSTRUCTION_ACCOUNT_LOOKUP_UNSUPPORTED");
  }
  const required = header.numRequiredSignatures;
  const writableSigned = required - header.numReadonlySignedAccounts;
  const writableUnsigned = keys.length - header.numReadonlyUnsignedAccounts;
  const signer = index < required;
  const writable = signer ? index < writableSigned : index < writableUnsigned;
  return { signer, writable };
}

function requireAccountPrivileges(message, index, { signer, writable }, name) {
  const actual = accountPrivileges(message, index);
  if ((signer !== undefined && actual.signer !== signer) ||
      (writable !== undefined && actual.writable !== writable)) {
    throw new Error("DEPOSIT_ACCOUNT_PRIVILEGES_INVALID_" + name);
  }
}

function validateComputeBudgetInstruction(data) {
  if (!data.length) throw new Error("DEPOSIT_COMPUTE_BUDGET_INSTRUCTION_INVALID");
  const opcode = data[0];
  if (opcode === 1) {
    if (data.length !== 5 || data.readUInt32LE(1) > 262144) throw new Error("DEPOSIT_HEAP_FRAME_OUT_OF_BOUNDS");
    return;
  }
  if (opcode === 2) {
    if (data.length !== 5 || data.readUInt32LE(1) > 1400000) throw new Error("DEPOSIT_COMPUTE_UNIT_LIMIT_OUT_OF_BOUNDS");
    return;
  }
  if (opcode === 3) {
    if (data.length !== 9 || data.readBigUInt64LE(1) > 1000000n) throw new Error("DEPOSIT_COMPUTE_UNIT_PRICE_OUT_OF_BOUNDS");
    return;
  }
  if (opcode === 4) {
    if (data.length !== 5 || data.readUInt32LE(1) > 67108864) throw new Error("DEPOSIT_LOADED_ACCOUNT_DATA_LIMIT_OUT_OF_BOUNDS");
    return;
  }
  throw new Error("DEPOSIT_COMPUTE_BUDGET_OPCODE_UNSUPPORTED");
}

function validateDepositInstructions(transaction, {
  walletAddress, vaultAddress, inputTokenAccount, outputTokenAccount,
  outputMint, outputTokenProgramId, amountRaw
}) {
  const message = transaction.message;
  if (message.addressTableLookups?.length) {
    throw new Error("DEPOSIT_ADDRESS_LOOKUP_TABLES_UNSUPPORTED");
  }
  const compiled = message.compiledInstructions || [];
  if (!compiled.length) throw new Error("DEPOSIT_TRANSACTION_HAS_NO_INSTRUCTIONS");
  const vaultUsdcAccount = associatedTokenAddress(vaultAddress, USDC_MINT, SPL_TOKEN_PROGRAM_ID);
  const expectedOutputAccount = associatedTokenAddress(vaultAddress, outputMint, outputTokenProgramId);
  if (outputTokenAccount !== expectedOutputAccount) throw new Error("DEPOSIT_OUTPUT_ACCOUNT_DERIVATION_MISMATCH");

  let usdcTransferCount = 0;
  for (const instruction of compiled) {
    const programId = staticAccount(message, instruction.programIdIndex);
    const data = Buffer.from(instruction.data || []);

    if (programId === SPL_TOKEN_PROGRAM_ID) {
      if (data.length !== 10 || data[0] !== 12) throw new Error("DEPOSIT_TOKEN_INSTRUCTION_UNSUPPORTED");
      const indexes = instruction.accountKeyIndexes || [];
      if (indexes.length !== 4) throw new Error("DEPOSIT_TRANSFER_ACCOUNT_LAYOUT_INVALID");
      requireAccountPrivileges(message, indexes[0], { signer: false, writable: true }, "TRANSFER_SOURCE");
      requireAccountPrivileges(message, indexes[1], { signer: false, writable: false }, "TRANSFER_MINT");
      requireAccountPrivileges(message, indexes[2], { signer: false, writable: true }, "TRANSFER_DESTINATION");
      requireAccountPrivileges(message, indexes[3], { signer: true, writable: true }, "TRANSFER_AUTHORITY");
      const source = staticAccount(message, indexes[0]);
      const mint = staticAccount(message, indexes[1]);
      const destination = staticAccount(message, indexes[2]);
      const authority = staticAccount(message, indexes[3]);
      if (source !== inputTokenAccount || mint !== USDC_MINT ||
          destination !== vaultUsdcAccount || authority !== walletAddress ||
          data.readBigUInt64LE(1) !== BigInt(amountRaw) || data[9] !== 6) {
        throw new Error("DEPOSIT_USDC_TRANSFER_DETAILS_MISMATCH");
      }
      usdcTransferCount++;
      continue;
    }

    if (programId === TOKEN_2022_PROGRAM_ID) {
      throw new Error("DEPOSIT_UNEXPECTED_TOKEN_2022_INSTRUCTION");
    }

    if (programId === ASSOCIATED_TOKEN_PROGRAM_ID) {
      if (!(data.length === 0 || (data.length === 1 && data[0] === 1))) {
        throw new Error("DEPOSIT_ASSOCIATED_TOKEN_INSTRUCTION_UNSUPPORTED");
      }
      const indexes = instruction.accountKeyIndexes || [];
      if (indexes.length !== 6) throw new Error("DEPOSIT_ASSOCIATED_TOKEN_ACCOUNT_LAYOUT_INVALID");
      requireAccountPrivileges(message, indexes[0], { signer: true, writable: true }, "ATA_PAYER");
      requireAccountPrivileges(message, indexes[1], { signer: false, writable: true }, "ATA_ADDRESS");
      requireAccountPrivileges(message, indexes[2], { signer: false, writable: false }, "ATA_OWNER");
      requireAccountPrivileges(message, indexes[3], { signer: false, writable: false }, "ATA_MINT");
      requireAccountPrivileges(message, indexes[4], { signer: false, writable: false }, "ATA_SYSTEM_PROGRAM");
      requireAccountPrivileges(message, indexes[5], { signer: false, writable: false }, "ATA_TOKEN_PROGRAM");
      const payer = staticAccount(message, indexes[0]);
      const associated = staticAccount(message, indexes[1]);
      const owner = staticAccount(message, indexes[2]);
      const mint = staticAccount(message, indexes[3]);
      const systemProgram = staticAccount(message, indexes[4]);
      const tokenProgram = staticAccount(message, indexes[5]);
      if (payer !== walletAddress || owner !== vaultAddress ||
          systemProgram !== "11111111111111111111111111111111" ||
          ![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(tokenProgram)) {
        throw new Error("DEPOSIT_ASSOCIATED_TOKEN_IDENTITY_MISMATCH");
      }
      if (mint === USDC_MINT) {
        if (tokenProgram !== SPL_TOKEN_PROGRAM_ID || associated !== vaultUsdcAccount) {
          throw new Error("DEPOSIT_VAULT_USDC_ACCOUNT_MISMATCH");
        }
      } else if (mint === outputMint) {
        if (tokenProgram !== outputTokenProgramId || associated !== outputTokenAccount) {
          throw new Error("DEPOSIT_OUTPUT_ATA_MISMATCH");
        }
      } else {
        throw new Error("DEPOSIT_ASSOCIATED_TOKEN_MINT_UNEXPECTED");
      }
      continue;
    }

    if (programId === COMPUTE_BUDGET_PROGRAM_ID) {
      validateComputeBudgetInstruction(data);
      continue;
    }
    if (programId === MEMO_PROGRAM_ID && data.length <= 256) continue;

    // Reject direct SystemProgram transfers and every unknown program.
    throw new Error("DEPOSIT_INSTRUCTION_PROGRAM_UNSUPPORTED");
  }
  if (usdcTransferCount !== 1) throw new Error("DEPOSIT_USDC_TRANSFER_COUNT_INVALID");
  return { usdcTransferCount, vaultUsdcAccount, outputTokenAccount };
}

function validateOtocoDepositCraftResponse(response, {
  walletAddress,
  vaultAddress,
  inputMint = USDC_MINT,
  outputMint,
  outputTokenProgramId,
  amountRaw
} = {}) {
  const wallet = publicKey(walletAddress, "WALLET");
  const vault = publicKey(vaultAddress, "VAULT");
  const mint = publicKey(inputMint, "INPUT_MINT");
  const output = publicKey(outputMint, "OUTPUT_MINT");
  const outputProgram = publicKey(outputTokenProgramId, "OUTPUT_TOKEN_PROGRAM");

  if (mint !== USDC_MINT) throw new Error("OTOCO_INPUT_MUST_BE_USDC");
  if (output === USDC_MINT) throw new Error("OTOCO_OUTPUT_MUST_DIFFER_FROM_USDC");
  if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(outputProgram)) throw new Error("OTOCO_OUTPUT_TOKEN_PROGRAM_UNSUPPORTED");
  const amount = String(amountRaw == null ? "" : amountRaw);
  if (!/^\d+$/.test(amount) || BigInt(amount) < 10000000n || BigInt(amount) > 20000000n) {
    throw new Error("OTOCO_AMOUNT_OUTSIDE_10_TO_20_USD_LIMIT");
  }
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new Error("DEPOSIT_CRAFT_RESPONSE_INVALID");
  }
  if (typeof response.requestId !== "string" || !REQUEST_ID_RE.test(response.requestId)) {
    throw new Error("DEPOSIT_REQUEST_ID_INVALID");
  }
  if (publicKey(response.receiverAddress, "DEPOSIT_RECEIVER") !== vault) {
    throw new Error("DEPOSIT_RECEIVER_VAULT_MISMATCH");
  }
  if (publicKey(response.mint, "DEPOSIT_MINT") !== mint) {
    throw new Error("DEPOSIT_MINT_MISMATCH");
  }
  if (String(response.amount) !== amount) throw new Error("DEPOSIT_AMOUNT_MISMATCH");
  if (response.tokenDecimals !== 6) throw new Error("DEPOSIT_USDC_DECIMALS_MISMATCH");

  const inputTokenAccount = publicKey(response.inputTokenAccount, "INPUT_TOKEN_ACCOUNT");
  const outputTokenAccount = publicKey(response.outputTokenAccount, "OUTPUT_TOKEN_ACCOUNT");
  const transaction = decodeUnsignedTransaction(response.transaction, wallet);
  const instructionValidation = validateDepositInstructions(transaction, {
    walletAddress: wallet, vaultAddress: vault, inputTokenAccount,
    outputTokenAccount, outputMint: output, outputTokenProgramId: outputProgram, amountRaw: amount
  });

  return Object.freeze({
    status: "CRAFT_RESPONSE_VALIDATED_UNSIGNED",
    liveExecution: false,
    signed: false,
    submitted: false,
    orderCreated: false,
    instructionsValidated: true,
    requestId: response.requestId,
    walletAddress: wallet,
    vaultAddress: vault,
    inputMint: mint,
    outputMint: output,
    outputTokenProgramId: outputProgram,
    amountRaw: amount,
    tokenDecimals: 6,
    inputTokenAccount,
    outputTokenAccount,
    instructionValidation,
    transaction,
    warning: "Validated unsigned transaction only. Inspect exact instructions and obtain explicit approval before any wallet signing. Passing this result does not authorize signing or order creation."
  });
}

module.exports = { USDC_MINT, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, associatedTokenAddress, decodeUnsignedTransaction, validateDepositInstructions, validateOtocoDepositCraftResponse };
