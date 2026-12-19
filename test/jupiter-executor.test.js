"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JupiterExecutor, validateAmount, validateMint, validateSignature, createKeypairFromEnvironment, LIVE_CONFIRMATION } = require("../jupiter-executor");
const { Keypair, TransactionMessage, VersionedTransaction } = require("@solana/web3.js");
const bs58 = require("bs58");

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
  assert.equal(order.telemetry.requestType, "QUOTE");
  assert.equal(order.telemetry.attemptCount, 1);
  assert.equal(Number.isFinite(order.telemetry.durationMs), true);
  assert.equal(order.telemetry.httpStatus, null);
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


function makeOrderTransaction(feePayer, additionalSigner = null) {
  const { SystemProgram } = require("@solana/web3.js");
  const instructions = additionalSigner ? [SystemProgram.transfer({
    fromPubkey: additionalSigner.publicKey,
    toPubkey: Keypair.generate().publicKey,
    lamports: 1
  })] : [];
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: feePayer.publicKey,
    recentBlockhash: feePayer.publicKey.toBase58(),
    instructions
  }).compileToV0Message());
  return Buffer.from(transaction.serialize()).toString("base64");
}

test("signs and executes a structurally valid order whose transaction fee payer matches the wallet", async () => {
  const keypair = Keypair.generate();
  const transaction = makeOrderTransaction(keypair);
  let submittedBody = null;
  const signature = bs58.encode(Buffer.alloc(64, 7));
  const executor = new JupiterExecutor({
    fetchImpl: async (url, options) => {
      assert.match(url, /\/execute$/);
      submittedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          status: "Success",
          code: 0,
          signature,
          totalInputAmount: "20000000",
          totalOutputAmount: "123456"
        })
      };
    }
  });
  const result = await executor.executeOrder({
    request: {
      inputMint: SOL,
      outputMint: USDC,
      amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL,
      outputMint: USDC,
      inAmount: "20000000",
      outAmount: "123456",
      transaction,
      requestId: "valid-order-1"
    }
  }, { keypair, confirmation: LIVE_CONFIRMATION });

  assert.equal(result.status, "Success");
  assert.equal(result.signature, signature);
  assert.equal(result.requestId, "valid-order-1");
  assert.equal(result.executionTelemetry.requestType, "EXECUTE");
  assert.equal(result.executionTelemetry.attemptCount, 1);
  assert.equal(Number.isFinite(result.executionTelemetry.durationMs), true);
  assert.equal(result.executionTelemetry.httpStatus, null);
  assert.equal(result.executionTelemetry.retryPolicy, "NO_AUTOMATIC_RETRY_AFTER_SUBMISSION");
  assert.equal(submittedBody.requestId, "valid-order-1");
  const signed = VersionedTransaction.deserialize(Buffer.from(submittedBody.signedTransaction, "base64"));
  assert.ok(signed.signatures[0].some(byte => byte !== 0));
});

test("refuses a validly encoded transaction whose fee payer differs from the requested wallet", async () => {
  const wallet = Keypair.generate();
  const otherFeePayer = Keypair.generate();
  const transaction = makeOrderTransaction(otherFeePayer, wallet);
  let called = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { called = true; throw new Error("Execution endpoint must not be called"); }
  });
  await assert.rejects(executor.executeOrder({
    request: {
      inputMint: SOL,
      outputMint: USDC,
      amount: "20000000",
      taker: wallet.publicKey.toBase58()
    },
    response: {
      inputMint: SOL,
      outputMint: USDC,
      inAmount: "20000000",
      outAmount: "123456",
      transaction,
      requestId: "wrong-fee-payer"
    }
  }, { keypair: wallet, confirmation: LIVE_CONFIRMATION }),
  /JUPITER_TRANSACTION_FEE_PAYER_MISMATCH/);
  assert.equal(called, false);
});


test("accepts only canonical 64-byte base58 Solana transaction signatures", () => {
  const bs58 = require("bs58");
  const signature = bs58.encode(Buffer.alloc(64, 7));
  assert.equal(validateSignature(signature), signature);
  for (const invalid of ["", "not-a-signature", bs58.encode(Buffer.alloc(63, 7))]) {
    assert.throws(() => validateSignature(invalid), /JUPITER_EXECUTION_SIGNATURE_INVALID/);
  }
});

test("rejects missing, zero or malformed actual swap amounts", () => {
  assert.throws(() => validateAmount(undefined), /positive integer/);
  assert.throws(() => validateAmount("0"), /positive integer/);
  assert.throws(() => validateAmount("12.5"), /positive integer/);
});


test("does not report execution success without a canonical signature and actual fill amounts", async () => {
  const keypair = Keypair.generate();
  const transaction = makeOrderTransaction(keypair);
  const base = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction, requestId: "fill-validation"
    }
  };
  const invalidSignatureExecutor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        status: "Success", code: 0, signature: "not-a-signature",
        totalInputAmount: "20000000", totalOutputAmount: "123456"
      })
    })
  });
  await assert.rejects(invalidSignatureExecutor.executeOrder(base, {
    keypair, confirmation: LIVE_CONFIRMATION
  }), /JUPITER_EXECUTION_SIGNATURE_INVALID/);

  const missingAmountsExecutor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        status: "Success", code: 0,
        signature: bs58.encode(Buffer.alloc(64, 8))
      })
    })
  });
  await assert.rejects(missingAmountsExecutor.executeOrder(base, {
    keypair, confirmation: LIVE_CONFIRMATION
  }), /positive integer/);
});


test("Jupiter order requests abort after the configured network timeout", async () => {
  const executor = new JupiterExecutor({
    timeoutMs: 5,
    rateLimitRetries: 0,
    fetchImpl: async (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error("request aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    })
  });
  await assert.rejects(executor.getOrder({
    inputMint: SOL,
    outputMint: USDC,
    amount: "20000000"
  }), error => error.name === "AbortError");
  assert.throws(() => new JupiterExecutor({
    timeoutMs: 0,
    fetchImpl: async () => ({})
  }), /JUPITER_HTTP_TIMEOUT_INVALID/);
});


test("Jupiter HTTP timeout remains active while the response body is being parsed", async () => {
  const executor = new JupiterExecutor({
    timeoutMs: 5,
    rateLimitRetries: 0,
    fetchImpl: async (url, options) => ({
      ok: true,
      json: async () => new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const error = new Error("body aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      })
    })
  });
  await assert.rejects(executor.getOrder({
    inputMint: SOL,
    outputMint: USDC,
    amount: "20000000"
  }), error => error.name === "AbortError");
});


test("loads only a 64-byte secret key matching the configured wallet", () => {
  const keypair = Keypair.generate();
  const env = {
    BS58_PRIVATE_KEY: bs58.encode(keypair.secretKey),
    EXPECTED_WALLET: keypair.publicKey.toBase58()
  };
  const loaded = createKeypairFromEnvironment(env);
  assert.equal(loaded.publicKey.toBase58(), env.EXPECTED_WALLET);
  assert.throws(() => createKeypairFromEnvironment({
    ...env,
    EXPECTED_WALLET: Keypair.generate().publicKey.toBase58()
  }), /does not match EXPECTED_WALLET/);
  assert.throws(() => createKeypairFromEnvironment({
    BS58_PRIVATE_KEY: bs58.encode(Buffer.alloc(32, 1)),
    EXPECTED_WALLET: env.EXPECTED_WALLET
  }), /64-byte Solana secret key/);
  assert.throws(() => createKeypairFromEnvironment({}), /BS58_PRIVATE_KEY/);
});

test("rejects executor construction without a fetch implementation", () => {
  assert.throws(() => new JupiterExecutor({ fetchImpl: null }), /fetch implementation is required/);
});


test("covers non-success HTTP responses with throwing and absent text readers", async () => {
  const throwingText = new JupiterExecutor({
    rateLimitRetries: 0,
    fetchImpl: async () => ({
      ok: false, status: 503,
      text: async () => { throw new Error("body stream failed"); }
    })
  });
  await assert.rejects(
    throwingText.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
    /Jupiter \/order failed \(503\)/
  );

  const absentText = new JupiterExecutor({
    rateLimitRetries: 0,
    fetchImpl: async () => ({ ok: false, status: 502 })
  });
  await assert.rejects(
    absentText.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
    /Jupiter \/order failed \(502\)/
  );
});

test("rejects provider errorCode and errorMessage variants before accepting an order", async () => {
  for (const payload of [
    { errorCode: "ROUTE_NOT_FOUND" },
    { errorMessage: "No route available" }
  ]) {
    const executor = new JupiterExecutor({
      fetchImpl: async () => ({ ok: true, json: async () => payload })
    });
    await assert.rejects(
      executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
      /Jupiter order rejected/
    );
  }
});

test("rejects taker orders without transactions and quote-only responses containing transactions", async () => {
  const missingTransaction = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        requestId: "missing-transaction", inputMint: SOL, outputMint: USDC,
        inAmount: "1", outAmount: "2", transaction: null
      })
    })
  });
  await assert.rejects(
    missingTransaction.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1", taker: WALLET }),
    /without a signable transaction/
  );

  const unexpectedTransaction = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        requestId: "unexpected-transaction", inputMint: SOL, outputMint: USDC,
        inAmount: "1", outAmount: "2", transaction: "unexpected"
      })
    })
  });
  await assert.rejects(
    unexpectedTransaction.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
    /unexpectedly included a transaction/
  );
});

test("rejects malformed and zero Jupiter output amounts", async () => {
  for (const outAmount of ["not-an-integer", "0", "-1"]) {
    const executor = new JupiterExecutor({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          requestId: "bad-output-" + outAmount, inputMint: SOL, outputMint: USDC,
          inAmount: "1", outAmount, transaction: null
        })
      })
    });
    await assert.rejects(
      executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
      /invalid output amount/
    );
  }
});

test("rejects incomplete execution envelopes and signing-wallet mismatches before network access", async () => {
  let called = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { called = true; throw new Error("network must not be called"); }
  });
  const opts = { confirmation: LIVE_CONFIRMATION, keypair: { publicKey: { toBase58: () => WALLET } } };
  await assert.rejects(executor.executeOrder(null, opts), /valid order returned by getOrder/);
  await assert.rejects(executor.executeOrder({ request: "not-an-object", response: {} }, opts), /JUPITER_ORDER_ENVELOPE_INVALID/);
  await assert.rejects(executor.executeOrder({
    request: { inputMint: SOL, outputMint: USDC, amount: "1", taker: WALLET },
    response: { inputMint: SOL, outputMint: USDC, inAmount: "1", outAmount: "2", requestId: "x", transaction: "AAAA" }
  }, { ...opts, keypair: {} }), /Signing wallet does not match/);
  assert.equal(called, false);
});


test("rejects null, array, and primitive successful order payloads", async () => {
  for (const payload of [null, [], "unexpected", 7]) {
    const executor = new JupiterExecutor({
      fetchImpl: async () => ({ ok: true, json: async () => payload })
    });
    await assert.rejects(
      executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
      /invalid order response/
    );
  }
});

test("classifies definitive Jupiter execution failures without confusing them with unknown outcomes", async () => {
  const keypair = Keypair.generate();
  const base = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "failure-classification"
    }
  };
  const definitive = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ status: "Failed", code: 6001, signature: "provider-failure" })
    })
  });
  await assert.rejects(definitive.executeOrder(base, {
    keypair, confirmation: LIVE_CONFIRMATION
  }), error => error.code === "JUPITER_EXECUTION_FAILED" &&
    error.definitive === true && error.signature === null &&
    error.signatureValidationError === true);

  for (const payload of [
    null,
    {},
    { status: "Failed", code: 0 },
    { status: "Success", code: 1 },
    { status: "Success" }
  ]) {
    const ambiguous = new JupiterExecutor({
      fetchImpl: async () => ({ ok: true, json: async () => payload })
    });
    await assert.rejects(ambiguous.executeOrder(base, {
      keypair, confirmation: LIVE_CONFIRMATION
    }), error => error.code === "JUPITER_EXECUTION_OUTCOME_UNKNOWN" &&
      error.requestId === "failure-classification");
  }
});

test("handles non-success execution HTTP responses and malformed execution JSON as unconfirmed outcomes", async () => {
  const keypair = Keypair.generate();
  const envelope = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "http-execution-failure"
    }
  };
  const httpFailure = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: false, status: 503,
      text: async () => "provider temporarily unavailable"
    })
  });
  await assert.rejects(httpFailure.executeOrder(envelope, {
    keypair, confirmation: LIVE_CONFIRMATION
  }), /Jupiter \/execute failed \(503\): provider temporarily unavailable/);

  const malformedJson = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => { throw new SyntaxError("invalid JSON"); }
    })
  });
  await assert.rejects(malformedJson.executeOrder(envelope, {
    keypair, confirmation: LIVE_CONFIRMATION
  }), /invalid JSON/);
});

test("rejects valid base64 that is oversized or cannot deserialize as a Solana transaction", async () => {
  const keypair = Keypair.generate();
  const base = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", requestId: "malformed-transaction"
    }
  };
  const executor = new JupiterExecutor({
    fetchImpl: async () => { throw new Error("execute must not be called"); }
  });
  await assert.rejects(executor.executeOrder({
    ...base,
    response: { ...base.response, transaction: Buffer.alloc(1233).toString("base64") }
  }, { keypair, confirmation: LIVE_CONFIRMATION }),
  /JUPITER_TRANSACTION_SIZE_OR_ENCODING_INVALID/);
  await assert.rejects(executor.executeOrder({
    ...base,
    response: { ...base.response, transaction: Buffer.from("not a transaction").toString("base64") }
  }, { keypair, confirmation: LIVE_CONFIRMATION }));
});


test("forwards optional block-height and actual amount-result metadata on confirmed execution", async () => {
  const keypair = Keypair.generate();
  let submittedBody;
  let signedCallbackCompleted = false;
  const signature = bs58.encode(Buffer.alloc(64, 9));
  const executor = new JupiterExecutor({
    fetchImpl: async (_url, options) => {
      assert.equal(signedCallbackCompleted, true, "signature persistence callback must finish before /execute");
      submittedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          status: "Success",
          code: 0,
          signature,
          totalInputAmount: "20000000",
          totalOutputAmount: "123456",
          inputAmountResult: "20000000",
          outputAmountResult: "123456"
        })
      };
    }
  });
  let signedMetadata;
  const result = await executor.executeOrder({
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "block-height-order", lastValidBlockHeight: "987654"
    }
  }, { keypair, confirmation: LIVE_CONFIRMATION,
    onSigned: async value => { signedMetadata = value; signedCallbackCompleted = true; } });
  assert.equal(submittedBody.lastValidBlockHeight, "987654");
  assert.equal(signedMetadata.lastValidBlockHeight, 987654);
  assert.equal(typeof signedMetadata.signature, "string");
  assert.equal(bs58.decode(signedMetadata.signature).length, 64);
  assert.equal(result.inputAmountResult, "20000000");
  assert.equal(result.outputAmountResult, "123456");
});

test("classifies an invalid signed-intent callback as a definitive pre-submission failure", async () => {
  const keypair = Keypair.generate();
  let executeCalled = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { executeCalled = true; throw new Error("must not submit"); }
  });
  const envelope = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "invalid-signed-intent-callback"
    }
  };
  await assert.rejects(executor.executeOrder(envelope, {
    keypair, confirmation: LIVE_CONFIRMATION, onSigned: 42
  }), error => error.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED" &&
    error.definitive === true && error.executionSubmitted === false &&
    error.message === "JUPITER_ON_SIGNED_CALLBACK_INVALID");
  assert.equal(executeCalled, false);
});

test("requires a durable signed-intent callback before live submission when requested", async () => {
  const keypair = Keypair.generate();
  let executeCalled = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => {
      executeCalled = true;
      return { ok: true, json: async () => ({ status: "Success", code: 0 }) };
    }
  });
  const envelope = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "required-signed-intent-callback"
    }
  };
  await assert.rejects(executor.executeOrder(envelope, {
    keypair, confirmation: LIVE_CONFIRMATION, requireOnSigned: true
  }), error => error.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED" &&
    error.definitive === true && error.executionSubmitted === false &&
    error.message === "JUPITER_SIGNED_INTENT_CALLBACK_REQUIRED");
  assert.equal(executeCalled, false);
});

test("never submits a signed order when durable signature persistence fails", async () => {
  const keypair = Keypair.generate();
  let executeCalled = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => {
      executeCalled = true;
      return { ok: true, json: async () => ({ status: "Success", code: 0 }) };
    }
  });
  const envelope = {
    request: {
      inputMint: SOL, outputMint: USDC, amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000",
      outAmount: "123456", transaction: makeOrderTransaction(keypair),
      requestId: "signature-persistence-failure"
    }
  };
  await assert.rejects(executor.executeOrder(envelope, {
    keypair,
    confirmation: LIVE_CONFIRMATION,
    onSigned: async () => { throw new Error("durable ledger unavailable"); }
  }), error => error.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED" &&
    error.definitive === true && error.executionSubmitted === false &&
    error.message === "JUPITER_SIGNED_INTENT_PERSIST_FAILED");
  assert.equal(executeCalled, false);
});

test("rejects malformed encoded private keys and accepts an empty taker as quote-only", async () => {
  assert.throws(() => createKeypairFromEnvironment({
    BS58_PRIVATE_KEY: "0OIl-invalid-base58",
    EXPECTED_WALLET: WALLET
  }));
  let requestedUrl;
  const executor = new JupiterExecutor({
    fetchImpl: async url => {
      requestedUrl = url;
      return {
        ok: true,
        json: async () => ({
          requestId: "empty-taker-quote",
          inputMint: SOL, outputMint: USDC,
          inAmount: "1", outAmount: "2",
          transaction: undefined
        })
      };
    }
  });
  const quote = await executor.getOrder({
    inputMint: SOL, outputMint: USDC, amount: "1", taker: ""
  });
  assert.equal(quote.request.taker, null);
  assert.equal(new URL(requestedUrl).searchParams.has("taker"), false);
});


test("Jupiter executor rejects invalid timeout and missing fetch implementations", () => {
  assert.throws(() => new JupiterExecutor({ fetchImpl: null }), /fetch implementation/);
  for (const timeoutMs of [0, -1, 120001, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new JupiterExecutor({ timeoutMs }), /JUPITER_HTTP_TIMEOUT_INVALID/);
  }
});

test("Jupiter order validation rejects malformed provider payload variants", async () => {
  const cases = [
    { payload: null, error: /invalid order response/ },
    { payload: [], error: /invalid order response/ },
    { payload: { errorCode: "NO_ROUTE" }, error: /Jupiter order rejected/ },
    { payload: { errorMessage: "No route" }, error: /Jupiter order rejected/ },
    { payload: { requestId: {}, inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "1", transaction: null },
      taker: undefined, error: /missing requestId or contains an invalid requestId/ },
    { payload: { requestId: "   ", inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "1", transaction: null },
      taker: undefined, error: /missing requestId or contains an invalid requestId/ },
    { payload: { requestId: "x".repeat(257), inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "1", transaction: null },
      taker: undefined, error: /missing requestId or contains an invalid requestId/ },
    { payload: { requestId: "bad\u0000id", inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "1", transaction: null },
      taker: undefined, error: /missing requestId or contains an invalid requestId/ },
    { payload: { requestId: "x", inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "1", transaction: "signed?" },
      taker: undefined, error: /unexpectedly included a transaction/ },
    { payload: { requestId: "x", inputMint: SOL, outputMint: USDC,
      inAmount: "20000000", outAmount: "0", transaction: null },
      taker: undefined, error: /invalid output amount/ }
  ];
  for (const item of cases) {
    const executor = new JupiterExecutor({
      fetchImpl: async () => ({ ok: true, json: async () => item.payload })
    });
    await assert.rejects(executor.getOrder({
      inputMint: SOL, outputMint: USDC, amount: "20000000", taker: item.taker
    }), item.error);
  }
});

test("Jupiter HTTP errors preserve bounded text and tolerate a response without text()", async () => {
  const withText = new JupiterExecutor({
    rateLimitRetries: 0,
    fetchImpl: async () => ({
      ok: false, status: 503, text: async () => "provider unavailable"
    })
  });
  await assert.rejects(withText.getOrder({
    inputMint: SOL, outputMint: USDC, amount: "1"
  }), /503.*provider unavailable/);

  const withoutText = new JupiterExecutor({
    rateLimitRetries: 0,
    fetchImpl: async () => ({ ok: false, status: 429 })
  });
  await assert.rejects(withoutText.getOrder({
    inputMint: SOL, outputMint: USDC, amount: "1"
  }), /429/);
});

test("Jupiter order timeout propagates abort and response JSON parsing errors", async () => {
  const timeout = new JupiterExecutor({
    timeoutMs: 1,
    rateLimitRetries: 0,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  await assert.rejects(timeout.getOrder({
    inputMint: SOL, outputMint: USDC, amount: "1"
  }), /aborted/);

  const malformedJson = new JupiterExecutor({
    fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("invalid json"); } })
  });
  await assert.rejects(malformedJson.getOrder({
    inputMint: SOL, outputMint: USDC, amount: "1"
  }), /invalid json/);
});


test("covers Jupiter request validation and quote response boundary cases", async () => {
  assert.throws(() => new JupiterExecutor({ timeoutMs: 120_001, fetchImpl: async () => ({}) }),
    /JUPITER_HTTP_TIMEOUT_INVALID/);
  assert.throws(() => new JupiterExecutor({ fetchImpl: null }),
    /fetch implementation is required/);

  let optionsSeen;
  const executor = new JupiterExecutor({
    apiKey: "",
    baseUrl: "https://example.test/swap/v2///",
    fetchImpl: async (url, options) => {
      optionsSeen = { url, options };
      return {
        ok: true,
        json: async () => ({
          requestId: "boundary-quote",
          inputMint: SOL,
          outputMint: USDC,
          inAmount: "1",
          outAmount: "2",
          transaction: null
        })
      };
    }
  });
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: SOL, amount: "1" }),
    /must differ/
  );
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1", taker: " " }),
    /taker is required/
  );
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "0" }),
    /positive integer/
  );
  await executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" });
  assert.equal(optionsSeen.url.startsWith("https://example.test/swap/v2/order?"), true);
  assert.equal(Object.hasOwn(optionsSeen.options.headers, "x-api-key"), false);
  assert.equal(optionsSeen.options.headers.accept, "application/json");
});

test("rejects each malformed Jupiter execution-envelope field before signing", async () => {
  const keypair = Keypair.generate();
  const base = {
    request: {
      inputMint: SOL,
      outputMint: USDC,
      amount: "1",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL,
      outputMint: USDC,
      inAmount: "1",
      outAmount: "2",
      requestId: "valid-envelope",
      transaction: makeOrderTransaction(keypair)
    }
  };
  const executor = new JupiterExecutor({
    fetchImpl: async () => { throw new Error("network must not be reached"); }
  });
  const options = { keypair, confirmation: LIVE_CONFIRMATION };
  const invalidEnvelopes = [
    { ...base, request: { ...base.request, inputMint: USDC } },
    { ...base, request: { ...base.request, amount: "0" } },
    { ...base, response: { ...base.response, outAmount: "0" } },
    { ...base, response: { ...base.response, requestId: " " } },
    { ...base, response: { ...base.response, requestId: "x".repeat(257) } },
    { ...base, response: { ...base.response, requestId: "bad\u0000id" } },
    { ...base, response: { ...base.response, lastValidBlockHeight: 1.5 } },
    { ...base, response: { ...base.response, lastValidBlockHeight: -1 } },
    { ...base, response: { ...base.response, transaction: " " } }
  ];
  for (const envelope of invalidEnvelopes) {
    await assert.rejects(
      executor.executeOrder(envelope, options),
      error => /JUPITER_ORDER_ENVELOPE_MISMATCH|positive integer/.test(error.message)
    );
  }
});


test("signature validation rejects non-canonical and incorrectly sized base58 signatures", () => {
  const valid = bs58.encode(Buffer.alloc(64, 7));
  assert.equal(validateSignature(valid), valid);
  assert.throws(() => validateSignature(bs58.encode(Buffer.alloc(63, 7))),
    /JUPITER_EXECUTION_SIGNATURE_INVALID/);
  assert.throws(() => validateSignature("0OIl-not-base58"),
    /JUPITER_EXECUTION_SIGNATURE_INVALID/);
  assert.throws(() => validateSignature("   "),
    /JUPITER_EXECUTION_SIGNATURE_INVALID/);
});


test("order endpoint errors remain bounded when reading an unavailable error body", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () => { throw new Error("body stream unavailable"); }
    })
  });
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: USDC, amount: "1" }),
    /Jupiter \/order failed \(503\)/
  );
});

test("rejects identical input and output mints before making a provider request", async () => {
  let calls = 0;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { calls++; throw new Error("must not fetch"); }
  });
  await assert.rejects(
    executor.getOrder({ inputMint: SOL, outputMint: SOL, amount: "1" }),
    /Input and output mints must differ/
  );
  assert.equal(calls, 0);
});


test("forwards the optional block-height execution hint and normalizes absent fill details", async () => {
  const keypair = Keypair.generate();
  const transaction = makeOrderTransaction(keypair);
  let submittedBody;
  const executor = new JupiterExecutor({
    fetchImpl: async (_url, options) => {
      submittedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          status: "Success",
          code: 0,
          signature: bs58.encode(Buffer.alloc(64, 9)),
          totalInputAmount: "20000000",
          totalOutputAmount: "123456"
        })
      };
    }
  });
  const result = await executor.executeOrder({
    request: {
      inputMint: SOL,
      outputMint: USDC,
      amount: "20000000",
      taker: keypair.publicKey.toBase58()
    },
    response: {
      inputMint: SOL,
      outputMint: USDC,
      inAmount: "20000000",
      outAmount: "123456",
      transaction,
      requestId: "block-height-hint",
      lastValidBlockHeight: 987654
    }
  }, { keypair, confirmation: LIVE_CONFIRMATION });

  assert.equal(submittedBody.lastValidBlockHeight, "987654");
  assert.equal(result.status, "Success");
  assert.equal(result.inputAmountResult, null);
  assert.equal(result.outputAmountResult, null);
});


test("rejects signing keypairs with absent or non-callable public-key encoders", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => { throw new Error("network must not be called"); }
  });
  const envelope = {
    request: { inputMint: SOL, outputMint: USDC, amount: "1", taker: WALLET },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "1", outAmount: "2",
      requestId: "keypair-shape", transaction: "AAAA"
    }
  };
  for (const keypair of [null, {}, { publicKey: {} }, { publicKey: { toBase58: "not-callable" } }]) {
    await assert.rejects(
      executor.executeOrder(envelope, { keypair, confirmation: LIVE_CONFIRMATION }),
      /Signing wallet does not match/
    );
  }
});


test("executor rejects insecure or malformed Jupiter base URLs", () => {
  for (const baseUrl of ["http://api.example.test/swap/v2", "not a URL", "https://user:pass@example.test"]) {
    assert.throws(() => new JupiterExecutor({ baseUrl, fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }),
      /JUPITER_BASE_URL_INVALID/);
  }
});

test("executor HTTP timeout bounds a fetch implementation that ignores abort", async () => {
  const executor = new JupiterExecutor({
    timeoutMs: 5,
    rateLimitRetries: 0,
    fetchImpl: async () => new Promise(() => {})
  });
  await assert.rejects(executor.fetchJsonWithTimeout("https://api.jup.ag/test"), /JUPITER_HTTP_TIMEOUT/);
});

test("rejects malformed last-valid block heights in Jupiter orders", async () => {
  for (const lastValidBlockHeight of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "-1", "1.5", "1e3", "123x", Infinity]) {
    const executor = new JupiterExecutor({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          transaction: null, requestId: "invalid-block-height",
          inputMint: USDC, outputMint: SOL,
          inAmount: "20000000", outAmount: "123456",
          lastValidBlockHeight
        })
      })
    });
    await assert.rejects(
      executor.getOrder({ inputMint: USDC, outputMint: SOL, amount: "20000000" }),
      /JUPITER_LAST_VALID_BLOCK_HEIGHT_INVALID/
    );
  }
});

test("normalizes numeric-string last-valid block heights from Jupiter orders", async () => {
  const executor = new JupiterExecutor({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        transaction: null, requestId: "numeric-string-block-height",
        inputMint: USDC, outputMint: SOL,
        inAmount: "20000000", outAmount: "123456",
        lastValidBlockHeight: "987654"
      })
    })
  });
  const envelope = await executor.getOrder({
    inputMint: USDC, outputMint: SOL, amount: "20000000"
  });
  assert.equal(envelope.response.lastValidBlockHeight, 987654);
  assert.equal(typeof envelope.response.lastValidBlockHeight, "number");
});

test("executor rejects malformed fetch response envelopes and missing JSON readers", async () => {
  const malformed = new JupiterExecutor({ fetchImpl: async () => null });
  await assert.rejects(malformed.fetchJsonWithTimeout("https://api.jup.ag/test"), /JUPITER_HTTP_RESPONSE_INVALID/);
  const missingJson = new JupiterExecutor({ fetchImpl: async () => ({ ok: true }) });
  await assert.rejects(missingJson.fetchJsonWithTimeout("https://api.jup.ag/test"), /JUPITER_HTTP_RESPONSE_BODY_INVALID/);
});


test("executor rejects blank Jupiter base URLs before parsing", () => {
  for (const baseUrl of ["", "   ", null, 42]) {
    assert.throws(
      () => new JupiterExecutor({ baseUrl, fetchImpl: async () => ({ ok: true }) }),
      /JUPITER_BASE_URL_INVALID/
    );
  }
});


test("accepts a Jupiter-sponsored fee payer only when the order explicitly declares it and the taker is a required signer", async () => {
  const taker = Keypair.generate();
  const sponsor = Keypair.generate();
  const { SystemProgram } = require("@solana/web3.js");
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: sponsor.publicKey.toBase58(),
    instructions: [SystemProgram.transfer({
      fromPubkey: taker.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1
    })]
  }).compileToV0Message());
  const encoded = Buffer.from(transaction.serialize()).toString("base64");
  let submitted = false;
  let signedIntent;
  const executor = new JupiterExecutor({
    fetchImpl: async (_url, options) => {
      assert.deepEqual(signedIntent, { signature: null, lastValidBlockHeight: null });
      submitted = true;
      const body = JSON.parse(options.body);
      const signed = VersionedTransaction.deserialize(Buffer.from(body.signedTransaction, "base64"));
      assert.ok(signed.signatures.some(signature => signature.some(byte => byte !== 0)));
      return { ok: true, json: async () => ({
        status: "Success", code: 0, signature: bs58.encode(Buffer.alloc(64, 6)),
        totalInputAmount: "20000000", totalOutputAmount: "123456"
      }) };
    }
  });
  const result = await executor.executeOrder({
    request: { inputMint: SOL, outputMint: USDC, amount: "20000000", taker: taker.publicKey.toBase58() },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000", outAmount: "123456",
      transaction: encoded, requestId: "sponsored-order",
      gasless: true, signatureFeePayer: sponsor.publicKey.toBase58()
    }
  }, {
    keypair: taker,
    confirmation: LIVE_CONFIRMATION,
    requireOnSigned: true,
    onSigned: async value => { signedIntent = value; }
  });
  assert.equal(result.status, "Success");
  assert.equal(submitted, true);
});

test("rejects a mismatched fee payer unless Jupiter's exact order response proves a gasless fee payer", async () => {
  const taker = Keypair.generate();
  const sponsor = Keypair.generate();
  const { SystemProgram } = require("@solana/web3.js");
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: sponsor.publicKey.toBase58(),
    instructions: [SystemProgram.transfer({
      fromPubkey: taker.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1
    })]
  }).compileToV0Message());
  const encoded = Buffer.from(transaction.serialize()).toString("base64");
  let called = false;
  const executor = new JupiterExecutor({
    fetchImpl: async () => { called = true; throw new Error("execute must not be called"); }
  });
  for (const patch of [
    { gasless: true },
    { gasless: false, signatureFeePayer: sponsor.publicKey.toBase58() },
    { gasless: true, signatureFeePayer: Keypair.generate().publicKey.toBase58() }
  ]) {
    await assert.rejects(executor.executeOrder({
      request: { inputMint: SOL, outputMint: USDC, amount: "20000000", taker: taker.publicKey.toBase58() },
      response: {
        inputMint: SOL, outputMint: USDC, inAmount: "20000000", outAmount: "123456",
        transaction: encoded, requestId: "untrusted-sponsor", ...patch
      }
    }, { keypair: taker, confirmation: LIVE_CONFIRMATION }), error =>
      error.code === "JUPITER_PRE_SUBMISSION_VALIDATION_FAILED" &&
      error.executionSubmitted === false &&
      /FEE_PAYER_MISMATCH/.test(error.message));
  }
  assert.equal(called, false);
});


test("retries Jupiter /order HTTP 429 using Retry-After and reports actual attempts", async () => {
  let calls = 0;
  const waits = [];
  const executor = new JupiterExecutor({
    waitImpl: async ms => waits.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return {
        ok: false, status: 429,
        headers: { get: name => name === "retry-after" ? "2" : null },
        text: async () => "rate limited"
      };
      return {
        ok: true,
        json: async () => ({
          transaction: null, requestId: "after-429",
          inputMint: USDC, outputMint: SOL,
          inAmount: "20000000", outAmount: "123456"
        })
      };
    }
  });
  const order = await executor.getOrder({ inputMint: USDC, outputMint: SOL, amount: "20000000" });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [2000]);
  assert.equal(order.telemetry.attemptCount, 2);
});

test("retries transient Jupiter /order 503 responses and reports actual attempts", async () => {
  let calls = 0;
  const waits = [];
  const executor = new JupiterExecutor({
    rateLimitRetries: 2,
    waitImpl: async ms => waits.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503, text: async () => "temporarily unavailable" };
      return {
        ok: true,
        json: async () => ({
          transaction: null, requestId: "after-503",
          inputMint: USDC, outputMint: SOL,
          inAmount: "20000000", outAmount: "123456"
        })
      };
    }
  });
  const order = await executor.getOrder({ inputMint: USDC, outputMint: SOL, amount: "20000000" });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1500]);
  assert.equal(order.telemetry.attemptCount, 2);
});

test("retries transient Jupiter quote network failures but not client errors", async () => {
  let calls = 0;
  const executor = new JupiterExecutor({
    rateLimitRetries: 1,
    waitImpl: async () => {},
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      return {
        ok: true,
        json: async () => ({
          transaction: null, requestId: "after-network-error",
          inputMint: USDC, outputMint: SOL,
          inAmount: "1", outAmount: "2"
        })
      };
    }
  });
  const order = await executor.getOrder({ inputMint: USDC, outputMint: SOL, amount: "1" });
  assert.equal(order.telemetry.attemptCount, 2);
  assert.equal(calls, 2);

  let clientCalls = 0;
  const clientError = new JupiterExecutor({
    rateLimitRetries: 3,
    fetchImpl: async () => { clientCalls++; return { ok: false, status: 400, text: async () => "bad request" }; }
  });
  await assert.rejects(clientError.getOrder({ inputMint: USDC, outputMint: SOL, amount: "1" }), /400/);
  assert.equal(clientCalls, 1);
});

test("never retries Jupiter /execute POST requests after submission", async () => {
  let calls = 0;
  const executor = new JupiterExecutor({
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 429, text: async () => "rate limited" };
    }
  });
  const keypair = Keypair.generate();
  await assert.rejects(executor.executeOrder({
    request: { inputMint: SOL, outputMint: USDC, amount: "20000000", taker: keypair.publicKey.toBase58() },
    response: {
      inputMint: SOL, outputMint: USDC, inAmount: "20000000", outAmount: "123456",
      transaction: makeOrderTransaction(keypair), requestId: "no-post-retry"
    }
  }, { keypair, confirmation: LIVE_CONFIRMATION }), /Jupiter \/execute failed \(429\)/);
  assert.equal(calls, 1);
});


test("Jupiter executor rejects invalid clocks before issuing HTTP requests", async () => {
  let calls = 0;
  assert.throws(() => new JupiterExecutor({
    now: () => NaN,
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({}) }; }
  }), /JUPITER_CLOCK_INVALID/);
  const executor = new JupiterExecutor({
    now: () => 1,
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({}) }; }
  });
  executor.now = () => Infinity;
  await assert.rejects(executor.fetchJsonWithTimeout("https://api.example.test/order"),
    /JUPITER_CLOCK_INVALID/);
  assert.equal(calls, 0);
});
