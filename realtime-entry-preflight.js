"use strict";

const { quoteSwapCandidate } = require("./candidate-preflight");

function createRealtimeEntryPreflight({
  candidateProvider,
  riskManager,
  executor,
  mintSafetyChecker,
  walletAddress,
  env = process.env
} = {}) {
  if (typeof candidateProvider !== "function" ||
      !riskManager || typeof riskManager.canOpen !== "function" ||
      !executor || typeof executor.getOrder !== "function" ||
      !mintSafetyChecker || typeof mintSafetyChecker.checkMint !== "function") {
    throw new Error("REALTIME_ENTRY_PREFLIGHT_DEPENDENCIES_REQUIRED");
  }

  return async function preflightSignal(signal) {
    if (!signal || signal.eligible !== true ||
        typeof signal.mint !== "string" || !signal.mint.trim()) {
      return { mode: "REJECTED", execution: "NOT_EXECUTED", reason: "REALTIME_SIGNAL_NOT_ELIGIBLE" };
    }
    const candidate = await candidateProvider(signal);
    if (!candidate || candidate.address !== signal.mint || candidate.eligible !== true) {
      return { mint: signal.mint, mode: "REJECTED", execution: "NOT_EXECUTED",
        reason: "REALTIME_CANDIDATE_ENRICHMENT_UNVERIFIED" };
    }
    try {
      const result = await quoteSwapCandidate({
        token: candidate, riskManager, executor, mintSafetyChecker, walletAddress, env
      });
      return { ...result, source: "REALTIME_ONE_MINUTE_SIGNAL",
        sourceSignature: signal.sourceSignature || null,
        execution: "NOT_EXECUTED",
        note: "Safety, portfolio risk and round-trip Jupiter quote preflight passed. This function never signs or submits a transaction." };
    } catch (error) {
      return { mint: signal.mint, symbol: candidate.symbol || "UNKNOWN",
        mode: "REJECTED", execution: "NOT_EXECUTED",
        reason: String(error?.message || "REALTIME_PREFLIGHT_FAILED").slice(0, 180) };
    }
  };
}

module.exports = { createRealtimeEntryPreflight };
