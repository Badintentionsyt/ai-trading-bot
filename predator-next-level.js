"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const logScore = (value, floor, ceiling, points) => value > 0
  ? clamp(Math.log10(Math.max(1, value) / floor) / Math.log10(ceiling / floor), 0, 1) * points
  : 0;

/**
 * Explainable 0-100 score. This is report/ranking research only; it is not
 * an eligibility decision and must never replace scanner, risk, or quote gates.
 */
function scoreTradeQuality(token = {}, { marketRegime = {}, minimumCoverage = 0.5 } = {}) {
  const components = [];
  const add = (name, value, weight) => {
    if (Number.isFinite(value)) components.push({ name, score: clamp(value, 0, 1) * weight, weight });
  };
  const liquidity = finite(token.liquidity);
  if (liquidity !== null) add("liquidity", logScore(liquidity, 10_000, 1_000_000, 1) , 15);
  const volume = finite(token.volume24h);
  if (volume !== null) add("volume", logScore(volume, 100_000, 50_000_000, 1), 10);
  const buy24 = finite(token.buyRatio24h);
  const buy1h = finite(token.activity?.oneHour?.buyRatio);
  const buy6h = finite(token.activity?.sixHours?.buyRatio);
  if (buy24 !== null && buy1h !== null && buy6h !== null) {
    const pressure = (clamp((buy24 - 0.35) / 0.35, 0, 1) +
      clamp((buy1h - 0.35) / 0.35, 0, 1) +
      clamp((buy6h - 0.35) / 0.35, 0, 1)) / 3;
    add("buyPressure", pressure, 15);
  }
  const m5 = finite(token.priceChanges?.fiveMinutes);
  const h1 = finite(token.priceChanges?.oneHour);
  const h6 = finite(token.priceChanges?.sixHours);
  if (m5 !== null && h1 !== null && h6 !== null) {
    const aligned = [m5, h1, h6].filter(value => value >= 0).length / 3;
    const moderate = [m5, h1, h6].reduce((sum, value) =>
      sum + (value > 80 ? 0 : value > 0 ? 1 : 0.35), 0) / 3;
    add("momentumAlignment", aligned * 0.65 + moderate * 0.35, 15);
  }
  const acceleration = token.marketAcceleration || {};
  const accelerationValues = [finite(acceleration.volumeGrowthPercent),
    finite(acceleration.transactionGrowthPercent), finite(acceleration.liquidityGrowthPercent)];
  if (accelerationValues.every(value => value !== null)) {
    add("marketAcceleration", accelerationValues.reduce((sum, value) =>
      sum + clamp((value + 25) / 75, 0, 1), 0) / 3, 15);
  }
  const pairQuality = finite(token.pairQuality);
  if (pairQuality !== null) add("pairQuality", pairQuality / 100, 10);
  const prediction = finite(token.learningPrediction);
  const confidence = finite(token.learningConfidence);
  if (prediction !== null && confidence !== null) {
    add("modelSignal", (clamp((prediction + 1) / 2, 0, 1) * 0.6 +
      clamp(confidence, 0, 1) * 0.4), 10);
  }
  if (typeof marketRegime.status === "string" &&
      ["CONSTRUCTIVE", "MIXED", "RISK_OFF"].includes(marketRegime.status)) {
    add("marketRegime", marketRegime.status === "CONSTRUCTIVE" ? 1 :
      marketRegime.status === "MIXED" ? 0.5 : 0, 10);
  }
  const availableWeight = components.reduce((sum, item) => sum + item.weight, 0);
  const coveragePercent = Math.round(availableWeight);
  if (availableWeight < 100 * minimumCoverage) {
    return { status: "INSUFFICIENT_EVIDENCE", score: null, coveragePercent,
      components: components.map(item => ({ name: item.name, score: Number(item.score.toFixed(2)), weight: item.weight })),
      policy: "ADVISORY_ONLY_NO_ENTRY_GATE_OR_POSITION_SIZE_EFFECT" };
  }
  const raw = components.reduce((sum, item) => sum + item.score, 0) / availableWeight * 100;
  return { status: "SCORED", score: Number(clamp(raw, 0, 100).toFixed(1)), coveragePercent,
    components: components.map(item => ({ name: item.name, score: Number(item.score.toFixed(2)), weight: item.weight })),
    policy: "ADVISORY_ONLY_NO_ENTRY_GATE_OR_POSITION_SIZE_EFFECT" };
}

/** Only verified closed ledger rows with a real order ID contribute. */
function attributeClosedTrades(trades = [], minimumSamples = 20) {
  if (!Array.isArray(trades) || !Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error("PROFIT_ATTRIBUTION_INPUT_INVALID");
  }
  const valid = trades.filter(trade => trade && typeof trade.orderId === "string" &&
    trade.orderId.trim() && finite(trade.costUsd) !== null && trade.costUsd > 0 &&
    finite(trade.realizedPnlUsd) !== null);
  const dimensions = ["entryStrategy", "volumeTier", "entryRegime", "exitReason"];
  const output = {};
  for (const dimension of dimensions) {
    const groups = new Map();
    for (const trade of valid) {
      const key = typeof trade[dimension] === "string" && trade[dimension].trim()
        ? trade[dimension].trim().slice(0, 48) : "UNCLASSIFIED";
      const rows = groups.get(key) || [];
      rows.push(trade);
      groups.set(key, rows);
    }
    output[dimension] = [...groups].map(([label, rows]) => {
      const pnl = rows.reduce((sum, trade) => sum + trade.realizedPnlUsd, 0);
      const returns = rows.map(trade => trade.realizedPnlUsd / trade.costUsd * 100);
      const wins = rows.filter(trade => trade.realizedPnlUsd > 0).length;
      return { label, sampleCount: rows.length, wins, losses: rows.length - wins,
        realizedPnlUsd: Number(pnl.toFixed(6)),
        winRate: Number((wins / rows.length).toFixed(4)),
        expectancyPercent: Number((returns.reduce((sum, value) => sum + value, 0) / rows.length).toFixed(4)),
        validated: rows.length >= minimumSamples };
    }).sort((a, b) => b.sampleCount - a.sampleCount || b.realizedPnlUsd - a.realizedPnlUsd);
  }
  return { status: valid.length ? "ATTRIBUTED" : "WAITING_FOR_CONFIRMED_CLOSED_TRADES",
    verifiedClosedTradeCount: valid.length, minimumSamples, dimensions: output,
    policy: "CONFIRMED_CLOSED_LEDGER_TRADES_ONLY; ATTRIBUTION_IS_DESCRIPTIVE_NOT_CAUSAL" };
}

/** Finds short-window same-mint coordinated activity from explicit owner events. */
function analyzeCoordinatedWalletActivity(events = [], { windowMs = 30_000, minimumWallets = 3 } = {}) {
  if (!Array.isArray(events) || !Number.isFinite(windowMs) || windowMs < 1 ||
      !Number.isInteger(minimumWallets) || minimumWallets < 2) {
    throw new Error("COORDINATED_WALLET_INPUT_INVALID");
  }
  const usable = events.filter(event => typeof event?.owner === "string" &&
    typeof event?.mint === "string" && ["BUY", "SELL"].includes(event.side) &&
    finite(event.timestamp) !== null && finite(event.deltaUi) !== null &&
    event.deltaUi !== 0);
  const buckets = new Map();
  for (const event of usable) {
    const key = event.mint + ":" + event.side;
    const rows = buckets.get(key) || [];
    rows.push(event);
    buckets.set(key, rows);
  }
  const clusters = [];
  for (const [key, rows] of buckets) {
    rows.sort((a, b) => a.timestamp - b.timestamp);
    for (let start = 0; start < rows.length; start++) {
      const window = rows.filter(item => item.timestamp >= rows[start].timestamp &&
        item.timestamp - rows[start].timestamp <= windowMs);
      const owners = [...new Set(window.map(item => item.owner))];
      if (owners.length < minimumWallets) continue;
      const [mint, side] = key.split(":");
      clusters.push({ mint, side, walletCount: owners.length,
        firstEventAt: rows[start].timestamp,
        lastEventAt: Math.max(...window.map(item => item.timestamp)),
        transactionCount: window.length,
        signatures: [...new Set(window.map(item => item.signature).filter(Boolean))].slice(0, 20),
        owners: owners.slice(0, 20),
        evidence: "SAME_MINT_OWNER_BALANCE_CHANGES_WITHIN_CONFIGURED_WINDOW",
        warning: "COORDINATION_SIGNAL_ONLY_NOT_PROOF_OF_COMMON_CONTROL" });
      break;
    }
  }
  return { status: clusters.length ? "COORDINATED_ACTIVITY_OBSERVED" :
      usable.length ? "NO_CLUSTER_AT_CONFIGURED_THRESHOLD" : "INSUFFICIENT_OWNER_EVENT_EVIDENCE",
    eventCount: usable.length, windowMs, minimumWallets, clusters };
}

/**
 * Shadow lab observes public market marks only. It never signs, submits, reserves,
 * or changes real orders/positions. Entry/exit marks are simulated and reported
 * separately from wallet P&L.
 */
class ShadowTradingLab {
  constructor(filePath = path.join(process.cwd(), "data", "shadow-trading-state.json")) {
    this.filePath = filePath;
    this.state = { version: 1, open: [], closed: [], seenMintDays: [] };
  }
  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.open) ||
          !Array.isArray(parsed.closed) || !Array.isArray(parsed.seenMintDays)) {
        throw new Error("SHADOW_STATE_INVALID");
      }
      this.state = parsed;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await this.save();
    }
    return this.snapshot();
  }
  async save() {
    const temp = this.filePath + ".tmp";
    await fs.writeFile(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temp, this.filePath);
  }
  async observe(candidates = [], { now = Date.now(), maxNewEntries = 10, minScore = 65 } = {}) {
    if (!Array.isArray(candidates) || !Number.isFinite(now) ||
        !Number.isInteger(maxNewEntries) || maxNewEntries < 0) {
      throw new Error("SHADOW_OBSERVATION_INPUT_INVALID");
    }
    const day = new Date(now).toISOString().slice(0, 10);
    const byMint = new Map(candidates.filter(item => typeof item?.address === "string" &&
      finite(item.priceUsd ?? item.price) !== null && (item.priceUsd ?? item.price) > 0).map(item => [item.address, item]));
    for (const position of this.state.open) {
      const mark = byMint.get(position.mint);
      if (!mark) continue;
      const price = mark.priceUsd ?? mark.price;
      position.lastPriceUsd = price;
      position.lastObservedAt = new Date(now).toISOString();
      position.peakPriceUsd = Math.max(position.peakPriceUsd, price);
      position.troughPriceUsd = Math.min(position.troughPriceUsd, price);
      const returnPct = (price / position.entryPriceUsd - 1) * 100;
      const ageMs = now - Date.parse(position.openedAt);
      const exitReason = returnPct <= -15 ? "SHADOW_STOP_LOSS" :
        returnPct >= 30 ? "SHADOW_TAKE_PROFIT" :
        ageMs >= 24 * 60 * 60_000 ? "SHADOW_24H_HORIZON" : null;
      if (exitReason) {
        this.state.closed.push({ ...position, exitPriceUsd: price,
          exitAt: new Date(now).toISOString(), exitReason,
          realizedReturnPercent: Number(returnPct.toFixed(4)),
          grossPnlUsd: Number((position.notionalUsd * returnPct / 100).toFixed(6)) });
        this.state.open = this.state.open.filter(item => item.shadowId !== position.shadowId);
      }
    }
    const seen = new Set(this.state.seenMintDays);
    const openMints = new Set(this.state.open.map(item => item.mint));
    const newRows = candidates.filter(item => item?.eligible === true &&
      item.qualityScore?.status === "SCORED" && item.qualityScore.score >= minScore &&
      typeof item.address === "string" && finite(item.priceUsd ?? item.price) !== null && (item.priceUsd ?? item.price) > 0 &&
      !openMints.has(item.address) && !seen.has(item.address + ":" + day))
      .sort((a, b) => b.qualityScore.score - a.qualityScore.score)
      .slice(0, maxNewEntries);
    for (const item of newRows) {
      const shadowId = item.address + ":" + day;
      this.state.open.push({ shadowId, mint: item.address, symbol: item.symbol || "UNKNOWN",
        entryPriceUsd: item.priceUsd ?? item.price, lastPriceUsd: item.priceUsd ?? item.price,
        peakPriceUsd: item.priceUsd ?? item.price, troughPriceUsd: item.priceUsd ?? item.price,
        qualityScore: item.qualityScore.score, notionalUsd: 20,
        openedAt: new Date(now).toISOString(), lastObservedAt: new Date(now).toISOString(),
        mode: "SHADOW_ONLY_NO_TRANSACTIONS" });
      seen.add(shadowId);
    }
    this.state.seenMintDays = [...seen].slice(-5000);
    this.state.closed = this.state.closed.slice(-2000);
    this.state.open = this.state.open.slice(0, 200);
    await this.save();
    return this.snapshot();
  }
  snapshot() {
    const closed = this.state.closed;
    const wins = closed.filter(item => item.realizedReturnPercent > 0).length;
    return { status: "SHADOW_ONLY", openPositions: this.state.open.length,
      closedObservations: closed.length, wins, losses: closed.length - wins,
      winRate: closed.length ? Number((wins / closed.length).toFixed(4)) : null,
      grossRealizedPnlUsd: Number(closed.reduce((sum, item) => sum + item.grossPnlUsd, 0).toFixed(6)),
      open: this.state.open.slice(-50), recentClosed: closed.slice(-50),
      policy: "NO_WALLET_ACCESS_NO_SIGNING_NO_ORDER_SUBMISSION_NO_REAL_PNL_IMPACT" };
  }
}

module.exports = { scoreTradeQuality, attributeClosedTrades,
  analyzeCoordinatedWalletActivity, ShadowTradingLab };
