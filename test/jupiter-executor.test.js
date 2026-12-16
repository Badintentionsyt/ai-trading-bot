"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JupiterExecutor, validateAmount, validateMint } = require("../jupiter-executor");

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WALLET = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";

test("validates raw token amounts as positive integer strings", () => {
  assert.equal(validateAmount("20000000"), "20000000");
  assert.throws(() => validateAmount("0"), /positive integer/);
  assert.throws(() => validateAmount("-1"), /positive integer/);
  assert.throws(() => validateAmount("1.5"), /positive integer/);
});

test("validates Solana public keys", () => {
  assert.equal(validateMint(SOL, "mint"), SOL);
  assert.throws(() => validateMint("not-a-mint", "mint"), /valid Solana public key/);
});

test("requests a Jupiter V2 order without submitting a transaction", async () => {
  let requestedUrl;
  let requestedOptions;
  const executor = new JupiterExecutor({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return {
        ok: true,
        json: async () => ({
          transaction: "unsigned-transaction-placeholder",
          requestId: "request-123",
          inputMint: SOL,
          outputMint: USDC,
          inAmount: "20000000",
          outAmount: "123456"
        })
      };
    }
  });

  const order = await executor.getOrder({
    inputMint: SOL,
    outputMint: USDC,
    amount: "20000000",
    taker: WALLET
  });

  const parsed = new URL(requestedUrl);
  assert.equal(parsed.pathname, "/swap/v2/order");
  assert.equal(parsed.searchParams.get("inputMint"), SOL);
  assert.equal(parsed.searchParams.get("outputMint"), USDC);
  assert.equal(parsed.searchParams.get("amount"), "20000000");
  assert.equal(parsed.searchParams.get("taker"), WALLET);
  assert.equal(parsed.searchParams.get("maxSupportedTransactionVersion"), "0");
  assert.equal(requestedOptions.method, "GET");
  assert.equal(requestedOptions.headers["x-api-key"], "test-key");
  assert.equal(order.response.requestId, "request-123");
});

test("refuses live execution unless the explicit confirmation is present", async () => {
  let called = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => {
      called = true;
      throw new Error("Network should not be called");
    }
  });

  await assert.rejects(
    executor.executeOrder(
      {
        request: { taker: WALLET },
        response: { transaction: "placeholder", requestId: "request-123" }
      },
      {
        keypair: { publicKey: { toBase58: () => WALLET } },
        confirmation: ""
      }
    ),
    /LIVE_EXECUTION_LOCKED/
  );
  assert.equal(called, false);
});

test("rejects Jupiter order responses missing requestId", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        transaction: "placeholder",
        inputMint: SOL,
        outputMint: USDC,
        inAmount: "20000000",
        outAmount: "2"
      })
    })
  });

  await assert.rejects(
    executor.getOrder({
      inputMint: SOL,
      outputMint: USDC,
      amount: "20000000",
      taker: WALLET
    }),
    /missing requestId/
  );
});

test("rejects Jupiter quote if returned mints differ from the request", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        transaction: "unsigned-transaction-placeholder",
        requestId: "request-mismatch",
        inputMint: USDC,
        outputMint: SOL,
        inAmount: "20000000",
        outAmount: "123456"
      })
    })
  });
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "20000000", taker: WALLET }),
    /mint fields do not match/
  );
});

test("rejects Jupiter quote if returned input amount differs from the request", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        transaction: "unsigned-transaction-placeholder",
        requestId: "request-amount-mismatch",
        inputMint: SOL,
        outputMint: USDC,
        inAmount: "19999999",
        outAmount: "123456"
      })
    })
  });
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "20000000", taker: WALLET }),
    /input amount does not match/
  );
});


test("gets a read-only Jupiter quote without a wallet or transaction", async () => {
  let requestedUrl;
  const executor = new JupiterExecutor({
    apiKey: "test-key",
    fetchImpl: async url => {
      requestedUrl = url;
      return {
        ok: true,
        async json() {
          return {
            transaction: null,
            requestId: "quote-only-123",
            inputMint: USDC,
            outputMint: SOL,
            inAmount: "20000000",
            outAmount: "350000000"
          };
        }
      };
    }
  });

  const quote = await executor.getOrder({
    inputMint: USDC,
    outputMint: SOL,
    amount: "20000000"
  });
  const parsed = new URL(requestedUrl);
  assert.equal(parsed.searchParams.has("taker"), false);
  assert.equal(quote.request.taker, null);
  assert.equal(quote.response.transaction, null);
  assert.equal(quote.response.outAmount, "350000000");
});

test("quote-only Jupiter results cannot be executed", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => { throw new Error("Network must not be called"); }
  });
  await assert.rejects(
    executor.executeOrder(
      {
        request: { inputMint: USDC, outputMint: SOL, amount: "20000000", taker: null },
        response: { transaction: null, requestId: "quote-only-123" }
      },
      {
        keypair: { publicKey: { toBase58: () => WALLET } },
        confirmation: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK"
      }
    ),
    /Quote-only orders cannot be executed/
  );
});


test("refuses a forged or internally inconsistent order envelope before transaction signing", async () => {
  let called = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { called = true; throw new Error("Network must not be called"); }
  });
  await assert.rejects(
    executor.executeOrder({
      request: { inputMint: SOL, outputMint: USDC, amount: "20000000", taker: WALLET },
      response: {
        inputMint: USDC,
        outputMint: SOL,
        inAmount: "20000000",
        outAmount: "123456",
        transaction: "AAAA",
        requestId: "forged-request"
      }
    }, {
      keypair: { publicKey: { toBase58: () => WALLET } },
      confirmation: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK"
    }),
    /JUPITER_ORDER_ENVELOPE_MISMATCH/
  );
  assert.equal(called, false);
});

test("rejects malformed base64 transaction data before deserialization", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => { throw new Error("Network must not be called"); }
  });
  await assert.rejects(
    executor.executeOrder({
      request: { inputMint: SOL, outputMint: USDC, amount: "20000000", taker: WALLET },
      response: {
        inputMint: SOL,
        outputMint: USDC,
        inAmount: "20000000",
        outAmount: "123456",
        transaction: "not base64!",
        requestId: "malformed-request"
      }
    }, {
      keypair: { publicKey: { toBase58: () => WALLET } },
      confirmation: "I_UNDERSTAND_REAL_FUNDS_ARE_AT_RISK"
    }),
    /JUPITER_TRANSACTION_BASE64_INVALID/
  );
});
