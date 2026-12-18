"use strict";

const MIN_NO_SUBMISSION_GRACE_MS = 15 * 60 * 1000;

// Predator X risk ledger. Durable risk state only; no transaction signing.
const fs = require("node:fs/promises");
const path = require("node:path");
const bs58 = require("bs58");
const { randomUUID } = require("node:crypto");
const { buildTradeAutopsy } = require("./trade-intelligence");
const { normalizeEntryStrategy } = require("./strategy-success-engine");

const CONFIG = Object.freeze({
  tradeSizeUsd: 20,
  maxOpenPositions: 5,
  maxPositionExposureUsd: 100,
  maxDailyLossUsd: 50,
  reentryCooldownMs: 24 * 60 * 60 * 1000
});

function isValidSolanaSignature(value) {
  if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(value)) return false;
  try {
    const decoded = bs58.decode(value);
    return decoded.length === 64 && bs58.encode(decoded) === value;
  } catch {
    return false;
  }
}

class RiskManager {
  constructor(filePath = process.env.PREDATOR_X_RISK_STATE_PATH || path.join(process.cwd(), "data", "risk-state.json"),
    { lockTimeoutMs = 10_000, lockRetryMs = 25, staleLockMs = 5 * 60_000 } = {}) {
    if (typeof filePath !== "string" || !filePath.trim() ||
        !Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 120_000 ||
        !Number.isFinite(lockRetryMs) || lockRetryMs < 1 || lockRetryMs > 1_000 ||
        !Number.isFinite(staleLockMs) || staleLockMs < 1_000 || staleLockMs > 24 * 60 * 60_000) {
      throw new Error("RISK_STATE_LOCK_OPTIONS_INVALID");
    }
    this.filePath = filePath;
    this.lockPath = filePath + ".lock";
    this.lockTimeoutMs = lockTimeoutMs;
    this.lockRetryMs = lockRetryMs;
    this.staleLockMs = staleLockMs;
    this.state = null;
    this.lock = Promise.resolve();
  }

  async removeStaleFileLock() {
    try {
      const stat = await fs.stat(this.lockPath);
      if (Date.now() - stat.mtimeMs < this.staleLockMs) return false;
      let metadata = null;
      try { metadata = JSON.parse(await fs.readFile(this.lockPath, "utf8")); } catch {}
      const pid = Number(metadata?.pid);
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if (error?.code !== "ESRCH" && error?.code !== "EPERM") return false;
          if (error?.code === "EPERM") return false;
        }
      }
      await fs.rm(this.lockPath, { force: true });
      return true;
    } catch (error) {
      return error?.code === "ENOENT";
    }
  }

  async acquireFileLock() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      let handle;
      try {
        handle = await fs.open(this.lockPath, "wx", 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
        await handle.sync();
        return handle;
      } catch (error) {
        if (handle) {
          await handle.close().catch(() => {});
          await fs.rm(this.lockPath, { force: true }).catch(() => {});
        }
        if (error?.code !== "EEXIST") throw error;
        await this.removeStaleFileLock();
        if (Date.now() >= deadline) throw new Error("RISK_STATE_LOCK_BUSY");
        await new Promise(resolve => setTimeout(resolve, this.lockRetryMs));
      }
    }
  }

  async refreshStateFromDisk() {
    if (this.state === null) return;
    let raw;
    try { raw = await fs.readFile(this.filePath, "utf8"); }
    catch (error) {
      if (error?.code === "ENOENT") throw new Error("RISK_STATE_MISSING_AFTER_INITIALIZATION");
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error("RISK_STATE_CORRUPT: persisted JSON is unreadable; refusing to trade"); }
    this.state = this.validateState(parsed);
  }

  withLock(operation) {
    if (typeof operation !== "function") return Promise.reject(new Error("RISK_STATE_OPERATION_INVALID"));
    const run = async () => {
      const handle = await this.acquireFileLock();
      try {
        await this.refreshStateFromDisk();
        return await operation();
      } finally {
        await handle.close().catch(() => {});
        await fs.rm(this.lockPath, { force: true }).catch(() => {});
      }
    };
    const result = this.lock.then(run, run);
    this.lock = result.then(() => undefined, () => undefined);
    return result;
  }

  utcDay() {
    return new Date().toISOString().slice(0, 10);
  }

  validateState(state) {
    const fail = () => { throw new Error("RISK_STATE_CORRUPT: refusing to reset or trade from invalid persisted state"); };
    if (!state || typeof state !== "object" || Array.isArray(state)) fail();
    if (state.version !== 1) fail();
    if (typeof state.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(state.day) ||
        !Number.isFinite(Date.parse(state.day + "T00:00:00.000Z")) ||
        new Date(state.day + "T00:00:00.000Z").toISOString().slice(0, 10) !== state.day) fail();
    if (!Number.isFinite(state.dailyRealizedPnlUsd)) fail();
    if (!state.openPositions || typeof state.openPositions !== "object" || Array.isArray(state.openPositions)) fail();
    if (!Array.isArray(state.processedOrderIds) ||
        state.processedOrderIds.some(id => typeof id !== "string" || !id.trim() ||
          id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) ||
        new Set(state.processedOrderIds).size !== state.processedOrderIds.length) fail();
    if (state.pendingEntries === undefined) state.pendingEntries = [];
    if (!Array.isArray(state.pendingEntries)) fail();
    // The tracked P&L baseline starts at the first ledger-aware run. Older
    // state only retained the current day's realized P&L, not lifetime history.
    if (state.trackedRealizedPnlUsd === undefined) {
      state.trackedRealizedPnlUsd = state.dailyRealizedPnlUsd;
    }
    if (!Number.isFinite(state.trackedRealizedPnlUsd)) fail();
    if (state.trackedRealizedPnlBaselineAt === undefined) {
      state.trackedRealizedPnlBaselineAt = new Date().toISOString();
    }
    if (typeof state.trackedRealizedPnlBaselineAt !== "string" ||
        !Number.isFinite(Date.parse(state.trackedRealizedPnlBaselineAt))) fail();
    if (state.totalClosedTradeCount === undefined) state.totalClosedTradeCount = 0;
    if (!Number.isInteger(state.totalClosedTradeCount) || state.totalClosedTradeCount < 0) fail();
    if (state.closedTrades === undefined) state.closedTrades = [];
    if (!Array.isArray(state.closedTrades) || state.closedTrades.length > 1000 ||
        state.totalClosedTradeCount < state.closedTrades.length || state.closedTrades.some(trade =>
      !trade || typeof trade !== "object" || typeof trade.mint !== "string" ||
      typeof trade.symbol !== "string" || !Number.isFinite(trade.costUsd) ||
      !Number.isFinite(trade.proceedsUsd) || !Number.isFinite(trade.realizedPnlUsd) ||
      typeof trade.orderId !== "string" || typeof trade.closedAt !== "string" ||
      !Number.isFinite(Date.parse(trade.closedAt)) ||
      (trade.learningPrediction !== undefined &&
        (!Number.isFinite(trade.learningPrediction) || trade.learningPrediction < -1 || trade.learningPrediction > 1)) ||
      (trade.learningConfidence !== undefined &&
        (!Number.isFinite(trade.learningConfidence) || trade.learningConfidence < 0 || trade.learningConfidence > 1)) ||
      (trade.entryStrategy !== undefined && normalizeEntryStrategy(trade.entryStrategy) === null) ||
      (trade.reentryAllowed !== undefined && typeof trade.reentryAllowed !== "boolean")
    )) fail();

    if (state.partialCloseEvents === undefined) state.partialCloseEvents = [];
    if (!Array.isArray(state.partialCloseEvents) || state.partialCloseEvents.length > 1000 ||
        state.partialCloseEvents.some(event => !event || typeof event !== "object" ||
          typeof event.mint !== "string" || !event.mint ||
          typeof event.orderId !== "string" || !event.orderId ||
          !Number.isFinite(event.costUsd) || event.costUsd <= 0 ||
          !Number.isFinite(event.proceedsUsd) || event.proceedsUsd < 0 ||
          !Number.isFinite(event.realizedPnlUsd) ||
          typeof event.closedAt !== "string" || !Number.isFinite(Date.parse(event.closedAt)))) fail();

    if (state.externalClosureEvents === undefined) state.externalClosureEvents = [];
    if (!Array.isArray(state.externalClosureEvents) || state.externalClosureEvents.length > 1000 ||
        state.externalClosureEvents.some(event => !event || typeof event !== "object" ||
          typeof event.mint !== "string" || !event.mint ||
          typeof event.symbol !== "string" ||
          typeof event.detectedAt !== "string" || !Number.isFinite(Date.parse(event.detectedAt)) ||
          typeof event.entryOrderId !== "string" || !event.entryOrderId ||
          typeof event.tokenAmount !== "string" || !/^\d+$/.test(event.tokenAmount) ||
          !Number.isFinite(event.costUsd) || event.costUsd <= 0)) fail();

    // External/manual sales are deliberate operator decisions. Preserve a
    // durable mint-level block even after the bounded close-history rolls over.
    if (state.manualReentryBlocks === undefined) state.manualReentryBlocks = [];
    if (!Array.isArray(state.manualReentryBlocks)) fail();
    const manualBlocks = new Map();
    const reentryNow = Date.now();
    for (const block of state.manualReentryBlocks) {
      if (!block || typeof block !== "object" || Array.isArray(block) ||
          typeof block.mint !== "string" || !block.mint ||
          typeof block.symbol !== "string" ||
          typeof block.closedAt !== "string" || !Number.isFinite(Date.parse(block.closedAt)) ||
          (block.reason !== undefined && typeof block.reason !== "string") ||
          (block.orderId !== undefined && typeof block.orderId !== "string") ||
          manualBlocks.has(block.mint)) fail();
      const ageMs = reentryNow - Date.parse(block.closedAt);
      if (ageMs >= 0 && ageMs < CONFIG.reentryCooldownMs) manualBlocks.set(block.mint, block);
    }
    for (const trade of state.closedTrades) {
      const ageMs = reentryNow - Date.parse(trade.closedAt);
      if (trade.externalClose === true && ageMs >= 0 &&
          ageMs < CONFIG.reentryCooldownMs && !manualBlocks.has(trade.mint)) {
        manualBlocks.set(trade.mint, {
          mint: trade.mint,
          symbol: trade.symbol || "UNKNOWN",
          closedAt: trade.closedAt,
          reason: trade.closeReason || "EXTERNAL_SALE",
          ...(trade.orderId ? { orderId: trade.orderId } : {})
        });
      }
    }
    if (manualBlocks.size > 1000) fail();
    state.manualReentryBlocks = [...manualBlocks.values()];

    // Keep ticker-level close history for diagnostics and migration compatibility.
    // Symbols are not unique on Solana, so this history must never gate a mint.
    if (state.symbolReentryBlocks === undefined) state.symbolReentryBlocks = [];
    if (!Array.isArray(state.symbolReentryBlocks)) fail();
    const symbolBlocks = new Map();
    const addSymbolBlock = block => {
      const symbol = typeof block?.symbol === "string" ? block.symbol.trim().toUpperCase() : "";
      if (!symbol || !block.closedAt || !Number.isFinite(Date.parse(block.closedAt))) return;
      const ageMs = reentryNow - Date.parse(block.closedAt);
      if (ageMs < 0 || ageMs >= CONFIG.reentryCooldownMs) return;
      const previous = symbolBlocks.get(symbol);
      if (!previous || Date.parse(block.closedAt) > Date.parse(previous.closedAt)) {
        symbolBlocks.set(symbol, { symbol, closedAt: block.closedAt,
          reason: typeof block.reason === "string" ? block.reason : "RECENT_LOSS_OR_MANUAL_EXIT",
          ...(typeof block.mint === "string" ? { mint: block.mint } : {}) });
      }
    };
    for (const block of state.symbolReentryBlocks) {
      if (!block || typeof block !== "object" || Array.isArray(block) ||
          typeof block.symbol !== "string" || !block.symbol.trim() ||
          typeof block.closedAt !== "string" || !Number.isFinite(Date.parse(block.closedAt)) ||
          (block.reason !== undefined && typeof block.reason !== "string") ||
          (block.mint !== undefined && typeof block.mint !== "string")) fail();
      addSymbolBlock(block);
    }
    for (const block of state.manualReentryBlocks) addSymbolBlock(block);
    for (const trade of state.closedTrades) {
      if (trade.reentryAllowed !== true) {
        addSymbolBlock({ symbol: trade.symbol, mint: trade.mint, closedAt: trade.closedAt,
          reason: "RECENT_REALIZED_LOSS" });
      }
    }
    if (symbolBlocks.size > 1000) fail();
    state.symbolReentryBlocks = [...symbolBlocks.values()];

    const pendingIds = new Set();
    const pendingMints = new Set();
    const reservedOrderIds = new Set();
    const openEntryOrderIds = new Set();
    for (const entry of state.pendingEntries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          typeof entry.intentId !== "string" || !entry.intentId.trim() || entry.intentId.length > 256 || /[\u0000-\u001f\u007f]/.test(entry.intentId) ||
          typeof entry.mint !== "string" || !entry.mint ||
          !Number.isFinite(entry.costUsd) || entry.costUsd <= 0 || entry.costUsd > CONFIG.tradeSizeUsd ||
          !["RESERVED", "SUBMISSION_UNKNOWN", "SUBMITTED"].includes(entry.status) ||
          typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) ||
          (entry.lastValidBlockHeight !== undefined &&
            (!Number.isSafeInteger(entry.lastValidBlockHeight) || entry.lastValidBlockHeight < 0)) ||
          (entry.status === "SUBMITTED" && (typeof entry.orderId !== "string" || !entry.orderId.trim())) ||
          (entry.orderId !== undefined &&
            (typeof entry.orderId !== "string" || !entry.orderId.trim() || entry.orderId.length > 256 || /[\u0000-\u001f\u007f]/.test(entry.orderId) ||
             reservedOrderIds.has(entry.orderId) || state.processedOrderIds.includes(entry.orderId))) ||
          pendingIds.has(entry.intentId) || pendingMints.has(entry.mint) ||
          state.openPositions[entry.mint]) fail();
      pendingIds.add(entry.intentId);
      pendingMints.add(entry.mint);
      if (entry.orderId) reservedOrderIds.add(entry.orderId);
    }

    for (const [mint, p] of Object.entries(state.openPositions)) {
      if (!mint || !p || typeof p !== "object" || Array.isArray(p) || p.mint !== mint) fail();
      if (typeof p.symbol !== "string" || !Number.isFinite(p.costUsd) || p.costUsd <= 0 || p.costUsd > CONFIG.tradeSizeUsd) fail();
      if (typeof p.tokenAmount !== "string" || !/^\d+$/.test(p.tokenAmount) || BigInt(p.tokenAmount) <= 0n) fail();
      if (!Number.isFinite(p.entryPrice) || p.entryPrice <= 0) fail();
      if (!Number.isFinite(p.unrealizedPnlUsd)) fail();
      if (typeof p.openedAt !== "string" || !Number.isFinite(Date.parse(p.openedAt))) fail();
      if (typeof p.entryOrderId !== "string" || !p.entryOrderId ||
          !state.processedOrderIds.includes(p.entryOrderId) ||
          openEntryOrderIds.has(p.entryOrderId) || reservedOrderIds.has(p.entryOrderId)) fail();
      openEntryOrderIds.add(p.entryOrderId);
      if (p.exitPending !== undefined &&
          (!p.exitPending || typeof p.exitPending !== "object" ||
           typeof p.exitPending.requestId !== "string" || !p.exitPending.requestId.trim() || p.exitPending.requestId.length > 256 || /[\u0000-\u001f\u007f]/.test(p.exitPending.requestId) ||
           typeof p.exitPending.createdAt !== "string" ||
           !Number.isFinite(Date.parse(p.exitPending.createdAt)) ||
           (p.exitPending.signature !== undefined &&
             (!isValidSolanaSignature(p.exitPending.signature) ||
              typeof p.exitPending.submittedAt !== "string" ||
              !Number.isFinite(Date.parse(p.exitPending.submittedAt)))) ||
           (p.exitPending.submittedAt !== undefined &&
             (typeof p.exitPending.submittedAt !== "string" ||
              !Number.isFinite(Date.parse(p.exitPending.submittedAt)))) ||
           (p.exitPending.lastValidBlockHeight !== undefined &&
             (!Number.isSafeInteger(p.exitPending.lastValidBlockHeight) || p.exitPending.lastValidBlockHeight < 0)) ||
           (p.exitPending.estimatedOutputUsd !== undefined &&
             (!Number.isFinite(p.exitPending.estimatedOutputUsd) || p.exitPending.estimatedOutputUsd <= 0)) ||
           (p.exitPending.expectedInputAmount !== undefined &&
             (typeof p.exitPending.expectedInputAmount !== "string" ||
              !/^\d+$/.test(p.exitPending.expectedInputAmount) ||
              BigInt(p.exitPending.expectedInputAmount) <= 0n ||
              BigInt(p.exitPending.expectedInputAmount) > BigInt(p.tokenAmount))))) fail();
      if (p.exitRetry !== undefined &&
          (!p.exitRetry || typeof p.exitRetry !== "object" || Array.isArray(p.exitRetry) ||
           !Number.isInteger(p.exitRetry.attemptCount) || p.exitRetry.attemptCount < 1 ||
           p.exitRetry.attemptCount > 3 ||
           typeof p.exitRetry.lastFailedAt !== "string" || !Number.isFinite(Date.parse(p.exitRetry.lastFailedAt)) ||
           (p.exitRetry.nextAttemptAt !== null &&
             (typeof p.exitRetry.nextAttemptAt !== "string" || !Number.isFinite(Date.parse(p.exitRetry.nextAttemptAt)))) ||
           (p.exitRetry.lastReason !== undefined && typeof p.exitRetry.lastReason !== "string"))) fail();
      if ((p.timeExitReferenceValueUsd !== undefined &&
           (!Number.isFinite(p.timeExitReferenceValueUsd) || p.timeExitReferenceValueUsd <= 0)) ||
          (p.timeExitReferenceAt !== undefined &&
           (typeof p.timeExitReferenceAt !== "string" || !Number.isFinite(Date.parse(p.timeExitReferenceAt)))) ||
          ((p.timeExitReferenceValueUsd === undefined) !== (p.timeExitReferenceAt === undefined))) fail();
      if (p.highWaterValueUsd === undefined) p.highWaterValueUsd = p.costUsd;
      if (!Number.isFinite(p.highWaterValueUsd) || p.highWaterValueUsd < p.costUsd) fail();
      if (p.maxDrawdownPercent === undefined) p.maxDrawdownPercent = 0;
      if (!Number.isFinite(p.maxDrawdownPercent) || p.maxDrawdownPercent < 0 || p.maxDrawdownPercent > 100) fail();
      if (p.lastMarkedAt !== undefined &&
          (typeof p.lastMarkedAt !== "string" || !Number.isFinite(Date.parse(p.lastMarkedAt)))) fail();
      if (p.learningPrediction !== undefined &&
          (!Number.isFinite(p.learningPrediction) || p.learningPrediction < -1 || p.learningPrediction > 1)) fail();
      if (p.learningConfidence !== undefined &&
          (!Number.isFinite(p.learningConfidence) || p.learningConfidence < 0 || p.learningConfidence > 1)) fail();
      if (p.entryStrategy !== undefined && normalizeEntryStrategy(p.entryStrategy) === null) fail();
    }
    return state;
  }

  async init() {
    return this.withLock(async () => {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("RISK_STATE_CORRUPT: persisted JSON is unreadable; refusing to reset or trade");
      }
      const needsLedgerMigration =
        Object.values(parsed.openPositions || {}).some(position =>
          position.highWaterValueUsd === undefined || position.maxDrawdownPercent === undefined
        ) ||
        parsed.trackedRealizedPnlUsd === undefined ||
        parsed.trackedRealizedPnlBaselineAt === undefined ||
        parsed.totalClosedTradeCount === undefined ||
        parsed.closedTrades === undefined ||
        parsed.externalClosureEvents === undefined ||
        parsed.manualReentryBlocks === undefined ||
        parsed.symbolReentryBlocks === undefined ||
        (Array.isArray(parsed.manualReentryBlocks) && parsed.manualReentryBlocks.some(block =>
          block && typeof block.closedAt === "string" &&
          Number.isFinite(Date.parse(block.closedAt)) &&
          Date.now() - Date.parse(block.closedAt) >= CONFIG.reentryCooldownMs
        ));
      this.state = this.validateState(parsed);
      if (needsLedgerMigration) await this.save();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = {
        version: 1,
        day: this.utcDay(),
        dailyRealizedPnlUsd: 0,
        trackedRealizedPnlUsd: 0,
        trackedRealizedPnlBaselineAt: new Date().toISOString(),
        totalClosedTradeCount: 0,
        closedTrades: [],
        partialCloseEvents: [],
        externalClosureEvents: [],
        manualReentryBlocks: [],
        symbolReentryBlocks: [],
        openPositions: {},
        pendingEntries: [],
        processedOrderIds: []
      };
      await this.save();
    }
    if (this.rollDay()) await this.save();
    return this.snapshot();
    });
  }

  rollDay() {
    const today = this.utcDay();
    if (this.state.day === today) return false;
    this.state.day = today;
    this.state.dailyRealizedPnlUsd = 0;
    return true;
  }

  async persistMutation(operation) {
    const previous = structuredClone(this.state);
    try {
      const result = operation();
      await this.save();
      return result;
    } catch (error) {
      this.state = previous;
      throw error;
    }
  }

  async persistDayRoll() {
    if (this.state.day !== this.utcDay()) {
      await this.persistMutation(() => this.rollDay());
    }
  }

  async save() {
    // Separate processes and manager instances must not share a temporary file.
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(this.state, null, 2), {
        flag: "wx",
        mode: 0o600
      });
      await fs.rename(temp, this.filePath);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  pruneProcessedOrderIds() {
    const recent = this.state.processedOrderIds.slice(-1000);
    const openEntryIds = Object.values(this.state.openPositions)
      .map(position => position.entryOrderId)
      .filter(Boolean);
    this.state.processedOrderIds = [...new Set([...recent, ...openEntryIds])];
  }

  markToMarketLossUsd() {
    const unrealized = Object.values(this.state.openPositions)
      .reduce((sum, p) => sum + Number(p.unrealizedPnlUsd || 0), 0);
    return Math.max(0, -(this.state.dailyRealizedPnlUsd + unrealized));
  }

  snapshot() {
    const positions = Object.values(this.state.openPositions);
    const pending = this.state.pendingEntries || [];
    const pendingEntriesByStatus = {
      reserved: pending.filter(entry => entry.status === "RESERVED").length,
      submissionUnknown: pending.filter(entry => entry.status === "SUBMISSION_UNKNOWN").length,
      submitted: pending.filter(entry => entry.status === "SUBMITTED").length
    };
    const pendingAges = pending.map(entry => {
      const createdAt = Date.parse(entry.createdAt);
      const now = Date.now();
      return Number.isFinite(createdAt) && createdAt <= now + 60_000
        ? Math.max(0, (now - createdAt) / 1000)
        : null;
    });
    const validPendingAges = pendingAges.filter(age => age !== null && Number.isFinite(age));
    const stalePendingEntryCount = pendingAges.filter(age => age === null || age > 600).length;
    const exposure = positions.reduce((sum, p) => sum + p.costUsd, 0) +
      pending.reduce((sum, entry) => sum + entry.costUsd, 0);
    const loss = this.markToMarketLossUsd();
    const unrealizedPnl = positions.reduce((sum, position) => sum + Number(position.unrealizedPnlUsd || 0), 0);
    const openCost = positions.reduce((sum, position) => sum + position.costUsd, 0);
    const now = Date.now();
    const markAges = positions.map(position => {
      const markTimestamp = Date.parse(position.lastMarkedAt || position.openedAt);
      return Number.isFinite(markTimestamp) && markTimestamp <= now + 60_000
        ? Math.max(0, (now - markTimestamp) / 1000)
        : null;
    });
    const validMarkAges = markAges.filter(age => age !== null && Number.isFinite(age));
    const staleMarkCount = markAges.filter(age => age === null || age > 600).length;
    const worstOpenDrawdown = positions.reduce((worst, position) =>
      Math.max(worst, Number(position.maxDrawdownPercent || 0)), 0);
    return {
      day: this.state.day,
      dailyRealizedPnlUsd: Number(this.state.dailyRealizedPnlUsd.toFixed(6)),
      trackedRealizedPnlUsd: Number(this.state.trackedRealizedPnlUsd.toFixed(6)),
      trackedRealizedPnlBaselineAt: this.state.trackedRealizedPnlBaselineAt,
      totalClosedTradeCount: this.state.totalClosedTradeCount,
      externallyClosedPositionCount: (this.state.externalClosureEvents || []).length,
      recentClosedTrades: this.state.closedTrades.slice(-20),
      manualReentryBlockCount: (this.state.manualReentryBlocks || []).length,
      reentryCooldownHours: CONFIG.reentryCooldownMs / (60 * 60 * 1000),
      openPositions: positions.length,
      pendingEntries: pending.length,
      pendingEntriesByStatus,
      pendingEntriesRequiringReconciliation: pendingEntriesByStatus.submissionUnknown + pendingEntriesByStatus.submitted,
      stalePendingEntryCount,
      oldestPendingEntryAgeSeconds: validPendingAges.length
        ? Math.round(Math.max(...validPendingAges)) : null,
      openCostUsd: Number(openCost.toFixed(6)),
      unrealizedPnlUsd: Number(unrealizedPnl.toFixed(6)),
      dailyRealizedPlusUnrealizedPnlUsd: Number((this.state.dailyRealizedPnlUsd + unrealizedPnl).toFixed(6)),
      staleMarkCount,
      oldestMarkAgeSeconds: validMarkAges.length ? Math.round(Math.max(...validMarkAges)) : null,
      worstOpenPositionDrawdownPercent: Number(worstOpenDrawdown.toFixed(3)),
      reservedExposureUsd: Number(pending.reduce((sum, entry) => sum + entry.costUsd, 0).toFixed(2)),
      exposureUsd: Number(exposure.toFixed(2)),
      dailyLossUsd: Number(loss.toFixed(2)),
      tradingHalted: loss >= CONFIG.maxDailyLossUsd,
      config: CONFIG
    };
  }

  async recordExternalZeroBalanceClose({ mint, walletAddress, observedAt = new Date().toISOString() }) {
    if (typeof mint !== "string" || !mint.trim() ||
        typeof walletAddress !== "string" || !walletAddress.trim() ||
        typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) {
      throw new Error("EXTERNAL_CLOSE_EVIDENCE_INVALID");
    }
    return this.withLock(async () => {
      const position = this.state.openPositions[mint];
      if (!position) return { closed: false, reason: "POSITION_NOT_OPEN" };
      // Never clear an exit whose transaction outcome is still being reconciled.
      if (position.exitPending) return { closed: false, reason: "EXIT_OUTCOME_UNRESOLVED" };
      const event = {
        mint,
        symbol: position.symbol || "UNKNOWN",
        walletAddress,
        tokenAmount: position.tokenAmount,
        costUsd: position.costUsd,
        entryOrderId: position.entryOrderId,
        detectedAt: observedAt,
        reason: "WALLET_CONFIRMED_ZERO_AFTER_EXTERNAL_OR_MANUAL_SALE",
        realizedPnlUsd: null,
        proceedsUsd: null
      };
      return this.persistMutation(() => {
        delete this.state.openPositions[mint];
        this.state.externalClosureEvents = [...(this.state.externalClosureEvents || []), event].slice(-1000);
        this.state.manualReentryBlocks = (this.state.manualReentryBlocks || [])
          .filter(block => block.mint !== mint);
        this.state.manualReentryBlocks.push({
          mint, symbol: event.symbol, closedAt: observedAt,
          reason: "EXTERNAL_SALE_RECONCILED"
        });
        return { closed: true, event, snapshot: this.snapshot() };
      });
    });
  }

  async getPositions() {
    return this.withLock(async () => {
      return Object.values(this.state.openPositions).map(position => ({
        ...position
      }));
    });
  }

  async getClosedTradesForLearning() {
    return this.withLock(async () => (this.state.closedTrades || []).map(trade => ({ ...trade })));
  }

  async canOpen({ mint, symbol, costUsd }) {
    return this.withLock(async () => {
      await this.persistDayRoll();
      return this.checkCanOpen({ mint, symbol, costUsd });
    });
  }

  async getPendingEntries() {
    return this.withLock(async () => (this.state.pendingEntries || []).map(entry => ({ ...entry })));
  }

  async reservePendingEntry({ mint, symbol, costUsd, intentId }) {
    return this.withLock(async () => {
      await this.persistDayRoll();
      if (typeof intentId !== "string" || !intentId.trim() || intentId.length > 256 || /[\u0000-\u001f\u007f]/.test(intentId)) throw new Error("PENDING_INTENT_ID_REQUIRED");
      const existing = (this.state.pendingEntries || []).find(entry => entry.intentId === intentId);
      if (existing) {
        if (existing.mint !== mint || existing.costUsd !== costUsd) throw new Error("PENDING_INTENT_ID_CONFLICT");
        return { ...existing, idempotent: true };
      }
      const check = this.checkCanOpen({ mint, symbol, costUsd });
      if (!check.ok) throw new Error(check.reason);
      const entry = { intentId, mint, symbol: symbol || "UNKNOWN", costUsd, status: "RESERVED", createdAt: new Date().toISOString() };
      return this.persistMutation(() => {
        this.state.pendingEntries.push(entry);
        return { ...entry, idempotent: false };
      });
    });
  }

  assertPendingOrderIdAvailable(intentId, orderId) {
    if (typeof orderId !== "string" || !orderId.trim() || orderId.length > 256 || /[\u0000-\u001f\u007f]/.test(orderId)) throw new Error("ORDER_ID_REQUIRED");
    if ((this.state.processedOrderIds || []).includes(orderId) ||
        (this.state.pendingEntries || []).some(entry =>
          entry.intentId !== intentId && entry.orderId === orderId
        )) {
      throw new Error("DUPLICATE_PENDING_ORDER_ID");
    }
  }

  async markPendingEntryUnknown(intentId, orderId = null, metadata = {}) {
    return this.withLock(async () => {
      const entry = (this.state.pendingEntries || []).find(item => item.intentId === intentId);
      if (!entry) throw new Error("PENDING_ENTRY_NOT_FOUND");
      if (entry.status === "SUBMITTED") throw new Error("PENDING_ENTRY_ALREADY_SUBMITTED");
      if (orderId !== null && orderId !== undefined && String(orderId).trim()) {
        this.assertPendingOrderIdAvailable(intentId, orderId);
        if (entry.orderId && entry.orderId !== orderId) throw new Error("PENDING_ORDER_ID_CONFLICT");
      } else if (orderId !== null && orderId !== undefined && typeof orderId !== "string") {
        throw new Error("ORDER_ID_REQUIRED");
      }
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
          (metadata.lastValidBlockHeight !== undefined &&
            (!Number.isSafeInteger(metadata.lastValidBlockHeight) || metadata.lastValidBlockHeight < 0))) {
        throw new Error("PENDING_ENTRY_METADATA_INVALID");
      }
      if (entry.lastValidBlockHeight !== undefined &&
          metadata.lastValidBlockHeight !== undefined &&
          entry.lastValidBlockHeight !== metadata.lastValidBlockHeight) {
        throw new Error("PENDING_BLOCK_HEIGHT_CONFLICT");
      }
      return this.persistMutation(() => {
        entry.status = "SUBMISSION_UNKNOWN";
        if (typeof orderId === "string" && orderId.trim()) entry.orderId = orderId;
        if (metadata.lastValidBlockHeight !== undefined) entry.lastValidBlockHeight = metadata.lastValidBlockHeight;
        return { ...entry };
      });
    });
  }

  async attachPendingEntryOrderId(intentId, orderId) {
    return this.withLock(async () => {
      if (typeof orderId !== "string" || !orderId.trim() || orderId.length > 256 || /[\u0000-\u001f\u007f]/.test(orderId)) throw new Error("ORDER_ID_REQUIRED");
      const entry = (this.state.pendingEntries || []).find(item => item.intentId === intentId);
      if (!entry) throw new Error("PENDING_ENTRY_NOT_FOUND");
      if (entry.status !== "SUBMISSION_UNKNOWN") throw new Error("PENDING_ENTRY_NOT_AMBIGUOUS");
      if (entry.orderId && entry.orderId !== orderId) throw new Error("PENDING_ORDER_ID_CONFLICT");
      this.assertPendingOrderIdAvailable(intentId, orderId);
      if (entry.orderId === orderId && entry.status === "SUBMITTED") {
        return { ...entry, idempotent: true };
      }
      const idempotent = entry.orderId === orderId;
      return this.persistMutation(() => {
        entry.orderId = orderId;
        entry.status = "SUBMITTED";
        return { ...entry, idempotent };
      });
    });
  }

  async markPendingEntrySubmitted(intentId, orderId) {
    return this.withLock(async () => {
      if (typeof orderId !== "string" || !orderId.trim() || orderId.length > 256 || /[\u0000-\u001f\u007f]/.test(orderId)) throw new Error("ORDER_ID_REQUIRED");
      const entry = (this.state.pendingEntries || []).find(item => item.intentId === intentId);
      if (!entry) throw new Error("PENDING_ENTRY_NOT_FOUND");
      if (entry.status === "SUBMITTED") {
        if (entry.orderId !== orderId) throw new Error("PENDING_ORDER_ID_CONFLICT");
        return { ...entry, idempotent: true };
      }
      if (entry.status === "SUBMISSION_UNKNOWN") {
        this.assertPendingOrderIdAvailable(intentId, orderId);
        throw new Error("UNKNOWN_SUBMISSION_REQUIRES_RECONCILIATION");
      }
      this.assertPendingOrderIdAvailable(intentId, orderId);
      return this.persistMutation(() => {
        entry.status = "SUBMITTED";
        entry.orderId = orderId;
        return { ...entry, idempotent: false };
      });
    });
  }

  async releasePendingEntry({ intentId, reconciliationStatus, orderId, reconciliationEvidence }) {
    return this.withLock(async () => {
      if (!["CONFIRMED_NO_ORDER", "CONFIRMED_TERMINAL_REFUND", "CONFIRMED_NO_SUBMISSION"].includes(reconciliationStatus)) {
        throw new Error("PENDING_ENTRY_RELEASE_REQUIRES_CONFIRMED_NO_ORDER_OR_REFUND");
      }
      const index = (this.state.pendingEntries || []).findIndex(item => item.intentId === intentId);
      if (index < 0) throw new Error("PENDING_ENTRY_NOT_FOUND");
      const pending = this.state.pendingEntries[index];
      if (pending.status === "SUBMITTED") {
        const evidence = reconciliationEvidence;
        const finalizedFailedTransaction = reconciliationStatus === "CONFIRMED_TERMINAL_REFUND" &&
          Boolean(orderId) && pending.orderId === orderId &&
          evidence?.type === "FINALIZED_FAILED_TRANSACTION_NO_FILL" &&
          evidence.commitment === "finalized" &&
          evidence.signature === pending.orderId &&
          evidence.walletSignerVerified === true &&
          evidence.transactionFailed === true &&
          evidence.matchingFillCount === 0;
        if (!finalizedFailedTransaction) {
          throw new Error("SUBMITTED_ORDER_REQUIRES_TERMINAL_REFUND_RECONCILIATION");
        }
      }
      if (pending.status === "SUBMISSION_UNKNOWN" &&
          reconciliationStatus === "CONFIRMED_NO_SUBMISSION") {
        const evidence = reconciliationEvidence;
        const completeHistory = evidence?.commitment === "confirmed" &&
          evidence.historyComplete === true &&
          evidence.transactionBodiesComplete === true &&
          evidence.matchingFillCount === 0 &&
          Number.isFinite(evidence.intentAgeMs) && evidence.intentAgeMs >= 0 &&
          Number.isSafeInteger(evidence.signaturesInspected) && evidence.signaturesInspected >= 0 &&
          Number.isSafeInteger(evidence.successfulTransactionsInspected) &&
          evidence.successfulTransactionsInspected >= 0;
        const signatureExpired = Boolean(pending.orderId) &&
          evidence?.type === "EXPIRED_SIGNATURE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
          evidence.signature === pending.orderId &&
          evidence.signatureStatus === "NOT_FOUND" &&
          Number.isSafeInteger(pending.lastValidBlockHeight) &&
          evidence.lastValidBlockHeight === pending.lastValidBlockHeight &&
          Number.isSafeInteger(evidence.observedBlockHeight) &&
          evidence.observedBlockHeight > pending.lastValidBlockHeight &&
          completeHistory;
        const blockhashExpired = !pending.orderId &&
          evidence?.type === "EXPIRED_BLOCKHASH_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
          Number.isSafeInteger(pending.lastValidBlockHeight) &&
          evidence.lastValidBlockHeight === pending.lastValidBlockHeight &&
          Number.isSafeInteger(evidence.observedBlockHeight) &&
          evidence.observedBlockHeight > pending.lastValidBlockHeight &&
          completeHistory;
        const legacyNoSignature = !pending.orderId &&
          evidence?.type === "COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
          Number.isFinite(evidence.graceMs) &&
          evidence.graceMs >= MIN_NO_SUBMISSION_GRACE_MS &&
          evidence.intentAgeMs >= evidence.graceMs &&
          completeHistory;
        const signedLegacyGrace = Boolean(pending.orderId) &&
          evidence?.type === "SIGNATURE_ABSENT_AFTER_LEGACY_GRACE_AND_COMPLETE_CONFIRMED_WALLET_HISTORY_NO_FILL" &&
          evidence.signature === pending.orderId &&
          evidence.signatureStatus === "NOT_FOUND" &&
          Number.isFinite(evidence.graceMs) && evidence.graceMs >= MIN_NO_SUBMISSION_GRACE_MS &&
          evidence.intentAgeMs >= evidence.graceMs &&
          completeHistory;
        const validEvidence = signatureExpired || blockhashExpired || legacyNoSignature || signedLegacyGrace;
        if (!validEvidence) throw new Error("UNKNOWN_SUBMISSION_REQUIRES_COMPLETE_EXPIRED_WALLET_HISTORY_PROOF");
      }
      if (pending.status === "SUBMISSION_UNKNOWN" &&
          !(reconciliationStatus === "CONFIRMED_NO_SUBMISSION" && reconciliationEvidence ||
            (reconciliationStatus === "CONFIRMED_TERMINAL_REFUND" &&
              orderId && pending.orderId === orderId &&
              reconciliationEvidence?.type === "FINALIZED_FAILED_TRANSACTION_NO_FILL" &&
              reconciliationEvidence.commitment === "finalized" &&
              reconciliationEvidence.signature === pending.orderId &&
              reconciliationEvidence.walletSignerVerified === true &&
              reconciliationEvidence.transactionFailed === true &&
              reconciliationEvidence.matchingFillCount === 0))) {
        throw new Error("UNKNOWN_SUBMISSION_REQUIRES_PROVEN_NO_ORDER_OR_REFUND");
      }
      return this.persistMutation(() => {
        const [removed] = this.state.pendingEntries.splice(index, 1);
        return { ...removed, released: true };
      });
    });
  }

  checkCanOpen({ mint, symbol, costUsd, ignorePendingIntentId }) {
    if (!mint || typeof mint !== "string" || !mint.trim()) {
      return { ok: false, reason: "INVALID_MINT" };
    }
    if (this.state.openPositions[mint]) return { ok: false, reason: "POSITION_ALREADY_OPEN" };
    const now = Date.now();
    if ((this.state.manualReentryBlocks || []).some(block =>
      block.mint === mint && now - Date.parse(block.closedAt) >= 0 &&
      now - Date.parse(block.closedAt) < CONFIG.reentryCooldownMs
    )) {
      return { ok: false, reason: "MANUAL_SALE_REENTRY_BLOCKED" };
    }
    // A ticker is not a token identity. Re-entry cooldowns are scoped to the
    // exact mint below; a different mint may legitimately reuse the same symbol.
    const recentClose = (this.state.closedTrades || []).find(trade => {
      const ageMs = now - Date.parse(trade.closedAt);
      return trade.mint === mint && trade.reentryAllowed !== true &&
        ageMs >= 0 && ageMs < CONFIG.reentryCooldownMs;
    });
    if (recentClose) return { ok: false, reason: "RECENTLY_CLOSED_MINT_COOLDOWN" };
    const stalePosition = Object.values(this.state.openPositions).some(position => {
      const markTimestamp = Date.parse(position.lastMarkedAt || position.openedAt);
      return !Number.isFinite(markTimestamp) ||
        markTimestamp > now + 60_000 ||
        now - markTimestamp > 600_000;
    });
    if (stalePosition) return { ok: false, reason: "STALE_POSITION_MARKS" };
    const pending = (this.state.pendingEntries || []).filter(entry => entry.intentId !== ignorePendingIntentId);
    if (pending.some(entry => entry.mint === mint)) {
      return { ok: false, reason: "ENTRY_ALREADY_PENDING" };
    }
    if (pending.some(entry =>
      entry.status === "SUBMISSION_UNKNOWN" || entry.status === "SUBMITTED"
    )) return { ok: false, reason: "PENDING_ORDER_RECONCILIATION_REQUIRED" };
    if (this.markToMarketLossUsd() >= CONFIG.maxDailyLossUsd) {
      return { ok: false, reason: "DAILY_LOSS_LIMIT" };
    }
    if (Object.keys(this.state.openPositions).length + pending.length >= CONFIG.maxOpenPositions) {
      return { ok: false, reason: "MAX_OPEN_POSITIONS" };
    }
    if (!Number.isFinite(costUsd) || costUsd <= 0 || costUsd > CONFIG.tradeSizeUsd + 0.000001) {
      return { ok: false, reason: "TRADE_SIZE_MUST_NOT_EXCEED_20_USD" };
    }
    const exposure = Object.values(this.state.openPositions).reduce((sum, p) => sum + p.costUsd, 0) +
      pending.reduce((sum, entry) => sum + entry.costUsd, 0);
    if (exposure + costUsd > CONFIG.maxPositionExposureUsd) {
      return { ok: false, reason: "MAX_EXPOSURE" };
    }
    return { ok: true };
  }

  async recordOpen({ mint, symbol, costUsd, tokenAmount, entryPrice, orderId, intentId, learningFeatures, learningPrediction, learningConfidence, entryStrategy }) {
    return this.withLock(async () => {
      await this.persistDayRoll();
      const pending = intentId ? (this.state.pendingEntries || []).find(entry => entry.intentId === intentId) : null;
      if (intentId && (!pending || pending.mint !== mint || costUsd > pending.costUsd + 0.000001)) {
        throw new Error("PENDING_ENTRY_POSITION_MISMATCH");
      }
      const check = this.checkCanOpen({ mint, symbol, costUsd, ignorePendingIntentId: intentId });
      if (!check.ok) throw new Error(check.reason);
      if (typeof orderId !== "string" || !orderId.trim() || orderId.length > 256 || /[\u0000-\u001f\u007f]/.test(orderId) || this.state.processedOrderIds.includes(orderId)) {
        throw new Error("MISSING_OR_DUPLICATE_ORDER_ID");
      }
      let amount;
      try {
        amount = BigInt(String(tokenAmount));
      } catch {
        throw new Error("INVALID_TOKEN_AMOUNT");
      }
      if (amount <= 0n) throw new Error("INVALID_TOKEN_AMOUNT");
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
        throw new Error("INVALID_POSITION_AMOUNT_OR_PRICE");
      }

      return this.persistMutation(() => {
        this.state.processedOrderIds.push(orderId);
        this.pruneProcessedOrderIds();
        this.state.openPositions[mint] = {
          mint, symbol: symbol || "UNKNOWN", costUsd,
          tokenAmount: String(tokenAmount), entryPrice, unrealizedPnlUsd: 0,
          highWaterValueUsd: costUsd, maxDrawdownPercent: 0,
          openedAt: new Date().toISOString(), entryOrderId: orderId,
          ...(learningFeatures && typeof learningFeatures === "object" ? { learningFeatures } : {}),
          ...(Number.isFinite(learningPrediction) && learningPrediction >= -1 && learningPrediction <= 1
            ? { learningPrediction } : {}),
          ...(Number.isFinite(learningConfidence) && learningConfidence >= 0 && learningConfidence <= 1
            ? { learningConfidence } : {}),
          ...(normalizeEntryStrategy(entryStrategy) ? { entryStrategy: normalizeEntryStrategy(entryStrategy) } : {})
        };
        if (intentId) this.state.pendingEntries = this.state.pendingEntries.filter(entry => entry.intentId !== intentId);
        return this.snapshot();
      });
    });
  }

  async updateMark(mint, currentValueUsd, timeExitReference = null) {
    return this.withLock(async () => {
      const p = this.state.openPositions[mint];
      if (!p || !Number.isFinite(currentValueUsd) || currentValueUsd < 0) {
        throw new Error("POSITION_NOT_FOUND_OR_INVALID_MARK");
      }
      // Validate every supplied field before mutating the in-memory ledger.
      // A rejected update must not leave unsaved P&L or drawdown changes behind.
      if (timeExitReference !== null &&
          (!timeExitReference || !Number.isFinite(timeExitReference.valueUsd) ||
           timeExitReference.valueUsd <= 0 ||
           typeof timeExitReference.at !== "string" ||
           !Number.isFinite(Date.parse(timeExitReference.at)))) {
        throw new Error("TIME_EXIT_REFERENCE_INVALID");
      }
      return this.persistMutation(() => {
        p.unrealizedPnlUsd = currentValueUsd - p.costUsd;
        // These are executable quote marks, not realized proceeds. Preserve
        // the best confirmed quote so trailing protection never relies on a
        // candle/spot-price estimate.
        p.lastExecutableSellValueUsd = currentValueUsd;
        p.lastExecutableSellQuoteAt = new Date().toISOString();
        p.highestExecutableSellValueUsd = Math.max(
          Number(p.highestExecutableSellValueUsd || p.costUsd), currentValueUsd
        );
        p.highWaterValueUsd = Math.max(Number(p.highWaterValueUsd || p.costUsd), currentValueUsd);
        const drawdownPercent = p.highWaterValueUsd > 0
          ? Math.max(0, (p.highWaterValueUsd - currentValueUsd) / p.highWaterValueUsd * 100)
          : 0;
        p.maxDrawdownPercent = Math.max(Number(p.maxDrawdownPercent || 0), drawdownPercent);
        p.lastMarkedAt = new Date().toISOString();
        if (timeExitReference !== null) {
          p.timeExitReferenceValueUsd = timeExitReference.valueUsd;
          p.timeExitReferenceAt = timeExitReference.at;
        }
        return this.snapshot();
      });
    });
  }

  async markExitPending(mint, requestId, metadata = {}) {
    return this.withLock(async () => {
      const position = this.state.openPositions[mint];
      if (!position) throw new Error("POSITION_NOT_FOUND");
      if (typeof requestId !== "string" || !requestId.trim()) throw new Error("EXIT_REQUEST_ID_REQUIRED");
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
          metadata.expectedInputAmount === undefined ||
          (metadata.lastValidBlockHeight !== undefined &&
            (!Number.isSafeInteger(metadata.lastValidBlockHeight) || metadata.lastValidBlockHeight < 0)) ||
          (metadata.estimatedOutputUsd !== undefined &&
            (!Number.isFinite(metadata.estimatedOutputUsd) || metadata.estimatedOutputUsd <= 0)) ||
          (metadata.expectedInputAmount !== undefined &&
            (typeof metadata.expectedInputAmount !== "string" ||
             !/^\d+$/.test(metadata.expectedInputAmount) ||
             BigInt(metadata.expectedInputAmount) <= 0n ||
             BigInt(metadata.expectedInputAmount) > BigInt(position.tokenAmount)))) {
        throw new Error("EXIT_PENDING_METADATA_INVALID");
      }
      if (position.exitPending) {
        if (position.exitPending.requestId !== requestId) throw new Error("EXIT_ALREADY_PENDING");
        for (const key of ["lastValidBlockHeight", "estimatedOutputUsd", "expectedInputAmount"]) {
          if (metadata[key] !== undefined && position.exitPending[key] !== metadata[key]) {
            throw new Error("EXIT_PENDING_METADATA_CONFLICT");
          }
        }
        return { ...position.exitPending, idempotent: true };
      }
      return this.persistMutation(() => {
        position.exitPending = {
          requestId,
          createdAt: new Date().toISOString(),
          ...(metadata.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: metadata.lastValidBlockHeight } : {}),
          ...(metadata.estimatedOutputUsd !== undefined ? { estimatedOutputUsd: metadata.estimatedOutputUsd } : {}),
          ...(metadata.expectedInputAmount !== undefined ? { expectedInputAmount: metadata.expectedInputAmount } : {})
        };
        return { ...position.exitPending, idempotent: false };
      });
    });
  }

  async recordExitSubmissionSignature(mint, requestId, signature) {
    return this.withLock(async () => {
      const position = this.state.openPositions[mint];
      if (!position || !position.exitPending) throw new Error("EXIT_NOT_PENDING");
      if (position.exitPending.requestId !== requestId) throw new Error("EXIT_REQUEST_ID_MISMATCH");
      if (!isValidSolanaSignature(signature)) {
        throw new Error("EXIT_SIGNATURE_INVALID");
      }
      if (position.exitPending.signature !== undefined &&
          position.exitPending.signature !== signature) {
        throw new Error("EXIT_SIGNATURE_CONFLICT");
      }
      if (position.exitPending.signature === signature) {
        return { recorded: true, idempotent: true };
      }
      return this.persistMutation(() => {
        position.exitPending.signature = signature;
        position.exitPending.submittedAt = new Date().toISOString();
        return { recorded: true, idempotent: false };
      });
    });
  }

  async clearExitPending(mint, requestId, expectedTokenAmount) {
    return this.withLock(async () => {
      const position = this.state.openPositions[mint];
      if (!position || !position.exitPending) throw new Error("EXIT_NOT_PENDING");
      if (position.exitPending.requestId !== requestId) throw new Error("EXIT_REQUEST_ID_MISMATCH");
      if (expectedTokenAmount !== undefined &&
          (typeof expectedTokenAmount !== "string" || !/^\d+$/.test(expectedTokenAmount) ||
           BigInt(expectedTokenAmount) <= 0n)) {
        throw new Error("EXIT_EXPECTED_TOKEN_AMOUNT_INVALID");
      }
      // A wallet read happens outside the ledger lock. Recheck the ledger's
      // token amount under the lock so a stale monitor snapshot cannot release
      // an exit reservation after another process changed the position.
      if (expectedTokenAmount !== undefined &&
          (position.tokenAmount !== expectedTokenAmount ||
           position.exitPending.expectedInputAmount !== expectedTokenAmount)) {
        throw new Error("EXIT_POSITION_BALANCE_CHANGED");
      }
      return this.persistMutation(() => {
        delete position.exitPending;
        return { cleared: true };
      });
    });
  }

  async recordExitFailure({ mint, requestId, reason, nowMs = Date.now(), expectedTokenAmount }) {
    return this.withLock(async () => {
      const position = this.state.openPositions[mint];
      if (!position || !position.exitPending || position.exitPending.requestId !== requestId) {
        throw new Error("EXIT_FAILURE_RESERVATION_MISMATCH");
      }
      if (typeof expectedTokenAmount !== "string" || !/^\d+$/.test(expectedTokenAmount) ||
          BigInt(expectedTokenAmount) <= 0n) {
        throw new Error("EXIT_EXPECTED_TOKEN_AMOUNT_INVALID");
      }
      if (position.tokenAmount !== expectedTokenAmount ||
          position.exitPending.expectedInputAmount !== expectedTokenAmount) {
        throw new Error("EXIT_POSITION_BALANCE_CHANGED");
      }
      if (!Number.isFinite(nowMs) || nowMs < 0 ||
          (reason !== undefined && typeof reason !== "string")) {
        throw new Error("EXIT_FAILURE_METADATA_INVALID");
      }
      return this.persistMutation(() => {
        const previousAttempts = Number.isInteger(position.exitRetry?.attemptCount)
          ? position.exitRetry.attemptCount : 0;
        const attemptCount = Math.min(3, previousAttempts + 1);
        const delayMs = [5, 15, 30][attemptCount - 1] * 60 * 1000;
        const nextAttemptAt = attemptCount >= 3 ? null : new Date(nowMs + delayMs).toISOString();
        position.exitRetry = {
          attemptCount,
          lastFailedAt: new Date(nowMs).toISOString(),
          nextAttemptAt,
          ...(typeof reason === "string" && reason.trim()
            ? { lastReason: reason.trim().slice(0, 180) } : {})
        };
        delete position.exitPending;
        return { ...position.exitRetry, exhausted: attemptCount >= 3 };
      });
    });
  }

  async clearManualReentryBlock(mint) {
    return this.withLock(async () => {
      if (typeof mint !== "string" || !mint.trim()) throw new Error("INVALID_MINT");
      const existing = (this.state.manualReentryBlocks || []).find(block => block.mint === mint);
      if (!existing) return { cleared: false, reason: "MANUAL_REENTRY_BLOCK_NOT_FOUND" };
      return this.persistMutation(() => {
        this.state.manualReentryBlocks = this.state.manualReentryBlocks.filter(block => block.mint !== mint);
        this.state.symbolReentryBlocks = (this.state.symbolReentryBlocks || [])
          .filter(block => block.symbol !== String(existing.symbol || "").trim().toUpperCase());
        // An explicit operator clearance overrides the ordinary cooldown too.
        for (const trade of this.state.closedTrades) {
          if (trade.mint === mint || trade.symbol === existing.symbol) trade.reentryAllowed = true;
        }
        return { cleared: true, mint };
      });
    });
  }


  async recordPartialClose({ mint, proceedsUsd, soldTokenAmount, orderId, exitRequestId, expectedTokenAmount }) {
    return this.withLock(async () => {
      await this.persistDayRoll();
      const p = this.state.openPositions[mint];
      if (!p) throw new Error("POSITION_NOT_FOUND");
      if (!p.exitPending || p.exitPending.requestId !== exitRequestId ||
          typeof exitRequestId !== "string") throw new Error("CONFIRMED_EXIT_RESERVATION_REQUIRED");
      if (typeof expectedTokenAmount !== "string" || !/^\d+$/.test(expectedTokenAmount) ||
          BigInt(expectedTokenAmount) <= 0n) {
        throw new Error("EXIT_EXPECTED_TOKEN_AMOUNT_INVALID");
      }
      if (p.tokenAmount !== expectedTokenAmount) {
        throw new Error("EXIT_POSITION_BALANCE_CHANGED");
      }
      if (!orderId || this.state.processedOrderIds.includes(orderId)) throw new Error("MISSING_OR_DUPLICATE_ORDER_ID");
      if (!Number.isFinite(proceedsUsd) || proceedsUsd < 0) throw new Error("INVALID_PROCEEDS");
      if (typeof soldTokenAmount !== "string" || !/^\d+$/.test(soldTokenAmount) ||
          BigInt(soldTokenAmount) <= 0n || BigInt(soldTokenAmount) >= BigInt(p.tokenAmount) ||
          p.exitPending.expectedInputAmount !== soldTokenAmount ||
          expectedTokenAmount !== p.tokenAmount) {
        throw new Error("PARTIAL_FILL_AMOUNT_MISMATCH");
      }
      return this.persistMutation(() => {
        const totalRaw = BigInt(p.tokenAmount);
        const soldRaw = BigInt(soldTokenAmount);
        const remainingRaw = totalRaw - soldRaw;
        const totalCostMicros = BigInt(Math.round(p.costUsd * 1_000_000));
        const allocatedCostUsd = Number(totalCostMicros * soldRaw / totalRaw) / 1_000_000;
        const remainingCostUsd = p.costUsd - allocatedCostUsd;
        const realizedPnlUsd = proceedsUsd - allocatedCostUsd;
        const closedAt = new Date().toISOString();
        this.state.processedOrderIds.push(orderId);
        this.state.dailyRealizedPnlUsd += realizedPnlUsd;
        this.state.trackedRealizedPnlUsd += realizedPnlUsd;
        const autopsy = buildTradeAutopsy({
          costUsd: allocatedCostUsd, proceedsUsd, openedAt: p.openedAt, closedAt,
          partial: true, learningPrediction: p.learningPrediction,
          learningConfidence: p.learningConfidence
        });
        this.state.partialCloseEvents.push({
          mint, symbol: p.symbol || "UNKNOWN", costUsd: allocatedCostUsd,
          proceedsUsd, realizedPnlUsd, soldTokenAmount, remainingTokenAmount: remainingRaw.toString(),
          entryOrderId: p.entryOrderId, orderId, openedAt: p.openedAt, closedAt, autopsy
        });
        if (this.state.partialCloseEvents.length > 1000) {
          this.state.partialCloseEvents = this.state.partialCloseEvents.slice(-1000);
        }
        p.tokenAmount = remainingRaw.toString();
        p.costUsd = remainingCostUsd;
        p.unrealizedPnlUsd = 0;
        p.highWaterValueUsd = remainingCostUsd;
        p.highestExecutableSellValueUsd = remainingCostUsd;
        p.maxDrawdownPercent = 0;
        delete p.lastExecutableSellValueUsd;
        delete p.lastExecutableSellQuoteAt;
        delete p.lastMarkedAt;
        delete p.timeExitReferenceValueUsd;
        delete p.timeExitReferenceAt;
        delete p.exitPending;
        delete p.exitRetry;
        this.pruneProcessedOrderIds();
        return { partial: true, remainingTokenAmount: p.tokenAmount,
          remainingCostUsd: p.costUsd, realizedPnlUsd, autopsy };
      });
    });
  }

  async recordClose({ mint, proceedsUsd, orderId, exitRequestId, expectedTokenAmount }) {
    return this.withLock(async () => {
      await this.persistDayRoll();
      const p = this.state.openPositions[mint];
      if (!p) throw new Error("POSITION_NOT_FOUND");
      if (!p.exitPending || typeof exitRequestId !== "string" ||
          p.exitPending.requestId !== exitRequestId) {
        throw new Error("CONFIRMED_EXIT_RESERVATION_REQUIRED");
      }
      if (typeof expectedTokenAmount !== "string" || !/^\d+$/.test(expectedTokenAmount) ||
          BigInt(expectedTokenAmount) <= 0n) {
        throw new Error("EXIT_EXPECTED_TOKEN_AMOUNT_INVALID");
      }
      if (p.tokenAmount !== expectedTokenAmount ||
          p.exitPending.expectedInputAmount !== expectedTokenAmount) {
        throw new Error("EXIT_POSITION_BALANCE_CHANGED");
      }
      if (!orderId || this.state.processedOrderIds.includes(orderId)) {
        throw new Error("MISSING_OR_DUPLICATE_ORDER_ID");
      }
      if (!Number.isFinite(proceedsUsd) || proceedsUsd < 0) {
        throw new Error("INVALID_PROCEEDS");
      }
      return this.persistMutation(() => {
        this.state.processedOrderIds.push(orderId);
        const realizedPnlUsd = proceedsUsd - p.costUsd;
        const closedAt = new Date().toISOString();
        if (typeof p.symbol === "string" && p.symbol.trim()) {
          const symbol = p.symbol.trim().toUpperCase();
          this.state.symbolReentryBlocks = (this.state.symbolReentryBlocks || [])
            .filter(block => block.symbol !== symbol);
          this.state.symbolReentryBlocks.push({ symbol, mint, closedAt, reason: "RECENT_CLOSED_SYMBOL_COOLDOWN" });
        }
        this.state.dailyRealizedPnlUsd += realizedPnlUsd;
        this.state.trackedRealizedPnlUsd += realizedPnlUsd;
        this.state.totalClosedTradeCount += 1;
        this.state.closedTrades.push({
          mint,
          symbol: p.symbol || "UNKNOWN",
          costUsd: p.costUsd,
          proceedsUsd,
          realizedPnlUsd,
          entryOrderId: p.entryOrderId,
          orderId,
          openedAt: p.openedAt,
          closedAt,
          ...(p.learningFeatures ? { learningFeatures: p.learningFeatures } : {}),
          ...(Number.isFinite(p.learningPrediction) ? { learningPrediction: p.learningPrediction } : {}),
          ...(Number.isFinite(p.learningConfidence) ? { learningConfidence: p.learningConfidence } : {}),
          ...(normalizeEntryStrategy(p.entryStrategy) ? { entryStrategy: p.entryStrategy } : {})
        });
        // Keep a bounded audit trail; aggregate totals/count remain cumulative.
        if (this.state.closedTrades.length > 1000) {
          this.state.closedTrades = this.state.closedTrades.slice(-1000);
        }
        delete this.state.openPositions[mint];
        this.pruneProcessedOrderIds();
        return this.snapshot();
      });
    });
  }
}

module.exports = { RiskManager, CONFIG };
