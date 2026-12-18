"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  JupiterTokenSafetyChecker,
  SPL_TOKEN_PROGRAM_ID
} = require("../jupiter-token-safety");

const MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGkGZwyTDt1v";
const MINT_B = "So11111111111111111111111111111111111111112";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function token(id, overrides = {}) {
  return {
    id,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    decimals: 6,
    audit: {
      mintAuthorityDisabled: true,
      freezeAuthorityDisabled: true,
      topHoldersPercentage: 24
    },
    isVerified: false,
    organicScore: 70,
    holderCount: 1000,
    ...overrides
  };
}

function response(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

function splRugCheckSummary(mint, overrides = {}) {
  return { mint, lpLockedPct: 85, risks: [], score_normalised: 10, ...overrides };
}

function splRugCheckReport(mint, overrides = {}) {
  return {
    mint,
    risks: [],
    topHolders: [{ address: "holder-account-1", pct: 12 }, { address: "holder-account-2", pct: 8 }, { address: "holder-account-3", pct: 5 }],
    score_normalised: 15,
    ...overrides
  };
}

test("allows live execution to read verified decimals when the token audit is advisory", async () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  checker.checkMints = async mints => {
    checker.cache.set(mints[0], {
      safeForPreflight: false,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      decimals: 6,
      rejectionReason: "MINT_AUTHORITY_NOT_REVOKED"
    });
    return { [mints[0]]: checker.cache.get(mints[0]) };
  };
  const audit = await checker.checkMint(MINT_A, { refresh: true, allowUnsafe: true });
  assert.equal(audit.safeForPreflight, false);
  assert.equal(audit.decimals, 6);
  assert.equal(audit.rejectionReason, "MINT_AUTHORITY_NOT_REVOKED");
  await assert.rejects(checker.checkMint(MINT_A), /MINT_AUTHORITY_NOT_REVOKED/);
});

test("aggregates repeated owner wallets to detect concentration across token accounts", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const report = {
    topHolders: [
      { address: "account-1", owner: "wallet-a", pct: 22, insider: false },
      { address: "account-2", owner: "wallet-a", pct: 21, insider: false },
      { address: "account-3", owner: "wallet-b", pct: 5, insider: false }
    ]
  };
  assert.throws(() => checker.analyzeHolderRisk(report),
    /RUGCHECK_AGGREGATED_OWNER_CONCENTRATION_AT_OR_ABOVE_40_PERCENT/);
});

test("rejects excessive creator and RugCheck insider holdings", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.analyzeHolderRisk({
    creator: "creator-wallet",
    topHolders: [
      { owner: "creator-wallet", pct: 21, insider: false },
      { owner: "wallet-b", pct: 5, insider: false }
    ]
  }), /RUGCHECK_CREATOR_HOLDING_AT_OR_ABOVE_20_PERCENT/);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { owner: "wallet-a", pct: 14, insider: true },
      { owner: "wallet-b", pct: 12, insider: true },
      { owner: "wallet-c", pct: 4, insider: false }
    ]
  }), /RUGCHECK_INSIDER_HOLDINGS_AT_OR_ABOVE_25_PERCENT/);
});

test("exposes creator and insider metrics without inventing missing ownership links", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const result = checker.analyzeHolderRisk({
    creator: "creator-wallet",
    topHolders: [
      { owner: "creator-wallet", pct: 8, insider: true },
      { owner: "wallet-b", pct: 6, insider: false }
    ]
  });
  assert.equal(result.creatorPercentage, 8);
  assert.equal(result.insiderPercentage, 8);
  assert.equal(result.largestOwnerPercentage, 8);
  assert.equal(result.concentrationWarning, null);
});

test("batches known mints into one Jupiter Token API request and caches audits", async () => {
  const calls = [];
  const checker = new JupiterTokenSafetyChecker({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_A), token(MINT_B, { decimals: 9 })]);
      }
      const mint = url.split("/v1/tokens/")[1].split("/")[0];
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(mint));
      return response(splRugCheckReport(mint));
    }
  });

  const batch = await checker.checkMints([MINT_A, MINT_B, MINT_A]);
  assert.equal(calls.length, 5);
  assert.match(calls[0].url, /\/tokens\/v2\/search\?query=/);
  assert.equal(calls[0].options.headers["x-api-key"], "test-key");
  assert.equal(Object.keys(batch).length, 2);
  assert.equal((await checker.checkMint(MINT_A)).safeForPreflight, true);
  assert.equal(calls.length, 5);
});

test("fails closed when Jupiter does not return a mint or its audit fields", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([token(MINT_A, { audit: undefined })])
  });
  await checker.checkMints([MINT_A, MINT_B]);
  await assert.rejects(checker.checkMint(MINT_A), /TOKEN_AUDIT_DATA_MISSING/);
  await assert.rejects(checker.checkMint(MINT_B), /TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API/);
});

test("rejects enabled authorities, suspicious flags, and unsupported token programs", async () => {
  const checker = new JupiterTokenSafetyChecker({
    mintSafetyChecker: { checkMint: async () => { throw new Error("MINT_AUTHORITY_NOT_REVOKED"); } },
    fetchImpl: async () => response([
      token(MINT_A, { audit: { mintAuthorityDisabled: false, freezeAuthorityDisabled: true, topHoldersPercentage: 20 } }),
      token(MINT_B, { tokenProgram: "unknown-token-program" })
    ])
  });
  await checker.checkMints([MINT_A, MINT_B]);
  await assert.rejects(checker.checkMint(MINT_A), /MINT_AUTHORITY_NOT_REVOKED/);
  await assert.rejects(checker.checkMint(MINT_B), /UNSUPPORTED_TOKEN_PROGRAM/);

  const suspicious = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([
      token(MINT_A, { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 20, isSus: true } })
    ])
  });
  await suspicious.checkMints([MINT_A]);
  await assert.rejects(suspicious.checkMint(MINT_A), /JUPITER_FLAGGED_SUSPICIOUS/);
});

test("rejects invalid batch sizes and invalid mint addresses before network access", async () => {
  let called = false;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => { called = true; return response([]); }
  });
  await assert.rejects(checker.checkMints([]), /TOKEN_BATCH_SIZE_MUST_BE_1_TO_100/);
  await assert.rejects(checker.checkMints(["not-a-mint"]), /INVALID_MINT_ADDRESS/);
  assert.equal(called, false);
});

test("rejects malformed Token API responses and HTTP errors", async () => {
  const malformed = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ tokens: [] })
  });
  await assert.rejects(malformed.checkMints([MINT_A]), /JUPITER_TOKEN_API_RESPONSE_INVALID/);

  const failed = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ error: "denied" }, false, 403)
  });
  await assert.rejects(failed.checkMints([MINT_A]), /JUPITER_TOKEN_API_HTTP_403/);
});


test("accepts Token-2022 only when RugCheck confirms authorities and allowlisted metadata extensions", async () => {
  const calls = [];
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => {
      calls.push(url);
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_B, { tokenProgram: TOKEN_2022 })]);
      }
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(MINT_B));
      return response({
        mint: MINT_B,
        tokenProgram: TOKEN_2022,
        token: { mintAuthority: null, freezeAuthority: null, decimals: 6, isInitialized: true },
        token_extensions: {
          nonTransferable: null,
          transferFeeConfig: null,
          defaultAccountState: null,
          permanentDelegate: null,
          mintCloseAuthority: null,
          confidentialTransferMint: null,
          metadataPointer: {},
          tokenMetadata: {}
        },
        risks: [],
        topHolders: [{ address: "holder-account-1", pct: 12 }, { address: "holder-account-2", pct: 8 }],
        score_normalised: 18
      });
    },
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await checker.checkMints([MINT_B]);
  const result = await checker.checkMint(MINT_B);
  assert.equal(result.safeForPreflight, true);
  assert.deepEqual(result.token2022Extensions, ["metadataPointer", "tokenMetadata"]);
  assert.equal(result.rugCheckTopTenPercentage, 20);
  assert.equal(calls.length, 3);
});

test("rejects Token-2022 transfer hooks, unknown extensions, and danger-level RugCheck risks", async () => {
  const makeChecker = report => new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_B, { tokenProgram: TOKEN_2022 })])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_B))
        : response(report),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  const base = {
    mint: MINT_B,
    tokenProgram: TOKEN_2022,
    token: { mintAuthority: null, freezeAuthority: null, decimals: 6, isInitialized: true },
    token_extensions: {},
    risks: [],
    topHolders: [{ address: "holder-account-1", pct: 10 }],
    score_normalised: 20
  };

  const hookChecker = makeChecker({ ...base, token_extensions: { transferHook: { programId: "hook" } } });
  await hookChecker.checkMints([MINT_B]);
  await assert.rejects(hookChecker.checkMint(MINT_B), /TOKEN_2022_UNSUPPORTED_EXTENSION_transferhook/);

  const unknownChecker = makeChecker({ ...base, token_extensions: { futureUnknownExtension: {} } });
  await unknownChecker.checkMints([MINT_B]);
  await assert.rejects(unknownChecker.checkMint(MINT_B), /TOKEN_2022_UNSUPPORTED_EXTENSION_futureunknownextension/);

  const dangerChecker = makeChecker({ ...base, risks: [{ level: "danger", name: "Malicious risk" }] });
  await dangerChecker.checkMints([MINT_B]);
  await assert.rejects(dangerChecker.checkMint(MINT_B), /RUGCHECK_HIGH_RISK_FLAGGED/);
});


test("fails closed when RugCheck omits explicit authority or extension fields", async () => {
  const base = {
    mint: MINT_B,
    tokenProgram: TOKEN_2022,
    token: { freezeAuthority: null, decimals: 6, isInitialized: true },
    token_extensions: {},
    risks: [],
    topHolders: [{ address: "holder-account-1", pct: 10 }],
    score_normalised: 20
  };
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_B, { tokenProgram: TOKEN_2022 })])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_B))
        : response(base),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await checker.checkMints([MINT_B]);
  await assert.rejects(checker.checkMint(MINT_B), /RUGCHECK_TOKEN_AUTHORITY_OR_MINT_STATE_UNSAFE/);

  const { token_extensions, ...withoutExtensions } = base;
  const missingExtensions = new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_B, { tokenProgram: TOKEN_2022 })])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_B))
        : response({ ...withoutExtensions, token: { ...base.token, mintAuthority: null } })
  });
  await missingExtensions.checkMints([MINT_B]);
  await assert.rejects(missingExtensions.checkMint(MINT_B), /RUGCHECK_TOKEN_EXTENSIONS_MISSING/);
});


test("SPL audit also requires a matching clean RugCheck report and holder distribution", async () => {
  const makeChecker = report => new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_A)])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_A))
        : response(report),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  const good = makeChecker(splRugCheckReport(MINT_A));
  await good.checkMints([MINT_A]);
  assert.equal((await good.checkMint(MINT_A)).safeForPreflight, true);

  const highRisk = makeChecker(splRugCheckReport(MINT_A, {
    risks: [{ level: "high", name: "Suspicious deployer activity" }]
  }));
  await highRisk.checkMints([MINT_A]);
  await assert.rejects(highRisk.checkMint(MINT_A), /RUGCHECK_HIGH_RISK_FLAGGED/);

  const concentrated = makeChecker(splRugCheckReport(MINT_A, {
    topHolders: [{ address: "holder-large-1", pct: 25 }, { address: "holder-large-2", pct: 20 }, { address: "holder-large-3", pct: 18 }]
  }));
  await concentrated.checkMints([MINT_A]);
  await assert.rejects(concentrated.checkMint(MINT_A), /RUGCHECK_TOP_TEN_CONCENTRATION/);

  const missingLp = new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_A)])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_A, { lpLockedPct: 35 }))
        : response(splRugCheckReport(MINT_A)),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await missingLp.checkMints([MINT_A]);
  await assert.rejects(missingLp.checkMint(MINT_A), /RUGCHECK_LP_LOCK_BELOW_59_PERCENT/);

  const noLpData = new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_A)])
      : url.endsWith("/report/summary")
        ? response({ mint: MINT_A, risks: [] })
        : response(splRugCheckReport(MINT_A)),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await noLpData.checkMints([MINT_A]);
  await assert.rejects(noLpData.checkMint(MINT_A), /RUGCHECK_LP_LOCK_DATA_MISSING_OR_INVALID/);

  const missing = makeChecker({ mint: MINT_A, risks: [] });
  await missing.checkMints([MINT_A]);
  await assert.rejects(missing.checkMint(MINT_A), /RUGCHECK_TOP_HOLDER_DATA_MISSING/);
});


test("holder analysis fails closed when identities are missing and sorts concentration defensively", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [{ pct: 20 }, { pct: 5 }]
  }), /IDENTITY_MISSING/);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { address: "same-account", owner: "wallet-a", pct: 15 },
      { address: "same-account", owner: "wallet-b", pct: 10 }
    ]
  }), /DUPLICATE_HOLDER_ACCOUNT/);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { address: "holder-small", pct: 5 },
      { address: "holder-large", pct: 35 },
      { address: "holder-mid", pct: 25 }
    ]
  }), /TOP_TEN_CONCENTRATION_AT_OR_ABOVE_60_PERCENT/);
});


test("live-execution refresh bypasses cached mint audits and fetches current provider reports", async () => {
  let calls = 0;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => {
      calls++;
      if (url.includes("/tokens/v2/search?")) return response([token(MINT_A)]);
      const mint = url.split("/v1/tokens/")[1].split("/")[0];
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(mint));
      return response(splRugCheckReport(mint));
    },
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await checker.checkMint(MINT_A);
  assert.equal(calls, 3);
  await checker.checkMint(MINT_A);
  assert.equal(calls, 3);
  await checker.checkMint(MINT_A, { refresh: true });
  assert.equal(calls, 6);
});


test("holder concentration includes every reported holder rather than truncating after twenty", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const topHolders = Array.from({ length: 24 }, (_, index) => ({
    address: "holder-account-" + index,
    owner: "holder-wallet-" + index,
    pct: 0.1
  }));
  topHolders.push({
    address: "holder-account-largest",
    owner: "holder-wallet-largest",
    pct: 65
  });
  assert.throws(() => checker.analyzeHolderRisk({ topHolders }), /TOP_TEN_CONCENTRATION_AT_OR_ABOVE_60_PERCENT/);
});


test("rejects RugCheck liquidity summaries returned for a different mint", async () => {
  const checker = new JupiterTokenSafetyChecker({
    rugCheckMinIntervalMs: 0,
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) return response([token(MINT_A)]);
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(MINT_B));
      return response(splRugCheckReport(MINT_A));
    }
  });
  await checker.checkMints([MINT_A]);
  await assert.rejects(checker.checkMint(MINT_A), /RUGCHECK_SUMMARY_MINT_MISMATCH/);
});

test("rejects malformed RugCheck risk entries instead of treating them as clean", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.validateReportRisks({
    risks: [{ name: "unknown-risk-without-level" }]
  }, { risks: [] }), /RUGCHECK_RISK_RECORD_INVALID/);
  assert.throws(() => checker.validateReportRisks({
    risks: []
  }, { risks: [null] }), /RUGCHECK_RISK_RECORD_INVALID/);
});


test("token safety checker rejects invalid HTTP timeout settings", () => {
  assert.throws(() => new JupiterTokenSafetyChecker({
    timeoutMs: 0, fetchImpl: async () => response([])
  }), /TOKEN_AUDIT_HTTP_TIMEOUT_INVALID/);
  assert.throws(() => new JupiterTokenSafetyChecker({
    timeoutMs: 120001, fetchImpl: async () => response([])
  }), /TOKEN_AUDIT_HTTP_TIMEOUT_INVALID/);
  assert.throws(() => new JupiterTokenSafetyChecker({
    timeoutMs: 5000, rugCheckMinIntervalMs: -1, fetchImpl: async () => response([])
  }), /TOKEN_AUDIT_RATE_LIMIT_SETTINGS_INVALID/);
});


test("Jupiter audit validation rejects decimal, freeze-authority and holder-percentage edge values", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const base = token(MINT_A);
  for (const decimals of [-1, 19, 1.5, Number.NaN]) {
    assert.throws(() => checker.validateJupiterAudit({ ...base, decimals }), /TOKEN_DECIMALS_INVALID/);
  }
  assert.throws(() => checker.validateJupiterAudit({
    ...base, audit: { ...base.audit, freezeAuthorityDisabled: false }
  }), /FREEZE_AUTHORITY_NOT_CONFIRMED_DISABLED/);
  for (const topHoldersPercentage of [-0.01, 100.01, Number.NaN]) {
    assert.throws(() => checker.validateJupiterAudit({
      ...base, audit: { ...base.audit, topHoldersPercentage }
    }), /TOP_HOLDER_AUDIT_INVALID/);
  }
});

test("RugCheck endpoint rejects HTTP failures and non-object JSON payloads", async () => {
  const failed = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ error: "unavailable" }, false, 503),
    rugCheckMinIntervalMs: 0
  });
  await assert.rejects(failed.fetchRugCheckReport(MINT_A), /RUGCHECK_HTTP_503/);

  for (const payload of [null, [], "not-an-object"]) {
    const malformed = new JupiterTokenSafetyChecker({
      fetchImpl: async () => response(payload),
      rugCheckMinIntervalMs: 0
    });
    await assert.rejects(malformed.fetchRugCheckSummary(MINT_A), /RUGCHECK_REPORT_INVALID/);
  }
});

test("Token-2022 audit rejects mismatched program identifiers and malformed extension containers", async () => {
  const makeChecker = report => new JupiterTokenSafetyChecker({
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_B, { tokenProgram: TOKEN_2022 })])
      : url.endsWith("/report/summary")
        ? response(splRugCheckSummary(MINT_B))
        : response({
            mint: MINT_B,
            tokenProgram: TOKEN_2022,
            token: { mintAuthority: null, freezeAuthority: null, decimals: 6, isInitialized: true },
            token_extensions: {},
            risks: [],
            topHolders: [{ address: "holder-account-1", pct: 10 }],
            ...report
          }),
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  const wrongProgram = makeChecker({ tokenProgram: "unexpected-program" });
  await wrongProgram.checkMints([MINT_B]);
  await assert.rejects(wrongProgram.checkMint(MINT_B), /RUGCHECK_TOKEN_PROGRAM_MISMATCH/);

  for (const token_extensions of [[], "malformed"]) {
    const malformed = makeChecker({ token_extensions });
    await malformed.checkMints([MINT_B]);
    await assert.rejects(malformed.checkMint(MINT_B), /RUGCHECK_TOKEN_EXTENSIONS_INVALID/);
  }
});


test("ignores malformed and unrelated Token API rows while preserving unsupported-program diagnostics", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([
      null,
      {},
      { id: MINT_B, tokenProgram: SPL_TOKEN_PROGRAM_ID },
      { id: MINT_A, tokenProgram: null }
    ])
  });
  const result = await checker.checkMints([MINT_A]);
  assert.equal(result[MINT_A].safeForPreflight, false);
  assert.equal(result[MINT_A].rejectionReason, "UNSUPPORTED_TOKEN_PROGRAM");
  assert.equal(result[MINT_A].tokenProgram, null);
});

test("RugCheck endpoint queue waits only for the remaining provider interval", async () => {
  const waits = [];
  let clock = 1000;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ ok: true }),
    rugCheckMinIntervalMs: 450,
    now: () => clock,
    waitImpl: async ms => { waits.push(ms); clock += ms; }
  });
  await checker.fetchRugCheckReport(MINT_A);
  clock += 100;
  await checker.fetchRugCheckSummary(MINT_A);
  assert.deepEqual(waits, [350]);
  assert.equal(checker.lastRugCheckAt, 1450);
});

test("RugCheck risk validation rejects absent risk arrays and accepts benign case-insensitive levels", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.validateReportRisks({}, { risks: [] }), /RUGCHECK_RISK_DATA_MISSING/);
  assert.throws(() => checker.validateReportRisks({ risks: [] }, {}), /RUGCHECK_RISK_DATA_MISSING/);
  assert.doesNotThrow(() => checker.validateReportRisks(
    { risks: [{ level: "  warn  " }] },
    { risks: [{ level: "info" }] }
  ));
});

test("SPL safety result keeps unavailable optional provider metrics explicitly null", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_A, { isVerified: undefined, organicScore: undefined, holderCount: undefined })]);
      }
      if (url.endsWith("/report/summary")) {
        return response({ mint: MINT_A, lpLockedPct: 80, risks: [] });
      }
      return response({
        mint: MINT_A,
        risks: [],
        topHolders: [{ address: "holder-one", pct: 10 }]
      });
    },
    rugCheckMinIntervalMs: 0
  });
  await checker.checkMints([MINT_A]);
  const result = await checker.checkMint(MINT_A);
  assert.equal(result.safeForPreflight, true);
  assert.equal(result.rugCheckScore, null);
  assert.equal(result.organicScore, null);
  assert.equal(result.holderCount, null);
  assert.equal(result.isVerified, false);
  assert.equal(result.concentrationWarning, null);
});

test("checkMint refreshes only on explicit request and reports a missing cached result defensively", async () => {
  let calls = 0;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => { calls++; return response([]); }
  });
  checker.cache.set(MINT_A, { safeForPreflight: false, rejectionReason: "AUDIT_BLOCKED" });
  await assert.rejects(checker.checkMint(MINT_A), /AUDIT_BLOCKED/);
  assert.equal(calls, 0);
  checker.cache.set(MINT_A, null);
  await assert.rejects(checker.checkMint(MINT_A), /TOKEN_AUDIT_UNAVAILABLE/);
  assert.equal(calls, 0);
});


test("Token-2022 permits an explicitly empty extension set and ignores disabled extension values", async () => {
  for (const token_extensions of [null, {
    transferFeeConfig: false,
    permanentDelegate: null,
    metadataPointer: {},
    tokenMetadata: false
  }]) {
    const checker = new JupiterTokenSafetyChecker({
      fetchImpl: async url => url.includes("/tokens/v2/search?")
        ? response([token(MINT_B, { tokenProgram: TOKEN_2022 })])
        : url.endsWith("/report/summary")
          ? response(splRugCheckSummary(MINT_B))
          : response({
              mint: MINT_B,
              tokenProgram: TOKEN_2022,
              token: { mintAuthority: null, freezeAuthority: null, decimals: 6, isInitialized: true },
              token_extensions,
              risks: [],
              topHolders: [{ address: "holder-one", pct: 5 }]
            }),
      rugCheckMinIntervalMs: 0
    });
    await checker.checkMints([MINT_B]);
    const result = await checker.checkMint(MINT_B);
    assert.equal(result.safeForPreflight, true);
    assert.deepEqual(result.token2022Extensions,
      token_extensions ? ["metadataPointer"] : []);
  }
});

test("holder analysis rejects malformed report containers with a stable audit error", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  for (const report of [null, undefined, "malformed", []]) {
    assert.throws(() => checker.analyzeHolderRisk(report), /TOP_HOLDER_REPORT_INVALID/);
  }
});

test("holder analysis covers address-owner fallback, absent creators and invalid concentration records", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const result = checker.analyzeHolderRisk({
    creator: "creator-not-reported",
    topHolders: [
      { address: "wallet-a", pct: 10, insider: false },
      { address: "wallet-b", pct: 5 }
    ]
  });
  assert.equal(result.creatorPercentage, 0);
  assert.equal(result.largestOwnerPercentage, 10);
  assert.equal(result.insiderPercentage, 0);
  assert.equal(result.concentrationWarning, null);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [{ address: "bad-percentage", pct: 100.01 }]
  }), /TOP_HOLDER_DATA_INVALID/);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: Array.from({ length: 10001 }, (_, i) => ({ address: "holder-" + i, pct: 0 }))
  }), /TOP_HOLDER_DATA_MISSING_OR_OVERSIZED/);
});

test("Token API omits an absent API key and preserves explicit unsupported-program rejection", async () => {
  const checker = new JupiterTokenSafetyChecker({
    apiKey: "",
    fetchImpl: async (_url, options) => {
      assert.equal(Object.hasOwn(options.headers, "x-api-key"), false);
      return response([token(MINT_A, { tokenProgram: "unrecognized-program" })]);
    }
  });
  const result = await checker.checkMints([MINT_A]);
  assert.equal(result[MINT_A].safeForPreflight, false);
  assert.equal(result[MINT_A].rejectionReason, "UNSUPPORTED_TOKEN_PROGRAM");
});


test("token safety validates rate-limit configuration and skips waits when the interval has elapsed", async () => {
  for (const options of [
    { rugCheckMinIntervalMs: -1 },
    { rugCheckMinIntervalMs: 0, waitImpl: null },
    { rugCheckMinIntervalMs: 0, now: null }
  ]) {
    assert.throws(() => new JupiterTokenSafetyChecker({
      fetchImpl: async () => response({}),
      ...options
    }), /RATE_LIMIT_SETTINGS_INVALID/);
  }

  const waits = [];
  let clock = 1000;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response({ mint: MINT_A }),
    rugCheckMinIntervalMs: 450,
    now: () => clock,
    waitImpl: async ms => { waits.push(ms); }
  });
  await checker.fetchRugCheckReport(MINT_A);
  clock = 2000;
  await checker.fetchRugCheckSummary(MINT_A);
  assert.deepEqual(waits, []);
  assert.equal(checker.lastRugCheckAt, 2000);
});

test("liquidity lock accepts the 59 percent policy boundary and rejects values below it", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.equal(checker.validateLiquidityLock({ lpLockedPct: 59 }), 59);
  assert.equal(checker.validateLiquidityLock({ lpLockedPct: 69 }), 69);
  assert.equal(checker.validateLiquidityLock({ lpLockedPct: 70 }), 70);
  assert.equal(checker.validateLiquidityLock({ lpLockedPct: 80 }), 80);
  assert.equal(checker.validateLiquidityLock({ lpLockedPct: 100 }), 100);
  assert.throws(() => checker.validateLiquidityLock({ lpLockedPct: 58.99 }),
    /LP_LOCK_BELOW_59_PERCENT/);
  for (const value of [-0.01, 100.01, Number.NaN, "59"]) {
    assert.throws(() => checker.validateLiquidityLock({ lpLockedPct: value }),
      /LP_LOCK_DATA_MISSING_OR_INVALID/);
  }
});


test("duplicate Jupiter records for a requested mint are rejected as ambiguous", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([
      token(MINT_A),
      token(MINT_A, { isVerified: true, organicScore: 99 })
    ]),
    rugCheckMinIntervalMs: 0
  });
  const result = await checker.checkMints([MINT_A]);
  assert.equal(result[MINT_A].safeForPreflight, false);
  assert.equal(result[MINT_A].rejectionReason, "JUPITER_TOKEN_API_DUPLICATE_MINT_RECORD");
  await assert.rejects(checker.checkMint(MINT_A), /JUPITER_TOKEN_API_DUPLICATE_MINT_RECORD/);
});


test("RugCheck risk validation independently rejects malformed and dangerous summary records", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.validateReportRisks({ risks: [] }, { risks: null }), /RUGCHECK_RISK_DATA_MISSING/);
  assert.throws(() => checker.validateReportRisks({ risks: [null] }, { risks: [] }), /RUGCHECK_RISK_RECORD_INVALID/);
  assert.throws(() => checker.validateReportRisks({ risks: [{ level: "  " }] }, { risks: [] }), /RUGCHECK_RISK_RECORD_INVALID/);
  assert.throws(() => checker.validateReportRisks({ risks: [{ level: " HIGH " }] }, { risks: [] }), /RUGCHECK_HIGH_RISK_FLAGGED/);
  assert.doesNotThrow(() => checker.validateReportRisks(
    { risks: [{ level: "warn" }, { level: "info" }] },
    { risks: [{ level: "low" }] }
  ));
});

test("rejects holder reports whose combined percentages exceed total token supply", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { address: "holder-a", pct: 55 },
      { address: "holder-b", pct: 45.01 }
    ]
  }), /RUGCHECK_TOP_HOLDER_PERCENTAGES_EXCEED_TOTAL_SUPPLY/);
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { address: "holder-a", pct: 60 },
      { address: "holder-b", pct: 60 }
    ]
  }), /RUGCHECK_TOP_HOLDER_PERCENTAGES_EXCEED_TOTAL_SUPPLY/);
});

test("fails closed on unknown RugCheck risk severities but accepts recognized non-danger levels", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.validateReportRisks(
    { risks: [{ level: "critical" }] },
    { risks: [] }
  ), /RUGCHECK_RISK_LEVEL_UNKNOWN/);
  assert.throws(() => checker.validateReportRisks(
    { risks: [] },
    { risks: [{ level: "future-severity" }] }
  ), /RUGCHECK_RISK_LEVEL_UNKNOWN/);
  assert.doesNotThrow(() => checker.validateReportRisks(
    { risks: [{ level: "warn" }, { level: "info" }, { level: "low" }] },
    { risks: [{ level: "warning" }, { level: "medium" }] }
  ));
});


test("holder analysis normalizes blank owner and creator fields without losing concentration warnings", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  const result = checker.analyzeHolderRisk({
    creator: "   ",
    topHolders: [
      { address: "  wallet-fallback  ", owner: "   ", pct: 16, insider: false },
      { address: "wallet-b", owner: "", pct: 3 }
    ]
  });

  assert.equal(result.largestOwnerPercentage, 16);
  assert.equal(result.creatorPercentage, null);
  assert.equal(result.insiderPercentage, 0);
  assert.equal(result.concentrationWarning, "ELEVATED_CREATOR_OWNER_OR_INSIDER_CONCENTRATION");
});


test("holder analysis rejects duplicate token accounts even when they share one owner", () => {
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  assert.throws(() => checker.analyzeHolderRisk({
    topHolders: [
      { address: "same-token-account", owner: "wallet-a", pct: 4 },
      { address: "same-token-account", owner: "wallet-a", pct: 3 }
    ]
  }), /RUGCHECK_DUPLICATE_HOLDER_ACCOUNT/);
});


test("checkMint reuses a cached rejection until an explicit refresh is requested", async () => {
  let calls = 0;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => {
      calls++;
      return response([]);
    }
  });

  await assert.rejects(checker.checkMint(MINT_A), /TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API/);
  await assert.rejects(checker.checkMint(MINT_A), /TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API/);
  assert.equal(calls, 1);

  await assert.rejects(checker.checkMint(MINT_A, { refresh: true }),
    /TOKEN_NOT_FOUND_IN_JUPITER_TOKEN_API/);
  assert.equal(calls, 2);
});


test("reports elevated Jupiter holder concentration and safely normalizes optional audit metadata", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_A, {
          audit: {
            mintAuthorityDisabled: true,
            freezeAuthorityDisabled: true,
            topHoldersPercentage: 40
          },
          isVerified: false,
          organicScore: Number.NaN,
          holderCount: Number.NaN
        })]);
      }
      const mint = url.split("/v1/tokens/")[1].split("/")[0];
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(mint));
      return response(splRugCheckReport(mint, { score_normalised: Number.NaN }));
    },
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });

  await checker.checkMints([MINT_A]);
  const result = await checker.checkMint(MINT_A);
  assert.equal(result.safeForPreflight, true);
  assert.equal(result.concentrationWarning, "Jupiter reports elevated holder concentration.");
  assert.equal(result.rugCheckScore, null);
  assert.equal(result.isVerified, false);
  assert.equal(result.organicScore, null);
  assert.equal(result.holderCount, null);
});

test("reports the Token-2022 concentration warning at its distinct Jupiter threshold", async () => {
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_B, {
          tokenProgram: TOKEN_2022,
          audit: {
            mintAuthorityDisabled: true,
            freezeAuthorityDisabled: true,
            topHoldersPercentage: 50
          }
        })]);
      }
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(MINT_B));
      return response({
        mint: MINT_B,
        tokenProgram: TOKEN_2022,
        token: { mintAuthority: null, freezeAuthority: null, decimals: 6, isInitialized: true },
        token_extensions: {},
        risks: [],
        topHolders: [{ address: "holder-account-1", pct: 10 }],
        score_normalised: null
      });
    },
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });

  await checker.checkMints([MINT_B]);
  const result = await checker.checkMint(MINT_B);
  assert.equal(result.safeForPreflight, true);
  assert.equal(result.concentrationWarning, "Jupiter reports elevated holder concentration.");
  assert.equal(result.rugCheckScore, null);
});

test("accepts documented RugCheck summaries without mint identity and uses on-chain authority fallback", async () => {
  let onChainCalls = 0;
  const checker = new JupiterTokenSafetyChecker({
    mintSafetyChecker: {
      checkMint: async mint => {
        onChainCalls++;
        assert.equal(mint, MINT_A);
        return {
          safeForPreflight: true,
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
          decimals: 6,
          mintAuthority: null,
          freezeAuthority: null
        };
      }
    },
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) {
        return response([token(MINT_A, { audit: { topHoldersPercentage: 24 } })]);
      }
      if (url.endsWith("/report/summary")) {
        return response({ lpLockedPct: 85, risks: [], score_normalised: 10 });
      }
      return response(splRugCheckReport(MINT_A));
    },
    rugCheckMinIntervalMs: 0,
    waitImpl: async () => {}
  });
  await checker.checkMints([MINT_A]);
  const result = await checker.checkMint(MINT_A);
  assert.equal(result.safeForPreflight, true);
  assert.equal(result.mintAuthorityVerification, "SOLANA_ONCHAIN_RPC");
  assert.equal(result.mintAuthorityDisabled, true);
  assert.equal(result.freezeAuthorityDisabled, true);
  assert.equal(onChainCalls, 1);
});

test("on-chain authority fallback rejects active authorities and mismatched summary identities", async () => {
  const activeAuthority = new JupiterTokenSafetyChecker({
    mintSafetyChecker: { checkMint: async () => { throw new Error("MINT_AUTHORITY_NOT_REVOKED"); } },
    fetchImpl: async url => url.includes("/tokens/v2/search?")
      ? response([token(MINT_A, { audit: { topHoldersPercentage: 20 } })])
      : response(splRugCheckReport(MINT_A)),
    rugCheckMinIntervalMs: 0
  });
  await activeAuthority.checkMints([MINT_A]);
  await assert.rejects(activeAuthority.checkMint(MINT_A), /MINT_AUTHORITY_NOT_REVOKED/);

  const mismatchedSummary = new JupiterTokenSafetyChecker({
    mintSafetyChecker: {
      checkMint: async () => ({
        safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID, decimals: 6,
        mintAuthority: null, freezeAuthority: null
      })
    },
    fetchImpl: async url => {
      if (url.includes("/tokens/v2/search?")) return response([token(MINT_A, { audit: { topHoldersPercentage: 20 } })]);
      if (url.endsWith("/report/summary")) return response(splRugCheckSummary(MINT_B));
      return response(splRugCheckReport(MINT_A));
    },
    rugCheckMinIntervalMs: 0
  });
  await mismatchedSummary.checkMints([MINT_A]);
  await assert.rejects(mismatchedSummary.checkMint(MINT_A), /RUGCHECK_SUMMARY_MINT_MISMATCH/);
});


test("serializes Jupiter Token API requests and retries HTTP 429 using Retry-After", async () => {
  let calls = 0;
  const waits = [];
  const checker = new JupiterTokenSafetyChecker({
    // Freeze the clock so this tests the requested Retry-After duration,
    // not scheduler jitter between the retry loop's clock reads.
    now: () => 10_000,
    waitImpl: async ms => waits.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return {
        ok: false, status: 429,
        headers: { get: name => name === "retry-after" ? "1" : null }
      };
      return response([token(MINT_A, { tokenProgram: "unsupported-program" })]);
    }
  });
  const result = await checker.checkMints([MINT_A]);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1000]);
  assert.equal(result[MINT_A].safeForPreflight, false);
  assert.equal(result[MINT_A].rejectionReason, "UNSUPPORTED_TOKEN_PROGRAM");
});


test("token safety cache expires entries and enforces a strict size bound", () => {
  let now = 0;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]),
    now: () => now,
    cacheTtlMs: 100,
    maxCacheEntries: 1
  });
  checker.cache.set(MINT_A, { safeForPreflight: true });
  assert.equal(checker.cache.has(MINT_A), true);
  checker.cache.set(MINT_B, { safeForPreflight: true });
  assert.equal(checker.cache.has(MINT_A), false);
  assert.equal(checker.cache.has(MINT_B), true);
  now = 100;
  assert.equal(checker.cache.has(MINT_B), false);
  assert.equal(checker.cache.size, 0);
});

test("token safety checker coalesces concurrent audits for the same mint", async () => {
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  checker.checkMints = async mints => {
    calls++;
    await gate;
    checker.cache.set(mints[0], { safeForPreflight: true, tokenProgram: SPL_TOKEN_PROGRAM_ID });
  };
  const first = checker.checkMint(MINT_A);
  const second = checker.checkMint(MINT_A);
  assert.equal(calls, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.safeForPreflight, true);
  assert.equal(b.safeForPreflight, true);
  assert.equal(calls, 1);
});

test("token safety refresh flag and HTTPS provider endpoints are validated", async () => {
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]), baseUrl: "http://unsafe.example.test"
  }), /TOKEN_API_BASE_URL_INVALID/);
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]), rugCheckBaseUrl: "https://rug.example.test?key=secret"
  }), /RUGCHECK_BASE_URL_INVALID/);
  const checker = new JupiterTokenSafetyChecker({ fetchImpl: async () => response([]) });
  await assert.rejects(checker.checkMint(MINT_A, { refresh: "yes" }), /REFRESH_FLAG_INVALID/);
});


test("token safety cache configuration and malformed endpoints fail closed", () => {
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]), baseUrl: "not-a-url"
  }), /TOKEN_API_BASE_URL_INVALID/);
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]), cacheTtlMs: -1
  }), /TOKEN_AUDIT_RATE_LIMIT_SETTINGS_INVALID/);
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => response([]), maxCacheEntries: 0
  }), /TOKEN_AUDIT_RATE_LIMIT_SETTINGS_INVALID/);
});


test("token safety provider fails closed on invalid clock readings before network calls", async () => {
  let calls = 0;
  assert.throws(() => new JupiterTokenSafetyChecker({
    fetchImpl: async () => { calls++; return response([]); },
    now: () => NaN
  }), /TOKEN_AUDIT_CLOCK_INVALID/);
  let now = 1;
  const checker = new JupiterTokenSafetyChecker({
    fetchImpl: async () => { calls++; return response([]); },
    now: () => now
  });
  now = NaN;
  await assert.rejects(checker.fetchTokenSearch(new URLSearchParams({ query: MINT_A })),
    /TOKEN_AUDIT_CLOCK_INVALID/);
  assert.equal(calls, 0);
});
