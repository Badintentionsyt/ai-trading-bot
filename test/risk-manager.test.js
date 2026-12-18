"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const bs58 = require("bs58");
const { RiskManager } = require("../risk-manager");
const { PredatorBrain } = require("../learning-brain");

const VALID_SELL_SIGNATURE = bs58.encode(Buffer.alloc(64, 1));
const OTHER_SELL_SIGNATURE = bs58.encode(Buffer.alloc(64, 2));

function finalizedFailureEvidence(signature) {
  return {
    type: "FINALIZED_FAILED_TRANSACTION_NO_FILL",
    commitment: "finalized",
    signature,
    walletSignerVerified: true,
    transactionFailed: true,
    matchingFillCount: 0
  };
}

function completeNoSubmissionEvidence() {
  return {
    type: "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 900000,
    graceMs: 900000,
    signaturesInspected: 12,
    successfulTransactionsInspected: 12
  };
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-"));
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

test("reconciles manually sold positions only after a confirmed zero wallet balance", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "manual-sale-mint", symbol: "MANUAL", costUsd: 20,
    tokenAmount: "12345", entryPrice: 0.001, orderId: "manual-sale-entry"
  });
  const result = await manager.recordExternalZeroBalanceClose({
    mint: "manual-sale-mint", walletAddress: "confirmed-wallet"
  });
  assert.equal(result.closed, true);
  assert.equal(manager.snapshot().openPositions, 0);
  assert.equal(manager.snapshot().exposureUsd, 0);
  assert.equal(manager.state.externalClosureEvents.length, 1);
  assert.equal(manager.state.externalClosureEvents[0].realizedPnlUsd, null);
  assert.equal(manager.state.externalClosureEvents[0].proceedsUsd, null);
  assert.equal(manager.state.manualReentryBlocks[0].mint, "manual-sale-mint");
});

test("does not clear positions with unresolved exit transactions during wallet reconciliation", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "unresolved-exit-mint", costUsd: 20,
    tokenAmount: "12345", entryPrice: 0.001, orderId: "unresolved-entry"
  });
  await manager.markExitPending("unresolved-exit-mint", "unresolved-exit-request");
  const result = await manager.recordExternalZeroBalanceClose({
    mint: "unresolved-exit-mint", walletAddress: "confirmed-wallet"
  });
  assert.equal(result.closed, false);
  assert.equal(result.reason, "EXIT_OUTCOME_UNRESOLVED");
  assert.equal(manager.snapshot().openPositions, 1);
});

test("uses the configured persistent risk-state path when no constructor path is supplied", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-configured-ledger-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const previous = process.env.PREDATOR_X_RISK_STATE_PATH;
  process.env.PREDATOR_X_RISK_STATE_PATH = path.join(dir, "persistent", "risk-state.json");
  try {
    const manager = new RiskManager();
    assert.equal(manager.filePath, process.env.PREDATOR_X_RISK_STATE_PATH);
    await manager.init();
    assert.equal(JSON.parse(await fs.readFile(manager.filePath, "utf8")).version, 1);
  } finally {
    if (previous === undefined) delete process.env.PREDATOR_X_RISK_STATE_PATH;
    else process.env.PREDATOR_X_RISK_STATE_PATH = previous;
  }
});

test("initializes manual re-entry block state for a brand-new ledger", async t => {
  const manager = await fixture(t);
  assert.deepEqual(manager.state.manualReentryBlocks, []);
  assert.equal(manager.snapshot().manualReentryBlockCount, 0);
  const persisted = JSON.parse(await fs.readFile(manager.filePath, "utf8"));
  assert.deepEqual(persisted.manualReentryBlocks, []);
});

test("migrates a legacy ledger without manual re-entry blocks and persists the migration", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-legacy-reentry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const legacy = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0,
    trackedRealizedPnlUsd: 0,
    trackedRealizedPnlBaselineAt: new Date().toISOString(),
    totalClosedTradeCount: 0,
    closedTrades: [],
    openPositions: {},
    pendingEntries: [],
    processedOrderIds: []
  };
  await fs.writeFile(file, JSON.stringify(legacy));
  const manager = new RiskManager(file);
  await manager.init();
  assert.deepEqual(manager.state.manualReentryBlocks, []);
  assert.equal(manager.snapshot().manualReentryBlockCount, 0);
  const persisted = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(persisted.manualReentryBlocks, []);
});

test("limits positions to five $20 entries", async t => {
  const manager = await fixture(t);
  for (let i = 0; i < 5; i++) {
    await manager.recordOpen({
      mint: "mint-" + i, costUsd: 20, tokenAmount: "100",
      entryPrice: 0.2, orderId: "buy-" + i
    });
  }
  assert.deepEqual(await manager.canOpen({ mint: "mint-6", costUsd: 20 }), {
    ok: false, reason: "MAX_OPEN_POSITIONS"
  });
  assert.equal(manager.snapshot().exposureUsd, 100);
});

test("halts new entries when marked-to-market daily loss reaches $50", async t => {
  const manager = await fixture(t);

  // A $20 position cannot lose $50 by itself. Mark three separate
  // $20 positions to zero to model a realistic aggregate drawdown.
  for (let i = 0; i < 3; i++) {
    await manager.recordOpen({
      mint: "loss-token-" + i, costUsd: 20, tokenAmount: "100",
      entryPrice: 0.2, orderId: "buy-loss-" + i
    });
    await manager.updateMark("loss-token-" + i, 0);
  }

  assert.equal(manager.snapshot().dailyLossUsd, 60);
  assert.equal(manager.snapshot().tradingHalted, true);
  assert.deepEqual(await manager.canOpen({ mint: "another-token", costUsd: 20 }), {
    ok: false, reason: "DAILY_LOSS_LIMIT"
  });
});

test("tracks high-water marks, maximum drawdown, and stale quote coverage", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "drawdown-token", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "drawdown-buy"
  });
  await manager.updateMark("drawdown-token", 24);
  await manager.updateMark("drawdown-token", 21);
  const snapshot = manager.snapshot();
  assert.equal(snapshot.openCostUsd, 20);
  assert.equal(snapshot.unrealizedPnlUsd, 1);
  assert.equal(snapshot.dailyRealizedPlusUnrealizedPnlUsd, 1);
  assert.equal(snapshot.worstOpenPositionDrawdownPercent, 12.5);
  assert.equal(snapshot.staleMarkCount, 0);
  const [position] = await manager.getPositions();
  assert.equal(position.highWaterValueUsd, 24);
  assert.equal(position.maxDrawdownPercent, 12.5);
});

test("persists positions across manager restarts", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-restart-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const first = new RiskManager(file);
  await first.init();
  await first.recordOpen({
    mint: "persisted-mint", costUsd: 20, tokenAmount: "42",
    entryPrice: 0.5, orderId: "buy-persist"
  });
  const second = new RiskManager(file);
  await second.init();
  assert.equal(second.snapshot().openPositions, 1);
  assert.equal(second.snapshot().exposureUsd, 20);
});


test("serializes concurrent entries so limits cannot be raced", async t => {
  const manager = await fixture(t);
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => manager.recordOpen({
      mint: "parallel-" + i,
      costUsd: 20,
      tokenAmount: "100",
      entryPrice: 0.2,
      orderId: "parallel-order-" + i
    }))
  );
  assert.equal(results.filter(result => result.status === "fulfilled").length, 5);
  assert.equal(manager.snapshot().openPositions, 5);
  assert.equal(manager.snapshot().exposureUsd, 100);
});

test("rejects negative or invalid market values", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "mark-token",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "mark-buy"
  });
  await assert.rejects(manager.updateMark("mark-token", -1), /INVALID_MARK/);
  await assert.rejects(manager.updateMark("mark-token", Number.NaN), /INVALID_MARK/);
});


test("fails closed and preserves an unreadable risk ledger", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-corrupt-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const original = "{ definitely not valid json";
  await fs.writeFile(file, original);
  const manager = new RiskManager(file);
  await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("fails closed on structurally invalid persisted risk state", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-invalid-state-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const invalid = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0,
    openPositions: {
      "broken-mint": {
        mint: "broken-mint",
        symbol: "BROKEN",
        costUsd: 20,
        tokenAmount: "not-a-number",
        entryPrice: 1,
        unrealizedPnlUsd: 0,
        openedAt: new Date().toISOString(),
        entryOrderId: "buy-broken"
      }
    },
    processedOrderIds: ["buy-broken"]
  };
  await fs.writeFile(file, JSON.stringify(invalid));
  const manager = new RiskManager(file);
  await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
});


test("fails closed on oversized or control-character persisted processed order IDs", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-invalid-processed-id-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const base = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0,
    openPositions: {},
    pendingEntries: [],
    processedOrderIds: []
  };
  for (const invalidId of ["   ", "x".repeat(257), "bad\u0000id"]) {
    const invalid = { ...base, processedOrderIds: [invalidId] };
    await fs.writeFile(file, JSON.stringify(invalid));
    const manager = new RiskManager(file);
    await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
  }
});

test("retains entry IDs for still-open positions when pruning old duplicate history", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-id-retention-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const manager = new RiskManager(file);
  await manager.init();
  await manager.recordOpen({
    mint: "still-open",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "important-open-entry"
  });

  for (let i = 0; i < 1001; i++) {
    const mint = "round-trip-" + i;
    await manager.recordOpen({
      mint,
      costUsd: 20,
      tokenAmount: "100",
      entryPrice: 0.2,
      orderId: "round-trip-buy-" + i
    });
    const exitRequestId = "round-trip-exit-" + i;
    await manager.markExitPending(mint, exitRequestId, { expectedInputAmount: "100" });
    await manager.recordClose({
      mint,
      proceedsUsd: 20,
      orderId: "round-trip-sell-" + i,
      exitRequestId,
      expectedTokenAmount: "100"
    });
  }

  const persisted = JSON.parse(await fs.readFile(file, "utf8"));
  assert.ok(persisted.processedOrderIds.includes("important-open-entry"));
  const restarted = new RiskManager(file);
  await restarted.init();
  assert.equal(restarted.snapshot().openPositions, 1);
});


test("rejects oversized and control-character trade intent and order identifiers", async t => {
  const manager = await fixture(t);
  await assert.rejects(
    manager.reservePendingEntry({ mint: "bad-long-intent", costUsd: 20, intentId: "x".repeat(257) }),
    /PENDING_INTENT_ID_REQUIRED/
  );
  await assert.rejects(
    manager.reservePendingEntry({ mint: "bad-control-intent", costUsd: 20, intentId: "bad\u0000intent" }),
    /PENDING_INTENT_ID_REQUIRED/
  );
  await manager.reservePendingEntry({ mint: "identifier-mint", costUsd: 20, intentId: "identifier-intent" });
  await assert.rejects(
    manager.markPendingEntrySubmitted("identifier-intent", "x".repeat(257)),
    /ORDER_ID_REQUIRED/
  );
  await assert.rejects(
    manager.markPendingEntrySubmitted("identifier-intent", "bad\u0000order"),
    /ORDER_ID_REQUIRED/
  );
  assert.equal((await manager.getPendingEntries())[0].status, "RESERVED");
});

test("pending entry reservations prevent duplicate buys and reserve exposure", async t => {
  const manager = await fixture(t);
  const first = await manager.reservePendingEntry({
    mint: "reserved-mint", costUsd: 20, intentId: "intent-1"
  });
  assert.equal(first.idempotent, false);
  const repeated = await manager.reservePendingEntry({
    mint: "reserved-mint", costUsd: 20, intentId: "intent-1"
  });
  assert.equal(repeated.idempotent, true);
  assert.deepEqual(await manager.canOpen({ mint: "reserved-mint", costUsd: 20 }), {
    ok: false, reason: "ENTRY_ALREADY_PENDING"
  });
  assert.equal(manager.snapshot().pendingEntries, 1);
  assert.equal(manager.snapshot().reservedExposureUsd, 20);
  assert.equal(manager.snapshot().exposureUsd, 20);
});

test("pending reservations count against the five-position and $100 exposure limits", async t => {
  const manager = await fixture(t);
  for (let i = 0; i < 5; i++) {
    await manager.reservePendingEntry({
      mint: "pending-" + i, costUsd: 20, intentId: "intent-" + i
    });
  }
  assert.deepEqual(await manager.canOpen({ mint: "sixth", costUsd: 20 }), {
    ok: false, reason: "MAX_OPEN_POSITIONS"
  });
  assert.equal(manager.snapshot().exposureUsd, 100);
});

test("pending reservations survive restart and unknown submissions cannot be released without proof", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-pending-restart-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const first = new RiskManager(file);
  await first.init();
  await first.reservePendingEntry({
    mint: "uncertain-mint", costUsd: 20, intentId: "uncertain-intent"
  });
  await first.markPendingEntryUnknown("uncertain-intent");

  const restarted = new RiskManager(file);
  await restarted.init();
  const pending = await restarted.getPendingEntries();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "SUBMISSION_UNKNOWN");
  await assert.rejects(
    restarted.releasePendingEntry({
      intentId: "uncertain-intent", reconciliationStatus: "NOT_FOUND_YET"
    }),
    /PENDING_ENTRY_RELEASE_REQUIRES_CONFIRMED_NO_ORDER_OR_REFUND/
  );
  assert.equal((await restarted.getPendingEntries()).length, 1);
  await restarted.releasePendingEntry({
    intentId: "uncertain-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: completeNoSubmissionEvidence()
  });
  assert.equal((await restarted.getPendingEntries()).length, 0);
});

test("unknown submissions require complete expired confirmed-history evidence for no-submission release", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "expired-unknown-mint", costUsd: 20, intentId: "expired-unknown-intent"
  });
  await manager.markPendingEntryUnknown("expired-unknown-intent");
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "expired-unknown-intent",
      reconciliationStatus: "CONFIRMED_NO_SUBMISSION"
    }),
    /COMPLETE_EXPIRED_WALLET_HISTORY_PROOF/
  );
  assert.equal((await manager.getPendingEntries()).length, 1);

  const evidence = {
    type: "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 20 * 60 * 1000,
    graceMs: 15 * 60 * 1000,
    signaturesInspected: 40,
    successfulTransactionsInspected: 0
  };
  await manager.releasePendingEntry({
    intentId: "expired-unknown-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: evidence
  });
  assert.equal((await manager.getPendingEntries()).length, 0);
});

test("confirmed fill converts a matching pending reservation into an open position atomically", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "filled-mint", costUsd: 20, intentId: "filled-intent"
  });
  await manager.recordOpen({
    mint: "filled-mint",
    costUsd: 20,
    tokenAmount: "12345",
    entryPrice: 0.001,
    orderId: "filled-order",
    intentId: "filled-intent"
  });
  assert.equal(manager.snapshot().pendingEntries, 0);
  assert.equal(manager.snapshot().openPositions, 1);
  assert.equal(manager.snapshot().exposureUsd, 20);
  await assert.rejects(
    manager.recordOpen({
      mint: "other-mint",
      costUsd: 20,
      tokenAmount: "12345",
      entryPrice: 0.001,
      orderId: "other-order",
      intentId: "filled-intent"
    }),
    /PENDING_ENTRY_POSITION_MISMATCH/
  );
});


test("submitted pending entries are idempotent and cannot be released as no-order", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "submitted-mint", costUsd: 20, intentId: "submitted-intent"
  });
  const first = await manager.markPendingEntrySubmitted("submitted-intent", "jupiter-order-1");
  assert.equal(first.idempotent, false);
  const repeated = await manager.markPendingEntrySubmitted("submitted-intent", "jupiter-order-1");
  assert.equal(repeated.idempotent, true);
  await assert.rejects(
    manager.markPendingEntrySubmitted("submitted-intent", "different-order"),
    /PENDING_ORDER_ID_CONFLICT/
  );
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "submitted-intent", reconciliationStatus: "CONFIRMED_NO_ORDER"
    }),
    /TERMINAL_REFUND_RECONCILIATION/
  );
  assert.equal((await manager.getPendingEntries())[0].orderId, "jupiter-order-1");
});

test("ambiguous entry identity cannot be overwritten by a later signature or block height", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({ mint: "ambiguous-mint", costUsd: 20, intentId: "ambiguous-intent" });
  await manager.markPendingEntryUnknown("ambiguous-intent", "first-signature", { lastValidBlockHeight: 700 });
  await assert.rejects(
    manager.markPendingEntryUnknown("ambiguous-intent", OTHER_SELL_SIGNATURE),
    /PENDING_ORDER_ID_CONFLICT/
  );
  await assert.rejects(
    manager.markPendingEntryUnknown("ambiguous-intent", "first-signature", { lastValidBlockHeight: 701 }),
    /PENDING_BLOCK_HEIGHT_CONFLICT/
  );
  const [entry] = await manager.getPendingEntries();
  assert.equal(entry.orderId, "first-signature");
  assert.equal(entry.lastValidBlockHeight, 700);
  assert.equal(entry.status, "SUBMISSION_UNKNOWN");
});

test("pending entry order IDs cannot collide across intents or with processed orders", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({ mint: "first-mint", costUsd: 20, intentId: "first-intent" });
  await manager.markPendingEntryUnknown("first-intent");
  await manager.attachPendingEntryOrderId("first-intent", "shared-signature");
  await manager.reservePendingEntry({ mint: "second-mint", costUsd: 20, intentId: "second-intent" });
  await manager.markPendingEntryUnknown("second-intent");
  await assert.rejects(
    manager.attachPendingEntryOrderId("second-intent", "shared-signature"),
    /DUPLICATE_PENDING_ORDER_ID/
  );
  await assert.rejects(
    manager.attachPendingEntryOrderId("second-intent", "shared-signature"),
    /DUPLICATE_PENDING_ORDER_ID/
  );
  await assert.rejects(
    manager.markPendingEntryUnknown("second-intent", "shared-signature"),
    /DUPLICATE_PENDING_ORDER_ID/
  );
  assert.equal((await manager.getPendingEntries()).length, 2);
  assert.equal((await manager.getPendingEntries())[1].orderId, undefined);
});

test("rejects an order signature already consumed by an open position", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "existing-position", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "already-processed-signature"
  });
  await manager.reservePendingEntry({ mint: "new-position", costUsd: 20, intentId: "new-intent" });
  await manager.markPendingEntryUnknown("new-intent");
  await assert.rejects(
    manager.markPendingEntrySubmitted("new-intent", "already-processed-signature"),
    /DUPLICATE_PENDING_ORDER_ID/
  );
  assert.equal((await manager.getPendingEntries())[0].status, "SUBMISSION_UNKNOWN");
});

test("persists an ambiguous exit lock and reloads it without permitting another automatic exit", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-exit-lock-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const first = new RiskManager(file);
  await first.init();
  await first.recordOpen({
    mint: "exit-lock-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "exit-lock-buy"
  });
  await first.markExitPending("exit-lock-mint", "swap-request-1", { expectedInputAmount: "100" });

  const restarted = new RiskManager(file);
  await restarted.init();
  const [position] = await restarted.getPositions();
  assert.equal(position.exitPending.requestId, "swap-request-1");
  await assert.rejects(
    restarted.markExitPending("exit-lock-mint", "different-request", { expectedInputAmount: "100" }),
    /EXIT_ALREADY_PENDING/
  );
  await restarted.clearExitPending("exit-lock-mint", "swap-request-1", "100");
  const [cleared] = await restarted.getPositions();
  assert.equal(cleared.exitPending, undefined);
});

test("converts a $20 reservation into a position using the confirmed actual input cost", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "actual-cost-mint", costUsd: 20, intentId: "actual-cost-intent"
  });
  await manager.recordOpen({
    mint: "actual-cost-mint",
    costUsd: 19.9,
    tokenAmount: "100",
    entryPrice: 0.199,
    orderId: "actual-cost-order",
    intentId: "actual-cost-intent"
  });
  const [position] = await manager.getPositions();
  assert.equal(position.costUsd, 19.9);
  assert.equal(manager.snapshot().exposureUsd, 19.9);
});


test("records every confirmed close and keeps tracked realized P&L across UTC day rollover", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "ledger-mint", symbol: "LEDGER", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "ledger-buy"
  });
  await manager.markExitPending("ledger-mint", "ledger-exit");
  await manager.recordClose({
    mint: "ledger-mint", proceedsUsd: 23.5, orderId: "ledger-sell",
    exitRequestId: "ledger-exit"
  });

  let snapshot = manager.snapshot();
  assert.equal(snapshot.dailyRealizedPnlUsd, 3.5);
  assert.equal(snapshot.trackedRealizedPnlUsd, 3.5);
  assert.equal(snapshot.totalClosedTradeCount, 1);
  assert.equal(snapshot.recentClosedTrades.length, 1);
  assert.equal(snapshot.recentClosedTrades[0].symbol, "LEDGER");
  assert.equal(snapshot.recentClosedTrades[0].realizedPnlUsd, 3.5);
  assert.equal(snapshot.recentClosedTrades[0].orderId, "ledger-sell");

  manager.state.day = "2000-01-01";
  await manager.save();
  await manager.canOpen({ mint: "next-day-mint", costUsd: 20 });
  snapshot = manager.snapshot();
  assert.equal(snapshot.dailyRealizedPnlUsd, 0);
  assert.equal(snapshot.trackedRealizedPnlUsd, 3.5);
  assert.equal(snapshot.totalClosedTradeCount, 1);
});

test("learning export includes the full bounded close ledger beyond the 20-trade display window", async t => {
  const manager = await fixture(t);
  for (let i = 0; i < 25; i++) {
    const mint = "learning-history-" + i;
    await manager.recordOpen({
      mint, costUsd: 20, tokenAmount: "100", entryPrice: 0.2,
      orderId: "learning-history-buy-" + i
    });
    const exitRequestId = "learning-history-exit-" + i;
    await manager.markExitPending(mint, exitRequestId);
    await manager.recordClose({
      mint, proceedsUsd: 21, orderId: "learning-history-sell-" + i,
      exitRequestId
    });
  }
  assert.equal(manager.snapshot().recentClosedTrades.length, 20);
  const trades = await manager.getClosedTradesForLearning();
  assert.equal(trades.length, 25);
  assert.equal(trades[0].orderId, "learning-history-sell-0");
});

test("migrates an older risk ledger without inventing historical closed trades", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-ledger-migration-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const oldState = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: -6.56,
    openPositions: {},
    processedOrderIds: [],
    pendingEntries: []
  };
  await fs.writeFile(file, JSON.stringify(oldState));
  const manager = new RiskManager(file);
  await manager.init();
  const snapshot = manager.snapshot();
  assert.equal(snapshot.trackedRealizedPnlUsd, -6.56);
  assert.equal(snapshot.totalClosedTradeCount, 0);
  assert.deepEqual(snapshot.recentClosedTrades, []);
});


test("persists entry features into the confirmed close ledger for learning", async t => {
  const manager = await fixture(t);
  const learningFeatures = {
    liquidity: 0.4, volumeLiquidityRatio: 0.2, buyRatio24h: 0.5,
    fiveMinuteMomentum: 0.1, oneHourMomentum: 0.2, oneHourBuyRatio: 0.3,
    transactions24h: 0.6, pairQuality: 0.7
  };
  await manager.recordOpen({
    mint: "learning-mint", symbol: "LEARN", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "learning-buy",
    learningFeatures,
    learningPrediction: 0.42,
    learningConfidence: 0.35
  });
  await manager.markExitPending("learning-mint", "learning-exit");
  await manager.recordClose({
    mint: "learning-mint", proceedsUsd: 22, orderId: "learning-sell",
    exitRequestId: "learning-exit"
  });
  const trade = manager.snapshot().recentClosedTrades[0];
  assert.deepEqual(trade.learningFeatures, learningFeatures);
  assert.equal(trade.learningPrediction, 0.42);
  assert.equal(trade.learningConfidence, 0.35);
});


test("confirmed fills carry frozen entry predictions into the adaptive-learning validation loop", async t => {
  const manager = await fixture(t);
  const brain = new PredatorBrain(path.join(path.dirname(manager.filePath), "learning.json"));
  await brain.init();
  const learningFeatures = {
    liquidity: 0.4, volumeLiquidityRatio: 0.2, buyRatio24h: 0.5,
    fiveMinuteMomentum: 0.1, oneHourMomentum: 0.2, oneHourBuyRatio: 0.3,
    transactions24h: 0.6, pairQuality: 0.7
  };
  await manager.recordOpen({
    mint: "validated-learning-mint",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "validated-learning-buy",
    learningFeatures,
    learningPrediction: 0.42,
    learningConfidence: 0.35
  });
  await manager.markExitPending("validated-learning-mint", "validated-learning-exit");
  await manager.recordClose({
    mint: "validated-learning-mint",
    proceedsUsd: 22,
    orderId: "validated-learning-sell",
    exitRequestId: "validated-learning-exit"
  });
  const closedTrades = await manager.getClosedTradesForLearning();
  const result = await brain.learnFromClosedTrades(closedTrades);
  assert.equal(result.learned, 1);
  assert.equal(brain.snapshot().validation.evaluatedPredictions, 1);
  assert.equal(brain.snapshot().validation.correctPredictions, 1);
  assert.equal(brain.snapshot().validation.directionalAccuracy, 1);
});


test("partial pending reservations survive restart and submitted state cannot downgrade", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-partial-reservation-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const first = new RiskManager(file);
  await first.init();
  await first.reservePendingEntry({
    mint: "partial-reservation",
    costUsd: 19.9,
    intentId: "partial-reservation-intent"
  });
  const restarted = new RiskManager(file);
  await restarted.init();
  assert.equal((await restarted.getPendingEntries())[0].costUsd, 19.9);
  await restarted.markPendingEntrySubmitted("partial-reservation-intent", "known-order");
  await assert.rejects(
    restarted.markPendingEntryUnknown("partial-reservation-intent", "known-order"),
    /PENDING_ENTRY_ALREADY_SUBMITTED/
  );
  assert.equal((await restarted.getPendingEntries())[0].status, "SUBMITTED");
});


test("stale open-position marks block new exposure until a fresh mark is recorded", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "stale-position",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "stale-position-buy"
  });
  assert.equal(manager.snapshot().staleMarkCount, 0);
  manager.state.openPositions["stale-position"].openedAt =
    new Date(Date.now() - 11 * 60 * 1000).toISOString();
  await manager.save();
  assert.equal(manager.snapshot().staleMarkCount, 1);
  const blocked = await manager.canOpen({ mint: "new-position", costUsd: 20 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "STALE_POSITION_MARKS");

  await manager.updateMark("stale-position", 20);
  assert.equal(manager.snapshot().staleMarkCount, 0);
  const allowed = await manager.canOpen({ mint: "new-position", costUsd: 20 });
  assert.equal(allowed.ok, true);
});


test("invalid mark metadata cannot partially mutate the in-memory risk ledger", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "atomic-mark-position",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "atomic-mark-buy"
  });
  await assert.rejects(
    manager.updateMark("atomic-mark-position", 5, {
      valueUsd: -1,
      at: new Date().toISOString()
    }),
    /TIME_EXIT_REFERENCE_INVALID/
  );
  const position = manager.state.openPositions["atomic-mark-position"];
  assert.equal(position.unrealizedPnlUsd, 0);
  assert.equal(position.highWaterValueUsd, 20);
  assert.equal(position.lastMarkedAt, undefined);
});

test("future-dated position timestamps are treated as stale for new-entry decisions", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "future-mark-position",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "future-mark-buy"
  });
  manager.state.openPositions["future-mark-position"].lastMarkedAt =
    new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await manager.save();
  const result = await manager.canOpen({ mint: "new-mint", costUsd: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "STALE_POSITION_MARKS");
});


test("future-dated position marks fail closed instead of appearing fresh", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "future-mark-position",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "future-mark-buy"
  });
  manager.state.openPositions["future-mark-position"].lastMarkedAt =
    new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await manager.save();
  assert.equal(manager.snapshot().staleMarkCount, 1);
  const result = await manager.canOpen({ mint: "another-position", costUsd: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "STALE_POSITION_MARKS");
});

test("invalid time-exit metadata cannot partially mutate a position mark", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "atomic-mark-position",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "atomic-mark-buy"
  });
  await manager.updateMark("atomic-mark-position", 21);
  const before = { ...manager.state.openPositions["atomic-mark-position"] };
  await assert.rejects(
    manager.updateMark("atomic-mark-position", 10, {
      valueUsd: 0,
      at: "not-a-date"
    }),
    /TIME_EXIT_REFERENCE_INVALID/
  );
  assert.deepEqual(manager.state.openPositions["atomic-mark-position"], before);
});


test("risk ledger refuses to close a position without its matching persisted exit reservation", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "exit-lock-required", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "exit-lock-entry"
  });
  await assert.rejects(
    manager.recordClose({
      mint: "exit-lock-required", proceedsUsd: 22,
      orderId: "exit-lock-sell", exitRequestId: "not-reserved"
    }),
    /CONFIRMED_EXIT_RESERVATION_REQUIRED/
  );
  assert.equal(manager.snapshot().openPositions, 1);
  await manager.markExitPending("exit-lock-required", "exact-jupiter-request");
  await assert.rejects(
    manager.recordClose({
      mint: "exit-lock-required", proceedsUsd: 22,
      orderId: "exit-lock-sell", exitRequestId: "different-request"
    }),
    /CONFIRMED_EXIT_RESERVATION_REQUIRED/
  );
  assert.equal(manager.snapshot().openPositions, 1);
  await manager.recordClose({
    mint: "exit-lock-required", proceedsUsd: 22,
    orderId: "exit-lock-sell", exitRequestId: "exact-jupiter-request"
  });
  assert.equal(manager.snapshot().openPositions, 0);
});


test("allows an exact full-position exit reservation but rejects amounts above the ledger", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "full-exit-amount-mint",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "full-exit-amount-entry"
  });
  const pending = await manager.markExitPending("full-exit-amount-mint", "full-exit-request", {
    expectedInputAmount: "100"
  });
  assert.equal(pending.expectedInputAmount, "100");
  // A full-balance reservation must remain valid after a process restart;
  // persisted-state validation must enforce the same boundary as markExitPending.
  const restarted = new RiskManager(manager.filePath);
  await restarted.init();
  const [reloaded] = await restarted.getPositions();
  assert.equal(reloaded.exitPending.expectedInputAmount, "100");
  const repeated = await restarted.markExitPending("full-exit-amount-mint", "full-exit-request", {
    expectedInputAmount: "100"
  });
  assert.equal(repeated.idempotent, true);
  await assert.rejects(
    restarted.markExitPending("full-exit-amount-mint", "full-exit-request", {
      expectedInputAmount: "99"
    }),
    /EXIT_PENDING_METADATA_CONFLICT/
  );
  await restarted.clearExitPending("full-exit-amount-mint", "full-exit-request");
  await assert.rejects(
    manager.markExitPending("full-exit-amount-mint", "oversized-exit-request", {
      expectedInputAmount: "101"
    }),
    /EXIT_PENDING_METADATA_INVALID/
  );
  assert.equal((await manager.getPositions())[0].exitPending, undefined);
});

test("exit reservation cannot be cleared from a stale position-balance snapshot", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "stale-exit-balance-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "stale-exit-balance-entry"
  });
  await manager.markExitPending("stale-exit-balance-mint", "stale-exit-request", {
    expectedInputAmount: "100"
  });

  // Simulate another ledger writer recording a changed balance after the
  // monitor's wallet read but before it tries to release the reservation.
  manager.state.openPositions["stale-exit-balance-mint"].tokenAmount = "101";
  await manager.save();

  await assert.rejects(
    manager.clearExitPending("stale-exit-balance-mint", "stale-exit-request", "100"),
    /EXIT_POSITION_BALANCE_CHANGED/
  );
  const [stillLocked] = await manager.getPositions();
  assert.equal(stillLocked.exitPending.requestId, "stale-exit-request");
  assert.equal(stillLocked.tokenAmount, "101");
  await assert.rejects(
    manager.clearExitPending("stale-exit-balance-mint", "stale-exit-request", "not-a-raw-amount"),
    /EXIT_EXPECTED_TOKEN_AMOUNT_INVALID/
  );
});

test("exit reservation cannot be cleared using a balance different from its reserved input", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "reserved-input-mismatch", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "reserved-input-entry"
  });
  await manager.markExitPending("reserved-input-mismatch", "reserved-input-request", {
    expectedInputAmount: "50"
  });
  await assert.rejects(
    manager.clearExitPending("reserved-input-mismatch", "reserved-input-request", "100"),
    /EXIT_POSITION_BALANCE_CHANGED/
  );
  const [position] = await manager.getPositions();
  assert.equal(position.tokenAmount, "100");
  assert.equal(position.exitPending.expectedInputAmount, "50");
});

test("confirmed close cannot delete a position after its ledger token amount changes", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "stale-close-balance-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "stale-close-entry"
  });
  await manager.markExitPending("stale-close-balance-mint", "stale-close-request");
  // Simulate a concurrent ledger update after the monitor's final wallet read.
  manager.state.openPositions["stale-close-balance-mint"].tokenAmount = "101";
  await manager.save();

  await assert.rejects(
    manager.recordClose({
      mint: "stale-close-balance-mint", proceedsUsd: 22,
      orderId: "stale-close-sell", exitRequestId: "stale-close-request",
      expectedTokenAmount: "100"
    }),
    /EXIT_POSITION_BALANCE_CHANGED/
  );
  const [stillOpen] = await manager.getPositions();
  assert.equal(stillOpen.tokenAmount, "101");
  assert.equal(stillOpen.exitPending.requestId, "stale-close-request");
  assert.equal(manager.state.processedOrderIds.includes("stale-close-sell"), false);
});

test("partial close rejects a stale ledger balance without consuming the sell order", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "stale-partial-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "stale-partial-entry"
  });
  await manager.markExitPending("stale-partial-mint", "stale-partial-request", {
    expectedInputAmount: "50"
  });
  manager.state.openPositions["stale-partial-mint"].tokenAmount = "101";
  await manager.save();

  await assert.rejects(manager.recordPartialClose({
    mint: "stale-partial-mint", proceedsUsd: 12, soldTokenAmount: "50",
    orderId: "stale-partial-sell", exitRequestId: "stale-partial-request",
    expectedTokenAmount: "100"
  }), /EXIT_POSITION_BALANCE_CHANGED/);
  const [position] = await manager.getPositions();
  assert.equal(position.tokenAmount, "101");
  assert.equal(position.exitPending.requestId, "stale-partial-request");
  assert.equal(manager.state.processedOrderIds.includes("stale-partial-sell"), false);
});

test("risk ledger rejects duplicate orders, invalid fills and mismatched exit state", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "validation-position", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "validation-entry"
  });
  await assert.rejects(manager.recordOpen({
    mint: "duplicate-entry-position", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "validation-entry"
  }), /MISSING_OR_DUPLICATE_ORDER_ID/);
  await assert.rejects(manager.recordOpen({
    mint: "zero-token-position", costUsd: 20, tokenAmount: "0",
    entryPrice: 0.2, orderId: "zero-token-entry"
  }), /INVALID_TOKEN_AMOUNT/);
  await assert.rejects(manager.recordOpen({
    mint: "zero-price-position", costUsd: 20, tokenAmount: "100",
    entryPrice: 0, orderId: "zero-price-entry"
  }), /INVALID_POSITION_AMOUNT_OR_PRICE/);

  const first = await manager.markExitPending("validation-position", "exit-request-a");
  assert.equal(first.idempotent, false);
  const repeated = await manager.markExitPending("validation-position", "exit-request-a");
  assert.equal(repeated.idempotent, true);
  await assert.rejects(
    manager.markExitPending("validation-position", "exit-request-b"),
    /EXIT_ALREADY_PENDING/
  );
  await assert.rejects(
    manager.clearExitPending("validation-position", "wrong-request"),
    /EXIT_REQUEST_ID_MISMATCH/
  );
  await assert.rejects(
    manager.recordClose({
      mint: "validation-position", proceedsUsd: -1,
      orderId: "validation-exit-order", exitRequestId: "exit-request-a"
    }),
    /INVALID_PROCEEDS/
  );
  await manager.clearExitPending("validation-position", "exit-request-a");
  await assert.rejects(
    manager.clearExitPending("validation-position", "exit-request-a"),
    /EXIT_NOT_PENDING/
  );
  assert.equal(manager.snapshot().openPositions, 1);
});


test("pending-entry reconciliation binds discovered order IDs and permits only matching terminal refunds", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "reconcile-no-id", symbol: "R1", costUsd: 20,
    intentId: "reconcile-intent-1"
  });
  await manager.markPendingEntryUnknown("reconcile-intent-1");
  const attached = await manager.attachPendingEntryOrderId("reconcile-intent-1", "order-found-1");
  assert.equal(attached.status, "SUBMITTED");
  await assert.rejects(
    manager.markPendingEntryUnknown("reconcile-intent-1", "order-found-1"),
    /PENDING_ENTRY_ALREADY_SUBMITTED/
  );
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "reconcile-intent-1",
      reconciliationStatus: "CONFIRMED_NO_ORDER"
    }),
    /SUBMITTED_ORDER_REQUIRES_TERMINAL_REFUND_RECONCILIATION/
  );
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "reconcile-intent-1",
      reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
      orderId: "different-order",
      reconciliationEvidence: finalizedFailureEvidence("different-order")
    }),
    /SUBMITTED_ORDER_REQUIRES_TERMINAL_REFUND_RECONCILIATION/
  );
  const released = await manager.releasePendingEntry({
    intentId: "reconcile-intent-1",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "order-found-1",
    reconciliationEvidence: finalizedFailureEvidence("order-found-1")
  });
  assert.equal(released.released, true);
  assert.equal((await manager.getPendingEntries()).length, 0);

  await manager.reservePendingEntry({
    mint: "reconcile-unknown-id", symbol: "R2", costUsd: 20,
    intentId: "reconcile-intent-2"
  });
  await manager.markPendingEntryUnknown("reconcile-intent-2", "order-found-2");
  await manager.releasePendingEntry({
    intentId: "reconcile-intent-2",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "order-found-2",
    reconciliationEvidence: finalizedFailureEvidence("order-found-2")
  });
  assert.equal((await manager.getPendingEntries()).length, 0);
});


test("unknown reservations require matching proof for every release path", async t => {
  const manager = await fixture(t);
  await assert.rejects(
    manager.releasePendingEntry({ intentId: "missing", reconciliationStatus: "CONFIRMED_NO_ORDER" }),
    /PENDING_ENTRY_NOT_FOUND/
  );
  await assert.rejects(
    manager.releasePendingEntry({ intentId: "missing", reconciliationStatus: "UNKNOWN" }),
    /PENDING_ENTRY_RELEASE_REQUIRES_CONFIRMED_NO_ORDER_OR_REFUND/
  );

  await manager.reservePendingEntry({
    mint: "unknown-with-order", costUsd: 20, intentId: "unknown-with-order-intent"
  });
  await manager.markPendingEntryUnknown("unknown-with-order-intent", "order-bound");
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "unknown-with-order-intent",
      reconciliationStatus: "CONFIRMED_NO_ORDER"
    }),
    /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/
  );
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "unknown-with-order-intent",
      reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
      orderId: "wrong-order",
      reconciliationEvidence: finalizedFailureEvidence("wrong-order")
    }),
    /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/
  );
  await manager.releasePendingEntry({
    intentId: "unknown-with-order-intent",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "order-bound",
    reconciliationEvidence: finalizedFailureEvidence("order-bound")
  });

  await manager.reservePendingEntry({
    mint: "unknown-without-order", costUsd: 20, intentId: "unknown-without-order-intent"
  });
  await manager.markPendingEntryUnknown("unknown-without-order-intent");
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "unknown-without-order-intent",
      reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
      orderId: "unbound-order",
      reconciliationEvidence: finalizedFailureEvidence("unbound-order")
    }),
    /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/
  );
  await assert.rejects(
    manager.releasePendingEntry({
      intentId: "unknown-without-order-intent",
      reconciliationStatus: "CONFIRMED_NO_ORDER"
    }),
    /UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND/
  );
  await manager.releasePendingEntry({
    intentId: "unknown-without-order-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: completeNoSubmissionEvidence()
  });
  assert.equal((await manager.getPendingEntries()).length, 0);
});

test("confirmed fills must match the exact mint and stay within their pending reservation", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "reserved-mint", costUsd: 19.5, intentId: "exact-reservation"
  });
  await assert.rejects(manager.recordOpen({
    mint: "different-mint", costUsd: 19, tokenAmount: "100",
    entryPrice: 0.2, orderId: "wrong-mint-order", intentId: "exact-reservation"
  }), /PENDING_ENTRY_POSITION_MISMATCH/);
  await assert.rejects(manager.recordOpen({
    mint: "reserved-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "over-reservation-order", intentId: "exact-reservation"
  }), /PENDING_ENTRY_POSITION_MISMATCH/);
  assert.equal((await manager.getPendingEntries()).length, 1);
  assert.equal(Object.keys(manager.state.openPositions).length, 0);
});


test("rejects impossible UTC calendar dates instead of normalizing corrupted ledger days", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-invalid-day-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const invalid = {
    version: 1, day: "2026-02-31", dailyRealizedPnlUsd: 0,
    openPositions: {}, pendingEntries: [], processedOrderIds: []
  };
  await fs.writeFile(file, JSON.stringify(invalid));
  const manager = new RiskManager(file);
  await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
});

test("rejects duplicate entry order IDs across persisted open positions", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-duplicate-entry-id-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const openedAt = new Date().toISOString();
  const position = mint => ({
    mint, symbol: mint, costUsd: 20, tokenAmount: "100", entryPrice: 0.2,
    unrealizedPnlUsd: 0, openedAt, entryOrderId: "same-entry-order",
    highWaterValueUsd: 20, maxDrawdownPercent: 0
  });
  const invalid = {
    version: 1, day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0, openPositions: {
      "mint-one": position("mint-one"), "mint-two": position("mint-two")
    }, pendingEntries: [], processedOrderIds: ["same-entry-order"]
  };
  await fs.writeFile(file, JSON.stringify(invalid));
  const manager = new RiskManager(file);
  await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
});

test("rejects pending order IDs that conflict with processed or other reserved orders", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-conflicting-pending-id-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const createdAt = new Date().toISOString();
  const invalid = {
    version: 1, day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0, openPositions: {},
    pendingEntries: [
      { intentId: "intent-one", mint: "mint-one", costUsd: 20, status: "SUBMISSION_UNKNOWN", orderId: "same-order", createdAt },
      { intentId: "intent-two", mint: "mint-two", costUsd: 20, status: "SUBMITTED", orderId: "same-order", createdAt }
    ], processedOrderIds: []
  };
  await fs.writeFile(file, JSON.stringify(invalid));
  const manager = new RiskManager(file);
  await assert.rejects(manager.init(), /RISK_STATE_CORRUPT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
});

test("rejects pending order IDs already present in processed order history", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "pending-processed-order", costUsd: 20, intentId: "pending-processed-intent"
  });
  manager.state.pendingEntries[0].status = "SUBMITTED";
  manager.state.pendingEntries[0].orderId = "already-processed-order";
  manager.state.processedOrderIds.push("already-processed-order");
  await manager.save();
  const restarted = new RiskManager(manager.filePath);
  await assert.rejects(restarted.init(), /RISK_STATE_CORRUPT/);
});

test("rejects a closed-trade audit trail larger than its enforced 1000-record bound", async t => {
  const manager = await fixture(t);
  manager.state.closedTrades = Array.from({ length: 1001 }, (_, i) => ({
    mint: "mint-" + i, symbol: "TEST", costUsd: 20, proceedsUsd: 20,
    realizedPnlUsd: 0, orderId: "sell-" + i, closedAt: new Date().toISOString()
  }));
  manager.state.totalClosedTradeCount = 1001;
  await manager.save();
  const restarted = new RiskManager(manager.filePath);
  await assert.rejects(restarted.init(), /RISK_STATE_CORRUPT/);
});


test("failed ledger persistence rolls back in-memory entry, mark, exit-lock and close mutations", async t => {
  const manager = await fixture(t);
  const originalSave = manager.save.bind(manager);
  const initialDisk = await fs.readFile(manager.filePath, "utf8");
  manager.save = async () => { throw new Error("simulated ledger write failure"); };

  await assert.rejects(manager.recordOpen({
    mint: "atomic-entry", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "atomic-entry-order"
  }), /simulated ledger write failure/);
  assert.equal(manager.snapshot().openPositions, 0);
  assert.deepEqual(manager.state.processedOrderIds, []);
  assert.equal(await fs.readFile(manager.filePath, "utf8"), initialDisk);

  manager.save = originalSave;
  await manager.recordOpen({
    mint: "atomic-entry", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "atomic-entry-order"
  });
  const beforeMark = structuredClone(manager.state);
  manager.save = async () => { throw new Error("simulated mark write failure"); };
  await assert.rejects(manager.updateMark("atomic-entry", 15), /simulated mark write failure/);
  assert.deepEqual(manager.state, beforeMark);

  await assert.rejects(
    manager.markExitPending("atomic-entry", "atomic-exit-request"),
    /simulated mark write failure/
  );
  assert.deepEqual(manager.state, beforeMark);

  manager.save = originalSave;
  await manager.markExitPending("atomic-entry", "atomic-exit-request");
  const beforeClose = structuredClone(manager.state);
  manager.save = async () => { throw new Error("simulated close write failure"); };
  await assert.rejects(manager.recordClose({
    mint: "atomic-entry", proceedsUsd: 25,
    orderId: "atomic-exit-order", exitRequestId: "atomic-exit-request"
  }), /simulated close write failure/);
  assert.deepEqual(manager.state, beforeClose);
  assert.equal(manager.snapshot().openPositions, 1);
  assert.equal(manager.snapshot().totalClosedTradeCount, 0);
});


test("failed persistence rolls back pending-entry reservation, submission and release mutations", async t => {
  const manager = await fixture(t);
  const originalSave = manager.save.bind(manager);

  manager.save = async () => { throw new Error("simulated reservation write failure"); };
  await assert.rejects(manager.reservePendingEntry({
    mint: "atomic-pending", costUsd: 20, intentId: "atomic-pending-intent"
  }), /simulated reservation write failure/);
  assert.deepEqual(manager.state.pendingEntries, []);

  manager.save = originalSave;
  await manager.reservePendingEntry({
    mint: "atomic-pending", costUsd: 20, intentId: "atomic-pending-intent"
  });
  const reserved = structuredClone(manager.state);

  manager.save = async () => { throw new Error("simulated unknown-state write failure"); };
  await assert.rejects(
    manager.markPendingEntryUnknown("atomic-pending-intent", "atomic-pending-order"),
    /simulated unknown-state write failure/
  );
  assert.deepEqual(manager.state, reserved);

  manager.save = originalSave;
  await manager.markPendingEntryUnknown("atomic-pending-intent");
  const unknown = structuredClone(manager.state);

  manager.save = async () => { throw new Error("simulated attach-order write failure"); };
  await assert.rejects(
    manager.attachPendingEntryOrderId("atomic-pending-intent", "atomic-pending-order"),
    /simulated attach-order write failure/
  );
  assert.deepEqual(manager.state, unknown);

  manager.save = originalSave;
  await manager.attachPendingEntryOrderId("atomic-pending-intent", "atomic-pending-order");
  const submitted = structuredClone(manager.state);

  manager.save = async () => { throw new Error("simulated release write failure"); };
  await assert.rejects(manager.releasePendingEntry({
    intentId: "atomic-pending-intent",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "atomic-pending-order",
    reconciliationEvidence: finalizedFailureEvidence("atomic-pending-order")
  }), /simulated release write failure/);
  assert.deepEqual(manager.state, submitted);
  assert.equal(manager.state.pendingEntries.length, 1);
  assert.equal(manager.state.pendingEntries[0].status, "SUBMITTED");
});

test("failed persistence rolls back direct submission and UTC day-roll mutations", async t => {
  const manager = await fixture(t);
  const originalSave = manager.save.bind(manager);
  await manager.reservePendingEntry({
    mint: "atomic-direct-submit", costUsd: 20, intentId: "atomic-direct-submit-intent"
  });
  const reserved = structuredClone(manager.state);

  manager.save = async () => { throw new Error("simulated direct submission write failure"); };
  await assert.rejects(
    manager.markPendingEntrySubmitted("atomic-direct-submit-intent", "atomic-direct-order"),
    /simulated direct submission write failure/
  );
  assert.deepEqual(manager.state, reserved);

  manager.save = originalSave;
  manager.state.day = "2000-01-01";
  manager.state.dailyRealizedPnlUsd = -12;
  await originalSave();
  const beforeRoll = structuredClone(manager.state);
  manager.utcDay = () => "2000-01-02";
  manager.save = async () => { throw new Error("simulated day-roll write failure"); };
  await assert.rejects(
    manager.canOpen({ mint: "day-roll-check", costUsd: 20 }),
    /simulated day-roll write failure/
  );
  assert.deepEqual(manager.state, beforeRoll);
});


test("risk snapshot exposes pending-order lifecycle and stale reconciliation backlog", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "pending-reserved", costUsd: 20, intentId: "pending-reserved-intent"
  });
  await manager.reservePendingEntry({
    mint: "pending-unknown", costUsd: 20, intentId: "pending-unknown-intent"
  });
  await manager.reservePendingEntry({
    mint: "pending-submitted", costUsd: 20, intentId: "pending-submitted-intent"
  });
  await manager.markPendingEntryUnknown("pending-unknown-intent", "unknown-order");
  await manager.markPendingEntrySubmitted("pending-submitted-intent", "submitted-order");

  const reserved = manager.state.pendingEntries.find(entry => entry.intentId === "pending-reserved-intent");
  reserved.createdAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();

  const snapshot = manager.snapshot();
  assert.equal(snapshot.pendingEntries, 3);
  assert.deepEqual(snapshot.pendingEntriesByStatus, {
    reserved: 1, submissionUnknown: 1, submitted: 1
  });
  assert.equal(snapshot.pendingEntriesRequiringReconciliation, 2);
  assert.equal(snapshot.stalePendingEntryCount, 1);
  assert.ok(snapshot.oldestPendingEntryAgeSeconds >= 660);
  assert.equal(snapshot.reservedExposureUsd, 60);
});


test("unresolved submissions globally block new entries until authoritative reconciliation", async t => {
  const manager = await fixture(t);

  await manager.reservePendingEntry({
    mint: "unknown-order-mint", costUsd: 20, intentId: "unknown-order-intent"
  });
  await manager.markPendingEntryUnknown("unknown-order-intent");
  assert.deepEqual(await manager.canOpen({ mint: "unrelated-mint", costUsd: 20 }), {
    ok: false, reason: "PENDING_ORDER_RECONCILIATION_REQUIRED"
  });

  await manager.releasePendingEntry({
    intentId: "unknown-order-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: completeNoSubmissionEvidence()
  });
  assert.deepEqual(await manager.canOpen({ mint: "unrelated-mint", costUsd: 20 }), { ok: true });

  await manager.reservePendingEntry({
    mint: "submitted-order-mint", costUsd: 20, intentId: "submitted-order-intent"
  });
  await manager.markPendingEntryUnknown("submitted-order-intent");
  await manager.attachPendingEntryOrderId("submitted-order-intent", "submitted-order-signature");
  assert.deepEqual(await manager.canOpen({ mint: "another-unrelated-mint", costUsd: 20 }), {
    ok: false, reason: "PENDING_ORDER_RECONCILIATION_REQUIRED"
  });

  await manager.releasePendingEntry({
    intentId: "submitted-order-intent",
    reconciliationStatus: "CONFIRMED_TERMINAL_REFUND",
    orderId: "submitted-order-signature",
    reconciliationEvidence: finalizedFailureEvidence("submitted-order-signature")
  });
  assert.deepEqual(await manager.canOpen({ mint: "another-unrelated-mint", costUsd: 20 }), { ok: true });
});


test("blocks a mint for 24 hours after a confirmed close, then allows it again", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "cooldown-mint", symbol: "COOL", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "cooldown-buy"
  });
  await manager.markExitPending("cooldown-mint", "cooldown-exit");
  await manager.recordClose({
    mint: "cooldown-mint", proceedsUsd: 19, orderId: "cooldown-sell",
    exitRequestId: "cooldown-exit"
  });

  assert.deepEqual(manager.checkCanOpen({ mint: "cooldown-mint", costUsd: 20 }), {
    ok: false, reason: "RECENTLY_CLOSED_MINT_COOLDOWN"
  });

  manager.state.closedTrades.at(-1).closedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  await manager.save();
  assert.deepEqual(manager.checkCanOpen({ mint: "cooldown-mint", costUsd: 20 }), { ok: true });
});

test("migrates manually sold mints into a durable re-entry block and requires explicit clearance", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-manual-reentry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const legacy = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0,
    trackedRealizedPnlUsd: 0,
    trackedRealizedPnlBaselineAt: new Date().toISOString(),
    totalClosedTradeCount: 1,
    closedTrades: [{
      mint: "manually-sold-mint", symbol: "MCU", costUsd: 20,
      proceedsUsd: 18, realizedPnlUsd: -2, orderId: "manual-sell",
      closedAt: new Date().toISOString(), externalClose: true,
      closeReason: "CONFIRMED_EXTERNAL_SALE"
    }],
    openPositions: {},
    pendingEntries: [],
    processedOrderIds: ["manual-sell"]
  };
  await fs.writeFile(file, JSON.stringify(legacy));
  const manager = new RiskManager(file);
  await manager.init();

  assert.deepEqual(manager.checkCanOpen({ mint: "manually-sold-mint", costUsd: 20 }), {
    ok: false, reason: "MANUAL_SALE_REENTRY_BLOCKED"
  });
  assert.equal(manager.snapshot().manualReentryBlockCount, 1);

  const restarted = new RiskManager(file);
  await restarted.init();
  assert.equal(restarted.checkCanOpen({ mint: "manually-sold-mint", costUsd: 20 }).reason,
    "MANUAL_SALE_REENTRY_BLOCKED");
  assert.deepEqual(await restarted.clearManualReentryBlock("manually-sold-mint"), {
    cleared: true, mint: "manually-sold-mint"
  });
  assert.deepEqual(restarted.checkCanOpen({ mint: "manually-sold-mint", costUsd: 20 }), { ok: true });
});


test("external-sale re-entry cooldown is mint-specific and expires after 24 hours", async t => {
  const manager = await fixture(t);
  const soldMint = "externally-sold-mint";
  const otherMint = "unrelated-mint";
  const closedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  manager.state.manualReentryBlocks = [{
    mint: soldMint, symbol: "SOLD", closedAt, reason: "USER_CONFIRMED_EXTERNAL_SALE"
  }];
  manager.state.closedTrades = [{
    mint: soldMint, symbol: "SOLD", costUsd: 20, proceedsUsd: 18,
    realizedPnlUsd: -2, orderId: "sold-order", closedAt, externalClose: true
  }];
  manager.state.totalClosedTradeCount = 1;
  await manager.save();

  assert.deepEqual(await manager.canOpen({ mint: soldMint, costUsd: 20 }), {
    ok: false, reason: "MANUAL_SALE_REENTRY_BLOCKED"
  });
  assert.equal((await manager.canOpen({ mint: otherMint, costUsd: 20 })).ok, true);

  const expiredAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  manager.state.manualReentryBlocks[0].closedAt = expiredAt;
  manager.state.closedTrades[0].closedAt = expiredAt;
  await manager.save();
  assert.equal((await manager.canOpen({ mint: soldMint, costUsd: 20 })).ok, true);
});

test("expired external-sale blocks are not recreated from historical close records", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-expired-reentry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const closedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  const legacy = {
    version: 1,
    day: new Date().toISOString().slice(0, 10),
    dailyRealizedPnlUsd: 0,
    trackedRealizedPnlUsd: 0,
    trackedRealizedPnlBaselineAt: new Date().toISOString(),
    totalClosedTradeCount: 1,
    closedTrades: [{
      mint: "old-sold-mint", symbol: "OLD", costUsd: 20, proceedsUsd: 18,
      realizedPnlUsd: -2, orderId: "old-sell-order", closedAt, externalClose: true
    }],
    manualReentryBlocks: [{
      mint: "old-sold-mint", symbol: "OLD", closedAt, reason: "USER_CONFIRMED_EXTERNAL_SALE"
    }],
    openPositions: {},
    pendingEntries: [],
    processedOrderIds: []
  };
  await fs.writeFile(file, JSON.stringify(legacy));
  const manager = new RiskManager(file);
  await manager.init();
  assert.deepEqual(manager.state.manualReentryBlocks, []);
  assert.equal((await manager.canOpen({ mint: "old-sold-mint", costUsd: 20 })).ok, true);
});


test("a realized loss blocks only the exact mint, not a different mint reusing its ticker", async t => {
  const manager = await fixture(t);
  const soldMint = "first-mcu-mint";
  await manager.recordOpen({
    mint: soldMint, symbol: "MCU", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "mcu-buy"
  });
  await manager.markExitPending(soldMint, "mcu-exit");
  await manager.recordClose({
    mint: soldMint, proceedsUsd: 17, orderId: "mcu-sell",
    exitRequestId: "mcu-exit"
  });

  assert.deepEqual(await manager.canOpen({
    mint: soldMint, symbol: "MCU", costUsd: 20
  }), { ok: false, reason: "RECENTLY_CLOSED_MINT_COOLDOWN" });
  assert.deepEqual(await manager.canOpen({
    mint: "reissued-mcu-mint", symbol: "MCU", costUsd: 20
  }), { ok: true });
  assert.deepEqual(await manager.canOpen({
    mint: "different-token", symbol: "OTHER", costUsd: 20
  }), { ok: true });

  const restarted = new RiskManager(manager.filePath);
  await restarted.init();
  assert.deepEqual(await restarted.canOpen({
    mint: soldMint, symbol: "MCU", costUsd: 20
  }), { ok: false, reason: "RECENTLY_CLOSED_MINT_COOLDOWN" });
  assert.deepEqual(await restarted.canOpen({
    mint: "another-mcu-mint", symbol: "MCU", costUsd: 20
  }), { ok: true });
});

test("manual sale cooldown is exact-mint scoped and permits unrelated tokens with the same ticker", async t => {
  const manager = await fixture(t);
  const soldMint = "old-mcu-mint";
  manager.state.manualReentryBlocks.push({
    mint: soldMint, symbol: "MCU", closedAt: new Date().toISOString(),
    reason: "USER_CONFIRMED_EXTERNAL_SALE"
  });
  await manager.save();
  const restarted = new RiskManager(manager.filePath);
  await restarted.init();
  assert.deepEqual(await restarted.canOpen({
    mint: soldMint, symbol: "MCU", costUsd: 20
  }), { ok: false, reason: "MANUAL_SALE_REENTRY_BLOCKED" });
  assert.deepEqual(await restarted.canOpen({
    mint: "new-mcu-mint", symbol: "MCU", costUsd: 20
  }), { ok: true });
});


test("accepts exact-signature absence proof only after its last valid block height expires", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "signed-expired-mint", symbol: "SIGNED", costUsd: 20, intentId: "signed-expired-intent"
  });
  await manager.markPendingEntryUnknown("signed-expired-intent", "signed-expired-signature", {
    lastValidBlockHeight: 500
  });
  const evidence = {
    type: "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 120000,
    signaturesInspected: 0,
    successfulTransactionsInspected: 0,
    signature: "signed-expired-signature",
    signatureStatus: "NOT_FOUND",
    lastValidBlockHeight: 500,
    observedBlockHeight: 501
  };
  await manager.releasePendingEntry({
    intentId: "signed-expired-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: evidence
  });
  assert.equal((await manager.getPendingEntries()).length, 0);
});


test("accepts blockhash-expiry evidence for a sponsored pending entry without a signature", async t => {
  const manager = await fixture(t);
  await manager.reservePendingEntry({
    mint: "sponsored-expired-mint", symbol: "SPONSORED", costUsd: 20,
    intentId: "sponsored-expired-intent"
  });
  await manager.markPendingEntryUnknown("sponsored-expired-intent", null, {
    lastValidBlockHeight: 700
  });
  const evidence = {
    type: "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL",
    commitment: "confirmed",
    historyComplete: true,
    transactionBodiesComplete: true,
    matchingFillCount: 0,
    intentAgeMs: 80000,
    signaturesInspected: 0,
    successfulTransactionsInspected: 0,
    lastValidBlockHeight: 700,
    observedBlockHeight: 701
  };
  await manager.releasePendingEntry({
    intentId: "sponsored-expired-intent",
    reconciliationStatus: "CONFIRMED_NO_SUBMISSION",
    reconciliationEvidence: evidence
  });
  assert.equal((await manager.getPendingEntries()).length, 0);
});


test("a profitable close prevents exact-mint re-entry but not another mint with the same ticker", async t => {
  const manager = await fixture(t);
  const closedMint = "first-profit-mint";
  await manager.recordOpen({
    mint: closedMint, symbol: "REPEAT", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "repeat-buy"
  });
  await manager.markExitPending(closedMint, "repeat-exit");
  await manager.recordClose({
    mint: closedMint, proceedsUsd: 22, orderId: "repeat-sell",
    exitRequestId: "repeat-exit"
  });
  assert.deepEqual(await manager.canOpen({
    mint: closedMint, symbol: "REPEAT", costUsd: 20
  }), { ok: false, reason: "RECENTLY_CLOSED_MINT_COOLDOWN" });
  assert.deepEqual(await manager.canOpen({
    mint: "new-mint-same-ticker", symbol: "REPEAT", costUsd: 20
  }), { ok: true });
});


test("confirmed partial close atomically realizes proportional PnL and preserves the remaining position", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "partial-close-mint", symbol: "PART", costUsd: 20,
    tokenAmount: "100", entryPrice: 0.2, orderId: "partial-close-buy"
  });
  await manager.markExitPending("partial-close-mint", "partial-close-request", {
    expectedInputAmount: "50"
  });
  const result = await manager.recordPartialClose({
    mint: "partial-close-mint", proceedsUsd: 12, soldTokenAmount: "50",
    orderId: "partial-close-sell", exitRequestId: "partial-close-request",
    expectedTokenAmount: "100"
  });
  const positions = await manager.getPositions();
  assert.equal(positions.length, 1);
  assert.equal(positions[0].tokenAmount, "50");
  assert.equal(positions[0].costUsd, 10);
  assert.equal(positions[0].exitPending, undefined);
  assert.equal(result.realizedPnlUsd, 2);
  assert.equal(manager.state.dailyRealizedPnlUsd, 2);
  assert.equal(manager.state.partialCloseEvents.length, 1);
  assert.equal(manager.state.partialCloseEvents[0].autopsy.outcome, "WIN");
  await assert.rejects(manager.recordPartialClose({
    mint: "partial-close-mint", proceedsUsd: 12, soldTokenAmount: "50",
    orderId: "duplicate-partial-sell", exitRequestId: "partial-close-request"
  }), /CONFIRMED_EXIT_RESERVATION_REQUIRED/);
});


test("persists submitted sell signatures on the exact exit reservation across restarts", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "signature-exit-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "signature-exit-buy"
  });
  await manager.markExitPending("signature-exit-mint", "signature-exit-request", {
    expectedInputAmount: "100", lastValidBlockHeight: 500
  });
  await assert.rejects(
    manager.recordExitSubmissionSignature("signature-exit-mint", "wrong-request", VALID_SELL_SIGNATURE),
    /EXIT_REQUEST_ID_MISMATCH/
  );
  await assert.rejects(
    manager.recordExitSubmissionSignature("signature-exit-mint", "signature-exit-request", " "),
    /EXIT_SIGNATURE_INVALID/
  );
  await assert.rejects(
    manager.recordExitSubmissionSignature("signature-exit-mint", "signature-exit-request", "not-a-solana-signature"),
    /EXIT_SIGNATURE_INVALID/
  );
  const recorded = await manager.recordExitSubmissionSignature(
    "signature-exit-mint", "signature-exit-request", VALID_SELL_SIGNATURE
  );
  assert.equal(recorded.recorded, true);
  assert.equal(recorded.idempotent, false);
  const repeated = await manager.recordExitSubmissionSignature(
    "signature-exit-mint", "signature-exit-request", VALID_SELL_SIGNATURE
  );
  assert.equal(repeated.idempotent, true);
  await assert.rejects(
    manager.recordExitSubmissionSignature("signature-exit-mint", "signature-exit-request", OTHER_SELL_SIGNATURE),
    /EXIT_SIGNATURE_CONFLICT/
  );

  const restarted = new RiskManager(manager.filePath);
  await restarted.init();
  const [position] = await restarted.getPositions();
  assert.equal(position.exitPending.signature, VALID_SELL_SIGNATURE);
  assert.equal(Number.isFinite(Date.parse(position.exitPending.submittedAt)), true);
  assert.equal(position.exitPending.expectedInputAmount, "100");
  assert.equal(position.exitPending.lastValidBlockHeight, 500);
});

test("fails closed when a persisted sell reservation contains a noncanonical signature", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "invalid-persisted-signature", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "invalid-persisted-signature-buy"
  });
  await manager.markExitPending("invalid-persisted-signature", "invalid-persisted-signature-request", {
    expectedInputAmount: "100"
  });
  await manager.recordExitSubmissionSignature(
    "invalid-persisted-signature", "invalid-persisted-signature-request", VALID_SELL_SIGNATURE
  );
  const persisted = JSON.parse(await fs.readFile(manager.filePath, "utf8"));
  persisted.openPositions["invalid-persisted-signature"].exitPending.signature = "malformed-signature";
  await fs.writeFile(manager.filePath, JSON.stringify(persisted));
  const restarted = new RiskManager(manager.filePath);
  await assert.rejects(restarted.init(), /RISK_STATE_CORRUPT/);
  assert.equal(
    JSON.parse(await fs.readFile(manager.filePath, "utf8"))
      .openPositions["invalid-persisted-signature"].exitPending.signature,
    "malformed-signature"
  );
});

test("sell accounting refuses reservations without an exact persisted input amount", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "missing-exit-amount", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "missing-exit-amount-buy"
  });
  await manager.markExitPending("missing-exit-amount", "missing-exit-amount-request");
  delete manager.state.openPositions["missing-exit-amount"].exitPending.expectedInputAmount;
  await manager.save();

  await assert.rejects(manager.recordClose({
    mint: "missing-exit-amount", proceedsUsd: 21,
    orderId: "missing-exit-amount-sell",
    exitRequestId: "missing-exit-amount-request",
    expectedTokenAmount: "100"
  }), /EXIT_POSITION_BALANCE_CHANGED/);
  const [fullPosition] = await manager.getPositions();
  assert.equal(fullPosition.tokenAmount, "100");
  assert.equal(manager.state.processedOrderIds.includes("missing-exit-amount-sell"), false);

  await manager.recordOpen({
    mint: "missing-partial-amount", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "missing-partial-amount-buy"
  });
  await manager.markExitPending("missing-partial-amount", "missing-partial-request", {
    expectedInputAmount: "40"
  });
  delete manager.state.openPositions["missing-partial-amount"].exitPending.expectedInputAmount;
  await manager.save();

  await assert.rejects(manager.recordPartialClose({
    mint: "missing-partial-amount", proceedsUsd: 9, soldTokenAmount: "40",
    orderId: "missing-partial-sell", exitRequestId: "missing-partial-request",
    expectedTokenAmount: "100"
  }), /PARTIAL_FILL_AMOUNT_MISMATCH/);
  const partialPosition = (await manager.getPositions()).find(p => p.mint === "missing-partial-amount");
  assert.equal(partialPosition.tokenAmount, "100");
  assert.equal(manager.state.processedOrderIds.includes("missing-partial-sell"), false);
});

test("sell retry reservation cannot be released from a stale token-balance snapshot", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "stale-retry-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "stale-retry-entry"
  });
  await manager.markExitPending("stale-retry-mint", "stale-retry-request", {
    expectedInputAmount: "100"
  });
  manager.state.openPositions["stale-retry-mint"].tokenAmount = "101";
  await manager.save();

  await assert.rejects(manager.recordExitFailure({
    mint: "stale-retry-mint", requestId: "stale-retry-request",
    reason: "pre-submission failure", expectedTokenAmount: "100"
  }), /EXIT_POSITION_BALANCE_CHANGED/);
  const [position] = await manager.getPositions();
  assert.equal(position.tokenAmount, "101");
  assert.equal(position.exitPending.requestId, "stale-retry-request");
  assert.equal(position.exitRetry, undefined);
});

test("persists bounded backoff and exhausts after three definitive sell failures", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-x-sell-retry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "risk.json");
  const manager = new RiskManager(file);
  await manager.init();
  await manager.recordOpen({
    mint: "retry-mint", costUsd: 20, tokenAmount: "100",
    entryPrice: 0.2, orderId: "retry-buy"
  });
  const base = Date.parse("2026-12-17T00:00:00.000Z");
  await manager.markExitPending("retry-mint", "exit-1", { expectedInputAmount: "100" });
  const first = await manager.recordExitFailure({
    mint: "retry-mint", requestId: "exit-1", reason: "confirmed failure", nowMs: base, expectedTokenAmount: "100"
  });
  assert.equal(first.attemptCount, 1);
  assert.equal(Date.parse(first.nextAttemptAt), base + 5 * 60 * 1000);

  const restarted = new RiskManager(file);
  await restarted.init();
  let [position] = await restarted.getPositions();
  assert.equal(position.exitRetry.attemptCount, 1);
  assert.equal(position.exitPending, undefined);

  await restarted.markExitPending("retry-mint", "exit-2", { expectedInputAmount: "100" });
  const second = await restarted.recordExitFailure({
    mint: "retry-mint", requestId: "exit-2", reason: "confirmed failure", nowMs: base + 5 * 60 * 1000, expectedTokenAmount: "100"
  });
  assert.equal(Date.parse(second.nextAttemptAt), base + 20 * 60 * 1000);

  await restarted.markExitPending("retry-mint", "exit-3", { expectedInputAmount: "100" });
  const third = await restarted.recordExitFailure({
    mint: "retry-mint", requestId: "exit-3", reason: "confirmed failure", nowMs: base + 20 * 60 * 1000, expectedTokenAmount: "100"
  });
  assert.equal(third.attemptCount, 3);
  assert.equal(third.nextAttemptAt, null);
  assert.equal(third.exhausted, true);
  [position] = await restarted.getPositions();
  assert.equal(position.exitRetry.attemptCount, 3);
  assert.equal(position.exitPending, undefined);
});


test("persists entry strategy attribution from confirmed buy through confirmed close", async t => {
  const manager = await fixture(t);
  await manager.recordOpen({
    mint: "strategy-attribution-mint",
    symbol: "STRAT",
    costUsd: 20,
    tokenAmount: "100",
    entryPrice: 0.2,
    orderId: "strategy-entry-order",
    entryStrategy: "EARLY_ENTRY"
  });
  await manager.markExitPending("strategy-attribution-mint", "strategy-exit-request");
  await manager.recordClose({
    mint: "strategy-attribution-mint",
    proceedsUsd: 24,
    orderId: "strategy-exit-order",
    exitRequestId: "strategy-exit-request"
  });
  const closed = await manager.getClosedTradesForLearning();
  assert.equal(closed[0].entryStrategy, "EARLY_ENTRY");
  const restarted = new RiskManager(manager.filePath);
  await restarted.init();
  const persisted = await restarted.getClosedTradesForLearning();
  assert.equal(persisted[0].entryStrategy, "EARLY_ENTRY");
});
