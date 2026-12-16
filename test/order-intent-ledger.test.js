"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { OrderIntentLedger } = require("../order-intent-ledger");

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-intents-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ledger = new OrderIntentLedger(path.join(dir, "intents.json"));
  await ledger.init();
  return ledger;
}

const sample = {
  wallet: "wallet-public-key",
  mint: "token-mint",
  side: "BUY",
  amount: "20000000",
  signalId: "scanner-signal-001"
};

test("records a prepared intent without submitting anything", async t => {
  const ledger = await fixture(t);
  const intent = await ledger.createIntent({
    ...sample,
    metadata: { symbol: "TEST", privateKey: "must-not-be-stored" }
  });
  assert.equal(intent.status, "PREPARED");
  assert.deepEqual(intent.metadata, { symbol: "TEST" });
  assert.equal(intent.amount, "20000000");
  assert.equal((await ledger.getPendingIntents()).length, 1);
});

test("blocks duplicate intent keys, including after restart", async t => {
  const ledger = await fixture(t);
  const first = await ledger.createIntent(sample);
  await assert.rejects(ledger.createIntent(sample), /DUPLICATE_ORDER_INTENT/);
  const restarted = new OrderIntentLedger(ledger.filePath);
  await restarted.init();
  await assert.rejects(restarted.createIntent(sample), /DUPLICATE_ORDER_INTENT/);
  assert.equal((await restarted.getPendingIntents())[0].intentId, first.intentId);
});

test("serializes concurrent duplicate intent creation", async t => {
  const ledger = await fixture(t);
  const results = await Promise.allSettled([
    ledger.createIntent(sample),
    ledger.createIntent(sample)
  ]);
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(results.filter(x => x.status === "rejected").length, 1);
});

test("requires reconciliation after an unknown submission outcome", async t => {
  const ledger = await fixture(t);
  const intent = await ledger.createIntent(sample);
  await ledger.transition(intent.intentId, "SUBMISSION_UNKNOWN");
  assert.equal((await ledger.getPendingIntents())[0].status, "SUBMISSION_UNKNOWN");
  await assert.rejects(
    ledger.transition(intent.intentId, "PREPARED"),
    /ORDER_INTENT_TRANSITION_INVALID/
  );
  await ledger.transition(intent.intentId, "CONFIRMED", { signature: "chain-signature" });
  assert.equal((await ledger.getPendingIntents()).length, 0);
});

test("does not allow unknown outcomes to be marked cancelled or retried", async t => {
  const ledger = await fixture(t);
  const intent = await ledger.createIntent(sample);
  await ledger.transition(intent.intentId, "SUBMISSION_UNKNOWN");
  await assert.rejects(
    ledger.transition(intent.intentId, "CANCELLED"),
    /ORDER_INTENT_TRANSITION_INVALID/
  );
  await assert.rejects(ledger.createIntent(sample), /DUPLICATE_ORDER_INTENT/);
});

test("validates amounts, side, and mandatory signal identity", async t => {
  const ledger = await fixture(t);
  await assert.rejects(
    ledger.createIntent({ ...sample, amount: "0" }),
    /ORDER_AMOUNT_INVALID/
  );
  await assert.rejects(
    ledger.createIntent({ ...sample, side: "SWAP" }),
    /ORDER_SIDE_INVALID/
  );
  await assert.rejects(
    ledger.createIntent({ ...sample, signalId: "" }),
    /SIGNAL_ID_REQUIRED/
  );
});


test("fails closed and preserves unreadable order intent history", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-intents-corrupt-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "intents.json");
  const original = "{ invalid order history";
  await fs.writeFile(file, original);
  const ledger = new OrderIntentLedger(file);
  await assert.rejects(ledger.init(), /ORDER_INTENT_LEDGER_CORRUPT/);
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("fails closed on malformed persisted intent and preserves the record", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "predator-intents-invalid-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "intents.json");
  const invalid = {
    version: 1,
    intents: [{
      intentId: "not-a-valid-hash",
      wallet: "wallet-public-key",
      mint: "token-mint",
      side: "BUY",
      amount: "not-an-integer",
      signalId: "signal-1",
      status: "PREPARED",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: {}
    }]
  };
  await fs.writeFile(file, JSON.stringify(invalid));
  const ledger = new OrderIntentLedger(file);
  await assert.rejects(ledger.init(), /ORDER_INTENT_LEDGER_CORRUPT/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), invalid);
});
