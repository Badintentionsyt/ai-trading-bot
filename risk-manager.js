"use strict";

// Predator X risk ledger. This module manages durable risk state only;
// it does not sign transactions or execute swaps.

const fs = require("node:fs/promises");
const path = require("node:path");

const CONFIG = Object.freeze({
  tradeSizeUsd: 20,
  maxOpenPositions: 5,
  maxPositionExposureUsd: 100,
  maxDailyLossUsd: 50
});

class RiskManager {
  constructor(filePath = path.join(process.cwd(), "data", "risk-state.json")) {
    this.filePath = filePath;
    this.state = null;
  }

  utcDay() {
    return new Date().toISOString().slice(0, 10);
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      this.state = JSON.parse(await fs.readFile(this.filePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = {
        version: 1,
        day: this.utcDay(),
        dailyRealizedPnlUsd: 0,
        openPositions: {},
        processedOrderIds: []
      };
      await this.save();
    }
    this.rollDay();
    return this.snapshot();
  }

  rollDay() {
    const today = this.utcDay();
    if (this.state.day !== today) {
      this.state.day = today;
      this.state.dailyRealizedPnlUsd = 0;
    }
  }

  async save() {
    const temp = this.filePath + ".tmp";
    await fs.writeFile(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temp, this.filePath);
  }

  markToMarketLossUsd() {
    const unrealized = Object.values(this.state.openPositions)
      .reduce((sum, p) => sum + Number(p.unrealizedPnlUsd || 0), 0);
    return Math.max(0, -(this.state.dailyRealizedPnlUsd + unrealized));
  }

  snapshot() {
    const positions = Object.values(this.state.openPositions);
    const exposure = positions.reduce((sum, p) => sum + p.costUsd, 0);
    return {
      day: this.state.day,
      openPositions: positions.length,
      exposureUsd: Number(exposure.toFixed(2)),
      dailyLossUsd: Number(this.markToMarketLossUsd().toFixed(2)),
      tradingHalted: this.markToMarketLossUsd() >= CONFIG.maxDailyLossUsd,
      config: CONFIG
    };
  }

  async canOpen({ mint, costUsd }) {
    this.rollDay();
    if (!mint || typeof mint !== "string") return { ok: false, reason: "INVALID_MINT" };
    if (this.state.openPositions[mint]) return { ok: false, reason: "POSITION_ALREADY_OPEN" };
    if (this.markToMarketLossUsd() >= CONFIG.maxDailyLossUsd) return { ok: false, reason: "DAILY_LOSS_LIMIT" };
    if (Object.keys(this.state.openPositions).length >= CONFIG.maxOpenPositions) return { ok: false, reason: "MAX_OPEN_POSITIONS" };
    if (!Number.isFinite(costUsd) || Math.abs(costUsd - CONFIG.tradeSizeUsd) > 0.01) return { ok: false, reason: "TRADE_SIZE_MUST_BE_20_USD" };
    const exposure = Object.values(this.state.openPositions).reduce((sum, p) => sum + p.costUsd, 0);
    if (exposure + costUsd > CONFIG.maxPositionExposureUsd) return { ok: false, reason: "MAX_EXPOSURE" };
    return { ok: true };
  }

  async recordOpen({ mint, symbol, costUsd, tokenAmount, entryPrice, orderId }) {
    const check = await this.canOpen({ mint, costUsd });
    if (!check.ok) throw new Error(check.reason);
    if (!orderId || this.state.processedOrderIds.includes(orderId)) throw new Error("MISSING_OR_DUPLICATE_ORDER_ID");
    this.state.processedOrderIds.push(orderId);
    this.state.processedOrderIds = this.state.processedOrderIds.slice(-1000);
    this.state.openPositions[mint] = {
      mint, symbol: symbol || "UNKNOWN", costUsd,
      tokenAmount, entryPrice, unrealizedPnlUsd: 0,
      openedAt: new Date().toISOString(), entryOrderId: orderId
    };
    await this.save();
    return this.snapshot();
  }

  async updateMark(mint, currentValueUsd) {
    const p = this.state.openPositions[mint];
    if (!p || !Number.isFinite(currentValueUsd)) throw new Error("POSITION_NOT_FOUND_OR_INVALID_MARK");
    p.unrealizedPnlUsd = currentValueUsd - p.costUsd;
    p.lastMarkedAt = new Date().toISOString();
    await this.save();
    return this.snapshot();
  }

  async recordClose({ mint, proceedsUsd, orderId }) {
    const p = this.state.openPositions[mint];
    if (!p) throw new Error("POSITION_NOT_FOUND");
    if (!orderId || this.state.processedOrderIds.includes(orderId)) throw new Error("MISSING_OR_DUPLICATE_ORDER_ID");
    if (!Number.isFinite(proceedsUsd) || proceedsUsd < 0) throw new Error("INVALID_PROCEEDS");
    this.state.processedOrderIds.push(orderId);
    this.state.processedOrderIds = this.state.processedOrderIds.slice(-1000);
    this.state.dailyRealizedPnlUsd += proceedsUsd - p.costUsd;
    delete this.state.openPositions[mint];
    await this.save();
    return this.snapshot();
  }
}

module.exports = { RiskManager, CONFIG };
