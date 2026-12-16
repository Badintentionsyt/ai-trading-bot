"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOtocoChildReport } = require("../trigger-otoco-child-check");

const wallet = "9jzaLcLWNDfpJMziQJW4SKwMU2E9tT3u2XNVDpPtxDwc";

test("read-only child report summarizes OTOCO parents without claiming unproven protection", () => {
  const report = buildOtocoChildReport({
    walletAddress: wallet,
    timestamp: "2026-12-16T00:00:00.000Z",
    active: {
      complete: true,
      orders: [{
        id: "parent-open",
        userPubkey: wallet,
        orderType: "otoco",
        orderState: "open",
        rawState: "open",
        inputMint: "USDC",
        outputMint: "TOKEN"
      }]
    },
    past: {
      complete: true,
      orders: [{
        id: "parent-filled",
        userPubkey: wallet,
        privyWalletPubkey: "vault",
        orderType: "otoco",
        orderState: "filled",
        rawState: "fill_success",
        inputMint: "USDC",
        outputMint: "TOKEN",
        outputAmount: "12345",
        updatedAt: 100,
        events: [{ type: "fill", state: "success", orderContext: "buy_below" }]
      }, {
        id: "possible-oco",
        userPubkey: wallet,
        privyWalletPubkey: "vault",
        orderType: "oco",
        orderState: "open",
        rawState: "open",
        inputMint: "TOKEN",
        outputMint: "USDC",
        initialInputAmount: "12345",
        createdAt: 101
      }]
    }
  });

  assert.equal(report.otocoParentRecords, 2);
  assert.equal(report.verifiedParentChildRelationships, 0);
  assert.equal(report.orders[0].childProtectionStatus, "NOT_ACTIVE_PARENT_NOT_FILLED");
  assert.equal(report.orders[1].childProtectionStatus, "POSSIBLE_ACTIVE_OCO_FOUND_RELATION_UNVERIFIED");
  assert.equal(report.safety.transactionsSigned, false);
  assert.equal(report.safety.ordersSubmitted, false);
  assert.equal(report.safety.fundsWithdrawn, false);
});

test("read-only child report refuses incomplete history", () => {
  assert.throws(() => buildOtocoChildReport({
    walletAddress: wallet,
    active: { complete: false, orders: [] },
    past: { complete: true, orders: [] }
  }), /ORDER_HISTORY_NOT_COMPLETE/);
});
