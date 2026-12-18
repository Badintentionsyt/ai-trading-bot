"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildFullTokenAudit } = require("../bot");

test("full token audit includes rejected and approved tokens with honest economics labels", () => {
  const scan = {
    rankedTokenAudit: [
      {
        mint: "APPROVED_MINT", symbol: "GOOD", eligible: true, volumeTier: "QUALIFIED",
        score: 90, brainScore: 92, liquidityUsd: 100000, volume24hUsd: 500000,
        priceChanges: { fiveMinutes: 2, oneHour: 8, sixHours: 15, twelveHours: 20, twentyFourHours: 30 }
      },
      {
        mint: "REJECTED_MINT", symbol: "BAD", eligible: false, volumeTier: "UNKNOWN",
        score: 12, brainScore: 8, liquidityUsd: 1000, volume24hUsd: 500,
        priceChanges: { fiveMinutes: -4, oneHour: -12, sixHours: -20, twelveHours: -25, twentyFourHours: -40 }
      }
    ],
    rejected: [{ mint: "REJECTED_MINT", stage: "SCANNER_FILTER", reason: "LIQUIDITY_TOO_LOW" }]
  };
  const preflight = {
    results: [{
      mint: "APPROVED_MINT", mode: "QUOTE_ONLY", estimatedUsdcBack: 19.2,
      roundTripLossPercent: 4, tradeEconomics: { status: "QUOTE_BASED_SCENARIO_ESTIMATE", estimatedProfitAtTakeProfitUsd: 4 }
    }]
  };
  const report = buildFullTokenAudit({ scan, preflight, liveExecution: {}, tradeSizeUsd: 20 });
  assert.equal(report.totalTokens, 2);
  assert.equal(report.reportedTokens, 2);
  assert.equal(report.complete, true);
  assert.equal(report.rows[0].stage, "QUOTE_PREFLIGHT_PASSED");
  assert.equal(report.rows[0].quoteEconomics.status, "QUOTE_BASED_SCENARIO_ESTIMATE");
  assert.equal(report.rows[1].stage, "SCANNER_FILTER");
  assert.equal(report.rows[1].rejection.reason, "LIQUIDITY_TOO_LOW");
  assert.equal(report.rows[1].quoteEconomics, null);
  assert.equal(report.rows[1].quoteStatus, "NOT_RUN_REJECTED_BEFORE_PREFLIGHT");
  assert.equal(report.rows[1].hypotheticalMarketPnlOnTradeSizeUsd.oneHour.hypotheticalPnlUsdOnConfiguredSize, -2.4);
});

test("full token audit reports eligible candidates skipped before quote preflight", () => {
  const report = buildFullTokenAudit({
    scan: { rankedTokenAudit: [{ mint: "SKIPPED", symbol: "SKIP", eligible: true, priceChanges: {} }], rejected: [] },
    preflight: { results: [] },
    liveExecution: {}
  });
  assert.equal(report.rows[0].stage, "APPROVED_NOT_PREFLIGHTED");
  assert.equal(report.rows[0].quoteStatus, "NOT_CHECKED");
  assert.equal(report.rows[0].quoteEconomics, null);
});
