"use strict";

const test = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { RiskManager } = require("../risk-manager");

async function fixture(options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-risk-lock-"));
  const filePath = path.join(directory, "risk-state.json");
  const manager = new RiskManager(filePath, options);
  await manager.init();
  return { directory, filePath, manager, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}

test("risk managers serialize concurrent reservations across independent instances", async () => {
  const f = await fixture();
  try {
    const second = new RiskManager(f.filePath);
    await second.init();
    const attempts = Array.from({ length: 6 }, (_, index) => {
      const manager = index % 2 ? f.manager : second;
      return manager.reservePendingEntry({ mint: "MINT_" + index, symbol: "TKN",
        costUsd: 20, intentId: "intent-" + index });
    });
    const results = await Promise.allSettled(attempts);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 5);
    assert.equal(results.filter(item => item.status === "rejected").length, 1);
    assert.equal((await f.manager.getPendingEntries()).length, 5);
  } finally { await f.cleanup(); }
});

test("risk manager refreshes state from disk before each locked operation", async () => {
  const f = await fixture();
  try {
    const second = new RiskManager(f.filePath);
    await second.init();
    await f.manager.reservePendingEntry({ mint: "MINT_A", symbol: "A", costUsd: 20, intentId: "a" });
    const result = await second.reservePendingEntry({ mint: "MINT_A", symbol: "A", costUsd: 20, intentId: "b" });
    assert.equal(result, undefined);
  } catch (error) {
    assert.match(error.message, /ENTRY_ALREADY_PENDING/);
  } finally { await f.cleanup(); }
});

test("risk manager fails closed when another live process holds the ledger lock", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-risk-busy-"));
  const filePath = path.join(directory, "risk-state.json");
  const lockPath = filePath + ".lock";
  try {
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
    const manager = new RiskManager(filePath, { lockTimeoutMs: 30, lockRetryMs: 5, staleLockMs: 60_000 });
    await assert.rejects(manager.init(), /RISK_STATE_LOCK_BUSY/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("risk manager recovers a stale lock only when its recorded process is gone", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "predator-risk-stale-"));
  const filePath = path.join(directory, "risk-state.json");
  const lockPath = filePath + ".lock";
  try {
    await fs.writeFile(lockPath, JSON.stringify({ pid: 2_000_000_000, acquiredAt: "2000-01-01T00:00:00.000Z" }));
    const old = new Date(Date.now() - 5_000);
    await fs.utimes(lockPath, old, old);
    const manager = new RiskManager(filePath, { lockTimeoutMs: 500, lockRetryMs: 5, staleLockMs: 1_000 });
    const state = await manager.init();
    assert.equal(state.openPositions, 0);
    assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("risk manager releases the file lock after a rejected mutation", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.manager.reservePendingEntry({ mint: "", symbol: "T", costUsd: 20, intentId: "bad" }),
      /INVALID_MINT/);
    assert.equal(await fs.access(f.filePath + ".lock").then(() => true, () => false), false);
    assert.equal((await f.manager.getPendingEntries()).length, 0);
  } finally { await f.cleanup(); }
});

test("risk manager validates lock settings", () => {
  assert.throws(() => new RiskManager("/tmp/risk.json", { lockTimeoutMs: 0 }), /LOCK_OPTIONS_INVALID/);
  assert.throws(() => new RiskManager("/tmp/risk.json", { lockRetryMs: 0 }), /LOCK_OPTIONS_INVALID/);
});

