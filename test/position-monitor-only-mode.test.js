"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { startBot } = require("../bot");

test("position-monitor-only mode monitors positions and never scans or buys", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-monitor-only-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const previousWallet = process.env.EXPECTED_WALLET;
  process.env.EXPECTED_WALLET = "11111111111111111111111111111111";
  t.after(() => {
    if (previousWallet === undefined) delete process.env.EXPECTED_WALLET;
    else process.env.EXPECTED_WALLET = previousWallet;
  });

  let scanCalled = false;
  let preflightCalled = false;
  let buyExecutorCalled = false;
  const riskManager = {
    async init() { return this.snapshot(); },
    snapshot() {
      return {
        openPositions: 0, exposureUsd: 0, dailyLossUsd: 0, tradingHalted: false,
        staleMarkCount: 0, pendingEntriesRequiringReconciliation: 0,
        stalePendingEntryCount: 0, recentClosedTrades: []
      };
    },
    async getPositions() { return []; },
    async updateMark() {},
    async markExitPending() {},
    async recordExitSubmissionSignature() { return { recorded: true }; },
    async recordExitFailure() { return { attemptCount: 0 }; },
    async clearExitPending() {},
    async recordClose() {},
    async recordPartialClose() {}
  };

  const result = await startBot({
    riskManager,
    executor: { async getOrder() { throw new Error("NO_POSITION_QUOTES_EXPECTED"); } },
    scanner: async () => { scanCalled = true; throw new Error("SCANNER_MUST_NOT_RUN"); },
    candidatePreflight: async () => { preflightCalled = true; throw new Error("PREFLIGHT_MUST_NOT_RUN"); },
    liveCandidateExecutor: async () => { buyExecutorCalled = true; throw new Error("BUY_EXECUTOR_MUST_NOT_RUN"); },
    positionMonitorOnly: true,
    reportPath: path.join(dir, "position-monitor-report.json")
  });

  assert.equal(scanCalled, false);
  assert.equal(preflightCalled, false);
  assert.equal(buyExecutorCalled, false);
  assert.equal(result.preflight.mode, "SKIPPED_POSITION_MONITOR_ONLY");
  assert.equal(result.liveExecution.mode, "POSITION_MONITOR_ONLY_NO_BUYS");
  assert.equal(result.liveExecution.submitted, 0);
  assert.equal(result.report.safety.transactionsSubmitted, false);
  assert.equal(result.positionMonitoring.checked, 0);
  await fs.access(path.join(dir, "position-monitor-report.json"));
});

test("position-monitor-only mode rejects a non-boolean override", async () => {
  const riskManager = {
    async init() { return {}; },
    snapshot() { return {}; }
  };
  await assert.rejects(
    startBot({ riskManager, positionMonitorOnly: "true" }),
    /POSITION_MONITOR_ONLY_FLAG_INVALID/
  );
});
