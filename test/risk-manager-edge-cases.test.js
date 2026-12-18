"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { RiskManager } = require("../risk-manager");

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-risk-edges-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const manager = new RiskManager(path.join(dir, "risk.json"));
  await manager.init();
  const markExitPending = manager.markExitPending.bind(manager);
  manager.markExitPending = async (mint, requestId, metadata = {}) => {
    const current = manager.state?.openPositions?.[mint]?.tokenAmount;
    return markExitPending(mint, requestId, {
      ...metadata,
      ...(metadata.expectedInputAmount === undefined && current !== undefined
        ? { expectedInputAmount: current } : {})
    });
  };
  const recordClose = manager.recordClose.bind(manager);
  manager.recordClose = async value => recordClose({
    ...value,
    ...(value.expectedTokenAmount === undefined
      ? { expectedTokenAmount: manager.state?.openPositions?.[value.mint]?.tokenAmount } : {})
  });
  return manager;
}

async function open(manager, mint = "edge-mint", orderId = "edge-buy") {
  return manager.recordOpen({
    mint, costUsd: 20, tokenAmount: "100", entryPrice: 0.2, orderId
  });
}

test("checkCanOpen rejects missing, non-string and whitespace-only mints", async t => {
  const manager = await fixture(t);
  for (const mint of [undefined, null, 7, "   "]) {
    assert.equal(manager.checkCanOpen({ mint, costUsd: 20 }).reason, "INVALID_MINT");
  }
});

test("checkCanOpen rejects an already-open mint before evaluating capacity", async t => {
  const manager = await fixture(t);
  await open(manager, "already-open");
  assert.deepEqual(manager.checkCanOpen({ mint: "already-open", costUsd: 20 }), {
    ok: false, reason: "POSITION_ALREADY_OPEN"
  });
});

test("checkCanOpen fails closed for invalid, future and older-than-ten-minute marks", async t => {
  const manager = await fixture(t);
  await open(manager, "stale-mark");
  const position = manager.state.openPositions["stale-mark"];

  position.lastMarkedAt = "not-a-date";
  assert.equal(manager.checkCanOpen({ mint: "candidate-a", costUsd: 20 }).reason, "STALE_POSITION_MARKS");

  position.lastMarkedAt = new Date(Date.now() + 120_000).toISOString();
  assert.equal(manager.checkCanOpen({ mint: "candidate-b", costUsd: 20 }).reason, "STALE_POSITION_MARKS");

  position.lastMarkedAt = new Date(Date.now() - 601_000).toISOString();
  assert.equal(manager.checkCanOpen({ mint: "candidate-c", costUsd: 20 }).reason, "STALE_POSITION_MARKS");
});

test("pending entry for the same mint blocks a second reservation", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({ mint: "pending-edge", costUsd: 20, intentId: "pending-edge-1" });
  assert.deepEqual(manager.checkCanOpen({ mint: "pending-edge", costUsd: 20 }), {
    ok: false, reason: "ENTRY_ALREADY_PENDING"
  });
});

test("pending reservation can be ignored only by its own intent during fill conversion", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({ mint: "intent-edge", costUsd: 20, intentId: "intent-edge-1" });
  assert.deepEqual(manager.checkCanOpen({
    mint: "intent-edge", costUsd: 20, ignorePendingIntentId: "intent-edge-1"
  }), { ok: true });
  assert.equal(manager.checkCanOpen({
    mint: "intent-edge", costUsd: 20, ignorePendingIntentId: "different-intent"
  }).reason, "ENTRY_ALREADY_PENDING");
});

test("recordOpen rejects mismatched pending intent, duplicate order id and malformed token amounts", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({ mint: "reserved-edge", costUsd: 20, intentId: "reserved-edge-1" });
  await assert.rejects(manager.recordOpen({
    mint: "different-mint", costUsd: 20, tokenAmount: "100", entryPrice: 0.2,
    orderId: "mismatch-order", intentId: "reserved-edge-1"
  }), /PENDING_ENTRY_POSITION_MISMATCH/);

  await open(manager, "duplicate-order-mint", "unique-order");
  await assert.rejects(manager.recordOpen({
    mint: "duplicate-order-mint-2", costUsd: 20, tokenAmount: "100", entryPrice: 0.2,
    orderId: "unique-order"
  }), /MISSING_OR_DUPLICATE_ORDER_ID/);

  await assert.rejects(manager.recordOpen({
    mint: "bad-token-amount", costUsd: 20, tokenAmount: "1.5", entryPrice: 0.2,
    orderId: "bad-token-amount-order"
  }), /INVALID_TOKEN_AMOUNT/);
});

test("recordOpen rejects zero token amounts and invalid entry prices", async t => {
  const manager = await fixture(t);
  await assert.rejects(manager.recordOpen({
    mint: "zero-token", costUsd: 20, tokenAmount: "0", entryPrice: 0.2,
    orderId: "zero-token-order"
  }), /INVALID_TOKEN_AMOUNT/);
  for (const entryPrice of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(manager.recordOpen({
      mint: "bad-price-" + String(entryPrice), costUsd: 20, tokenAmount: "100",
      entryPrice, orderId: "bad-price-order-" + String(entryPrice)
    }), /INVALID_POSITION_AMOUNT_OR_PRICE/);
  }
});

test("recordOpen persists only bounded optional learning prediction and confidence values", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "learning-bounds", costUsd: 20, tokenAmount: "100", entryPrice: 0.2,
    orderId: "learning-bounds-order", learningFeatures: "not-an-object",
    learningPrediction: 2, learningConfidence: -1
  });
  const position = manager.state.openPositions["learning-bounds"];
  assert.equal(Object.hasOwn(position, "learningFeatures"), false);
  assert.equal(Object.hasOwn(position, "learningPrediction"), false);
  assert.equal(Object.hasOwn(position, "learningConfidence"), false);
});

test("updateMark rejects malformed time-exit references before mutating marks", async t => {
  const manager = await fixture(t);
  await open(manager, "reference-edge");
  const before = structuredClone(manager.state.openPositions["reference-edge"]);
  for (const reference of [
    {},
    { valueUsd: 0, at: new Date().toISOString() },
    { valueUsd: 10, at: "invalid-date" },
    { valueUsd: 10, at: 12345 }
  ]) {
    await assert.rejects(manager.updateMark("reference-edge", 18, reference), /TIME_EXIT_REFERENCE_INVALID/);
    assert.deepEqual(manager.state.openPositions["reference-edge"], before);
  }
});

test("markExitPending is idempotent for the same request and rejects conflicting or blank ids", async t => {
  const manager = await fixture(t);
  await open(manager, "exit-reservation-edge");
  await assert.rejects(manager.markExitPending("missing-position", "request"), /POSITION_NOT_FOUND/);
  await assert.rejects(manager.markExitPending("exit-reservation-edge", " "), /EXIT_REQUEST_ID_REQUIRED/);
  const first = await manager.markExitPending("exit-reservation-edge", "request-edge");
  const repeated = await manager.markExitPending("exit-reservation-edge", "request-edge");
  assert.equal(first.idempotent, false);
  assert.equal(repeated.idempotent, true);
  await assert.rejects(manager.markExitPending("exit-reservation-edge", "different-request"), /EXIT_ALREADY_PENDING/);
});

test("markExitPending requires a persisted exact sell input amount", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-exit-amount-required-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const manager = new RiskManager(path.join(dir, "risk.json"));
  await manager.init();
  await manager.recordOpen({
    mint: "required-exit-amount", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "required-exit-buy"
  });
  await assert.rejects(
    manager.markExitPending("required-exit-amount", "missing-amount-request"),
    /EXIT_PENDING_METADATA_INVALID/
  );
  const reservation = await manager.markExitPending(
    "required-exit-amount", "exact-amount-request", { expectedInputAmount: "100" }
  );
  assert.equal(reservation.expectedInputAmount, "100");
});

test("clearExitPending rejects absent reservations and mismatched request ids", async t => {
  const manager = await fixture(t);
  await open(manager, "clear-edge");
  await assert.rejects(manager.clearExitPending("clear-edge", "request"), /EXIT_NOT_PENDING/);
  await manager.markExitPending("clear-edge", "correct-request");
  await assert.rejects(manager.clearExitPending("clear-edge", "wrong-request"), /EXIT_REQUEST_ID_MISMATCH/);
  assert.equal((await manager.clearExitPending("clear-edge", "correct-request")).cleared, true);
});

test("recordClose requires an exact exit reservation and valid unique settlement data", async t => {
  const manager = await fixture(t);
  await assert.rejects(manager.recordClose({
    mint: "absent", proceedsUsd: 20, orderId: "absent-close", exitRequestId: "request"
  }), /POSITION_NOT_FOUND/);
  await open(manager, "close-edge", "close-edge-buy");
  await assert.rejects(manager.recordClose({
    mint: "close-edge", proceedsUsd: 20, orderId: "close-edge-sell", exitRequestId: "wrong"
  }), /CONFIRMED_EXIT_RESERVATION_REQUIRED/);
  await manager.markExitPending("close-edge", "close-edge-request");
  await assert.rejects(manager.recordClose({
    mint: "close-edge", proceedsUsd: -1, orderId: "close-edge-sell", exitRequestId: "close-edge-request"
  }), /INVALID_PROCEEDS/);
  await manager.recordClose({
    mint: "close-edge", proceedsUsd: 21, orderId: "close-edge-sell", exitRequestId: "close-edge-request"
  });
  await open(manager, "close-duplicate-edge", "duplicate-close-buy");
  await manager.markExitPending("close-duplicate-edge", "duplicate-close-request");
  await assert.rejects(manager.recordClose({
    mint: "close-duplicate-edge", proceedsUsd: 21, orderId: "close-edge-sell",
    exitRequestId: "duplicate-close-request"
  }), /MISSING_OR_DUPLICATE_ORDER_ID/);
});


test("checkCanOpen rejects every invalid spend boundary and legacy overexposure", async t => {
  const manager = await fixture(t);
  for (const costUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 20.000002]) {
    assert.equal(
      manager.checkCanOpen({ mint: "cost-" + String(costUsd), costUsd }).reason,
      "TRADE_SIZE_MUST_NOT_EXCEED_20_USD"
    );
  }
  // A persisted ledger can outlive a configuration change. It must not be
  // allowed to authorize another entry when its recorded exposure is already
  // above today's hard ceiling.
  manager.state.pendingEntries.push({
    intentId: "legacy-overexposure",
    mint: "legacy-mint",
    costUsd: 100,
    status: "RESERVED",
    createdAt: new Date().toISOString()
  });
  assert.deepEqual(manager.checkCanOpen({ mint: "new-mint", costUsd: 20 }), {
    ok: false, reason: "MAX_EXPOSURE"
  });
});

test("updateMark persists a valid time-exit reference together with the mark", async t => {
  const manager = await fixture(t);
  await open(manager, "valid-reference-edge");
  const reference = { valueUsd: 19.5, at: new Date().toISOString() };
  await manager.updateMark("valid-reference-edge", 18, reference);
  const position = manager.state.openPositions["valid-reference-edge"];
  assert.equal(position.timeExitReferenceValueUsd, 19.5);
  assert.equal(position.timeExitReferenceAt, reference.at);
  assert.equal(position.unrealizedPnlUsd, -2);
});


test("persisted risk-state validator rejects malformed ledger and reservation variants", async t => {
  const manager = await fixture(t);
  await open(manager, "validation-position", "validation-order");
  const valid = structuredClone(manager.state);
  const cases = [
    [state => { state.version = 2; }],
    [state => { state.day = "today"; }],
    [state => { state.dailyRealizedPnlUsd = Number.NaN; }],
    [state => { state.openPositions = []; }],
    [state => { state.processedOrderIds = ["duplicate", "duplicate"]; }],
    [state => { state.pendingEntries = {}; }],
    [state => { state.trackedRealizedPnlUsd = Number.NaN; }],
    [state => { state.trackedRealizedPnlBaselineAt = "bad-date"; }],
    [state => { state.totalClosedTradeCount = -1; }],
    [state => { state.closedTrades = [{ mint: "x" }]; }],
    [state => { state.closedTrades = [{ mint: "x", symbol: "X", costUsd: 1, proceedsUsd: 2, realizedPnlUsd: 1, orderId: "audit-order", closedAt: new Date().toISOString(), learningPrediction: 2 }]; }],
    [state => { state.closedTrades = [{ mint: "x", symbol: "X", costUsd: 1, proceedsUsd: 2, realizedPnlUsd: 1, orderId: "audit-order", closedAt: new Date().toISOString(), learningConfidence: -0.1 }]; }],
    [state => { state.pendingEntries = [{ intentId: "", mint: "x", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [{ intentId: "x", mint: "", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [{ intentId: "x", mint: "x", costUsd: 21, status: "RESERVED", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [{ intentId: "x", mint: "x", costUsd: 1, status: "UNKNOWN", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [{ intentId: "x", mint: "x", costUsd: 1, status: "SUBMITTED", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [{ intentId: "x", mint: "x", costUsd: 1, status: "RESERVED", orderId: " ", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [
      { intentId: "one", mint: "x", costUsd: 1, status: "SUBMISSION_UNKNOWN", orderId: "duplicate-pending-order", createdAt: new Date().toISOString() },
      { intentId: "two", mint: "y", costUsd: 1, status: "SUBMISSION_UNKNOWN", orderId: "duplicate-pending-order", createdAt: new Date().toISOString() }
    ]; }],
    [state => { state.pendingEntries = [{ intentId: "processed-conflict", mint: "x", costUsd: 1, status: "SUBMISSION_UNKNOWN", orderId: "validation-order", createdAt: new Date().toISOString() }]; }],
    [state => { state.pendingEntries = [
      { intentId: "same", mint: "x", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() },
      { intentId: "same", mint: "y", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() }
    ]; }],
    [state => { state.pendingEntries = [
      { intentId: "one", mint: "x", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() },
      { intentId: "two", mint: "x", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() }
    ]; }],
    [state => { state.pendingEntries = [{ intentId: "open", mint: "validation-position", costUsd: 1, status: "RESERVED", createdAt: new Date().toISOString() }]; }],
    [state => { state.openPositions["validation-position"].symbol = 1; }],
    [state => { state.openPositions["validation-position"].costUsd = 0; }],
    [state => { state.openPositions["validation-position"].entryPrice = 0; }],
    [state => { state.openPositions["validation-position"].unrealizedPnlUsd = Number.NaN; }],
    [state => { state.openPositions["validation-position"].openedAt = "invalid"; }],
    [state => { state.openPositions["validation-position"].entryOrderId = "missing-order"; }],
    [state => { state.openPositions["validation-position"].exitPending = {}; }],
    [state => { state.openPositions["validation-position"].timeExitReferenceValueUsd = 10; }],
    [state => { state.openPositions["validation-position"].timeExitReferenceAt = "invalid"; }],
    [state => { state.openPositions["validation-position"].highWaterValueUsd = 1; }],
    [state => { state.openPositions["validation-position"].maxDrawdownPercent = 101; }],
    [state => { state.openPositions["validation-position"].lastMarkedAt = "invalid"; }],
    [state => { state.openPositions["validation-position"].learningPrediction = 2; }],
    [state => { state.openPositions["validation-position"].learningConfidence = -1; }]
  ];
  for (const [mutate] of cases) {
    const invalid = structuredClone(valid);
    mutate(invalid);
    assert.throws(() => manager.validateState(invalid), /RISK_STATE_CORRUPT/);
  }
});


test("risk ledger saves from concurrent manager instances use isolated private atomic files", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-risk-concurrent-save-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const managers = Array.from({ length: 12 }, () => new RiskManager(file));
  await Promise.all(managers.map(async manager => {
    manager.state = {
      version: 1,
      day: "2026-12-16",
      dailyRealizedPnlUsd: 0,
      trackedRealizedPnlUsd: 0,
      trackedRealizedPnlBaselineAt: new Date().toISOString(),
      totalClosedTradeCount: 0,
      closedTrades: [],
      openPositions: {},
      pendingEntries: [],
      processedOrderIds: []
    };
    await manager.save();
  }));
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(await fs.readdir(dir), ["risk.json"]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("risk ledger save cleans up its unique temporary file after filesystem failures", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-risk-save-failure-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const blocked = path.join(dir, "blocked");
  await fs.writeFile(blocked, "not a directory");
  const manager = new RiskManager(path.join(blocked, "risk.json"));
  manager.state = {};
  await assert.rejects(manager.save(), error => ["ENOTDIR", "EEXIST"].includes(error.code));
  assert.deepEqual(await fs.readdir(dir), ["blocked"]);
});


test("persisted risk validator accepts complete optional audit and reconciliation metadata", async t => {
  const manager = await fixture(t);
  await open(manager, "valid-schema-position", "valid-schema-buy");
  const state = structuredClone(manager.state);
  const now = new Date().toISOString();
  state.openPositions["valid-schema-position"].exitPending = {
    requestId: "valid-schema-exit",
    createdAt: now
  };
  Object.assign(state.openPositions["valid-schema-position"], {
    timeExitReferenceValueUsd: 22,
    timeExitReferenceAt: now,
    highWaterValueUsd: 25,
    maxDrawdownPercent: 12.5,
    lastMarkedAt: now,
    learningPrediction: 0.4,
    learningConfidence: 0.75
  });
  state.closedTrades = [{
    mint: "closed-audit-mint",
    symbol: "AUDIT",
    costUsd: 20,
    proceedsUsd: 22,
    realizedPnlUsd: 2,
    orderId: "closed-audit-sell",
    closedAt: now,
    learningPrediction: -0.2,
    learningConfidence: 0.6
  }];
  state.totalClosedTradeCount = 1;
  state.pendingEntries = [
    { intentId: "reserved-valid", mint: "reserved-valid-mint", costUsd: 10,
      status: "RESERVED", createdAt: now },
    { intentId: "unknown-valid", mint: "unknown-valid-mint", costUsd: 10,
      status: "SUBMISSION_UNKNOWN", orderId: "unknown-valid-order", createdAt: now },
    { intentId: "submitted-valid", mint: "submitted-valid-mint", costUsd: 10,
      status: "SUBMITTED", orderId: "submitted-valid-order", createdAt: now }
  ];
  assert.equal(manager.validateState(state), state);
  assert.equal(state.pendingEntries.length, 3);
});


test("pending-order lifecycle rejects conflicting transitions and preserves idempotent retries", async t => {
  const manager = await fixture(t);

  await assert.rejects(manager.reservePendingEntry({
    mint: "bad-intent", costUsd: 20, intentId: " "
  }), /PENDING_INTENT_ID_REQUIRED/);

  const reserved = await manager.reservePendingEntry({
    mint: "lifecycle-reserved", costUsd: 20, intentId: "lifecycle-intent"
  });
  assert.equal(reserved.idempotent, false);
  assert.equal((await manager.reservePendingEntry({
    mint: "lifecycle-reserved", costUsd: 20, intentId: "lifecycle-intent"
  })).idempotent, true);
  await assert.rejects(manager.reservePendingEntry({
    mint: "different-mint", costUsd: 20, intentId: "lifecycle-intent"
  }), /PENDING_INTENT_ID_CONFLICT/);
  await assert.rejects(manager.reservePendingEntry({
    mint: "lifecycle-reserved", costUsd: 19, intentId: "lifecycle-intent"
  }), /PENDING_INTENT_ID_CONFLICT/);

  await assert.rejects(manager.markPendingEntryUnknown("missing-intent"), /PENDING_ENTRY_NOT_FOUND/);
  await assert.rejects(manager.attachPendingEntryOrderId("missing-intent", "signature"), /PENDING_ENTRY_NOT_FOUND/);
  await assert.rejects(manager.markPendingEntrySubmitted("missing-intent", "signature"), /PENDING_ENTRY_NOT_FOUND/);
  await assert.rejects(manager.attachPendingEntryOrderId("lifecycle-intent", "signature"), /PENDING_ENTRY_NOT_AMBIGUOUS/);
  const unknown = await manager.markPendingEntryUnknown("lifecycle-intent", "   ");
  assert.equal(unknown.status, "SUBMISSION_UNKNOWN");
  assert.equal(Object.hasOwn(unknown, "orderId"), false);

  await assert.rejects(manager.attachPendingEntryOrderId("lifecycle-intent", " "), /ORDER_ID_REQUIRED/);
  await assert.rejects(manager.markPendingEntrySubmitted("lifecycle-intent", ""), /ORDER_ID_REQUIRED/);

  await manager.markPendingEntryUnknown("lifecycle-intent", "signature-a");
  const repeatedUnknown = await manager.markPendingEntryUnknown("lifecycle-intent");
  assert.equal(repeatedUnknown.status, "SUBMISSION_UNKNOWN");
  assert.equal(repeatedUnknown.orderId, "signature-a");
  await assert.rejects(manager.attachPendingEntryOrderId("lifecycle-intent", "signature-b"), /PENDING_ORDER_ID_CONFLICT/);
  const attached = await manager.attachPendingEntryOrderId("lifecycle-intent", "signature-a");
  assert.equal(attached.status, "SUBMITTED");
  assert.equal((await manager.markPendingEntrySubmitted("lifecycle-intent", "signature-a")).idempotent, true);
  await assert.rejects(manager.markPendingEntrySubmitted("lifecycle-intent", "signature-b"), /PENDING_ORDER_ID_CONFLICT/);

  await assert.rejects(manager.releasePendingEntry({
    intentId: "lifecycle-intent", reconciliationStatus: "UNVERIFIED", orderId: "signature-a"
  }), /PENDING_ENTRY_RELEASE_REQUIRES_CONFIRMED/);
  await assert.rejects(manager.releasePendingEntry({
    intentId: "missing-intent", reconciliationStatus: "CONFIRMED_NO_ORDER"
  }), /PENDING_ENTRY_NOT_FOUND/);
  await assert.rejects(manager.releasePendingEntry({
    intentId: "lifecycle-intent", reconciliationStatus: "CONFIRMED_NO_ORDER"
  }), /SUBMITTED_ORDER_REQUIRES_TERMINAL_REFUND_RECONCILIATION/);
  await assert.rejects(manager.releasePendingEntry({
    intentId: "lifecycle-intent", reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "wrong-signature"
  }), /SUBMITTED_ORDER_REQUIRES_TERMINAL_REFUND_RECONCILIATION/);

  const released = await manager.releasePendingEntry({
    intentId: "lifecycle-intent", reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "signature-a",
    reconciliationEvidence: {
      type: "FINALIZED_FAILED_TRANSACTION_NO_FILL",
      commitment: "finalized",
      signature: "signature-a",
      walletSignerVerified: true,
      transactionFailed: true,
      matchingFillCount: 0
    }
  });
  assert.equal(released.released, true);
  assert.equal((await manager.getPendingEntries()).length, 0);

  // A plain RESERVED intent can be safely released before any submission attempt.
  await manager.reservePendingEntry({
    mint: "reserved-no-order", costUsd: 20, intentId: "reserved-no-order"
  });
  assert.equal((await manager.releasePendingEntry({
    intentId: "reserved-no-order", reconciliationStatus: "CONFIRMED_NO_ORDER"
  })).released, true);

  await manager.reservePendingEntry({
    mint: "unknown-no-signature", costUsd: 20, intentId: "unknown-no-signature"
  });
  await manager.markPendingEntryUnknown("unknown-no-signature");
  await assert.rejects(manager.reservePendingEntry({
    mint: "must-wait-for-reconciliation", costUsd: 20, intentId: "blocked-by-unknown"
  }), /PENDING_ORDER_RECONCILIATION_REQUIRED/);
  await assert.rejects(manager.releasePendingEntry({
    intentId: "unknown-no-signature", reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "unattached-signature"
  }), /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/);
  await assert.rejects(manager.releasePendingEntry({
    intentId: "unknown-no-signature", reconciliationStatus: "CONFIRMED_NO_ORDER"
  }), /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/);
  assert.equal((await manager.getPendingEntries()).length, 1);

});


test("risk snapshot classifies invalid, future, stale and fresh pending-entry ages", async t => {
  const manager = await fixture(t);
  const now = Date.now();
  manager.state.pendingEntries = [
    { intentId: "age-invalid", mint: "age-invalid", costUsd: 5,
      status: "RESERVED", createdAt: "not-a-date" },
    { intentId: "age-future", mint: "age-future", costUsd: 5,
      status: "RESERVED", createdAt: new Date(now + 120_000).toISOString() },
    { intentId: "age-stale", mint: "age-stale", costUsd: 5,
      status: "RESERVED", createdAt: new Date(now - 601_000).toISOString() },
    { intentId: "age-fresh", mint: "age-fresh", costUsd: 5,
      status: "RESERVED", createdAt: new Date(now - 10_000).toISOString() }
  ];
  const snapshot = manager.snapshot();
  assert.equal(snapshot.pendingEntries, 4);
  assert.equal(snapshot.stalePendingEntryCount, 3);
  assert.equal(snapshot.pendingEntriesRequiringReconciliation, 0);
  assert.ok(snapshot.oldestPendingEntryAgeSeconds >= 0);
});

test("risk mark updates track a zero-value exit, peak drawdown and monotonic high water", async t => {
  const manager = await fixture(t);
  await open(manager, "drawdown-edge");
  await manager.updateMark("drawdown-edge", 30);
  const first = manager.state.openPositions["drawdown-edge"];
  assert.equal(first.highWaterValueUsd, 30);
  assert.equal(first.maxDrawdownPercent, 0);
  await manager.updateMark("drawdown-edge", 15);
  const second = manager.state.openPositions["drawdown-edge"];
  assert.equal(second.highWaterValueUsd, 30);
  assert.equal(second.maxDrawdownPercent, 50);
  await manager.updateMark("drawdown-edge", 0);
  assert.equal(manager.state.openPositions["drawdown-edge"].maxDrawdownPercent, 100);
});
