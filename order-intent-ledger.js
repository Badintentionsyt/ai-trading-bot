"use strict";

// Durable idempotency ledger for future execution orchestration.
// This module records intent only. It never creates, signs, or submits a transaction.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const STATUSES = Object.freeze([
  "PREPARED",
  "SUBMISSION_UNKNOWN",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED"
]);
const TERMINAL = new Set(["CONFIRMED", "REJECTED", "CANCELLED"]);
const TRANSITIONS = Object.freeze({
  PREPARED: new Set(["SUBMISSION_UNKNOWN", "REJECTED", "CANCELLED"]),
  SUBMISSION_UNKNOWN: new Set(["CONFIRMED", "REJECTED"]),
  CONFIRMED: new Set(),
  REJECTED: new Set(),
  CANCELLED: new Set()
});

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "_REQUIRED");
  return value.trim();
}

function makeIntentId({ wallet, mint, side, amount, signalId }) {
  const canonical = [wallet, mint, side, amount, signalId].join("|");
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

class OrderIntentLedger {
  constructor(filePath = path.join(process.cwd(), "data", "order-intents.json")) {
    this.filePath = filePath;
    this.state = null;
    this.lock = Promise.resolve();
  }

  withLock(operation) {
    const result = this.lock.then(operation, operation);
    this.lock = result.then(() => undefined, () => undefined);
    return result;
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.intents)) {
        throw new Error("ORDER_INTENT_LEDGER_CORRUPT");
      }
      this.state = parsed;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = { version: 1, intents: [] };
      await this.save();
    }
    return this.snapshot();
  }

  async save() {
    const temp = this.filePath + ".tmp";
    await fs.writeFile(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temp, this.filePath);
  }

  snapshot() {
    return this.state.intents.map(item => ({ ...item }));
  }

  async createIntent({ wallet, mint, side, amount, signalId, metadata = {} }) {
    return this.withLock(async () => {
      if (!this.state) throw new Error("ORDER_INTENT_LEDGER_NOT_INITIALIZED");
      wallet = required(wallet, "WALLET");
      mint = required(mint, "MINT");
      signalId = required(signalId, "SIGNAL_ID");
      if (!["BUY", "SELL"].includes(side)) throw new Error("ORDER_SIDE_INVALID");
      amount = String(amount);
      if (!/^\\d+$/.test(amount) || BigInt(amount) <= 0n) {
        throw new Error("ORDER_AMOUNT_INVALID");
      }
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new Error("ORDER_METADATA_INVALID");
      }

      const safeMetadata = {};
      for (const key of ["symbol", "strategy", "source"]) {
        if (metadata[key] !== undefined) {
          if (typeof metadata[key] !== "string") throw new Error("ORDER_METADATA_FIELD_INVALID");
          safeMetadata[key] = metadata[key].slice(0, 80);
        }
      }

      const intentId = makeIntentId({ wallet, mint, side, amount, signalId });
      if (this.state.intents.some(item => item.intentId === intentId)) {
        throw new Error("DUPLICATE_ORDER_INTENT");
      }
      const intent = {
        intentId, wallet, mint, side, amount, signalId,
        status: "PREPARED",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        metadata: safeMetadata
      };
      this.state.intents.push(intent);
      await this.save();
      return { ...intent };
    });
  }

  async transition(intentId, nextStatus, details = {}) {
    return this.withLock(async () => {
      if (!this.state) throw new Error("ORDER_INTENT_LEDGER_NOT_INITIALIZED");
      if (!STATUSES.includes(nextStatus)) throw new Error("ORDER_INTENT_STATUS_INVALID");
      const intent = this.state.intents.find(item => item.intentId === intentId);
      if (!intent) throw new Error("ORDER_INTENT_NOT_FOUND");
      if (!TRANSITIONS[intent.status].has(nextStatus)) {
        throw new Error("ORDER_INTENT_TRANSITION_INVALID");
      }
      if (!details || typeof details !== "object" || Array.isArray(details)) {
        throw new Error("ORDER_INTENT_DETAILS_INVALID");
      }
      // Never persist raw transactions, private keys, or auth tokens in this ledger.
      const safeDetails = {};
      for (const key of ["signature", "reason", "externalOrderId", "reconciledAt"]) {
        if (details[key] !== undefined) {
          safeDetails[key] = String(details[key]).slice(0, 256);
        }
      }
      intent.status = nextStatus;
      intent.updatedAt = new Date().toISOString();
      intent.details = { ...(intent.details || {}), ...safeDetails };
      await this.save();
      return { ...intent, details: { ...intent.details } };
    });
  }

  async getPendingIntents() {
    return this.withLock(async () => this.snapshot().filter(item =>
      !TERMINAL.has(item.status)
    ));
  }
}

module.exports = { OrderIntentLedger, STATUSES, makeIntentId };
