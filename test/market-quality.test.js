"use strict";
const test=require("node:test");const assert=require("node:assert/strict");
const {evaluateActivityQuality,evaluateLiquidityDurability}=require("../market-quality");
test("activity anomalies are diagnostics rather than fraud verdicts",()=>{const r=evaluateActivityQuality({liquidity:100000,volume24h:9000000,transactions24h:60,activity:{oneHour:{volume:400000,transactions:5},twentyFourHours:{buyRatio:.95}}});assert.equal(r.status,"ANOMALY_INDICATORS");assert.ok(r.flags.includes("HIGH_1H_VOLUME_LOW_TRANSACTION_COUNT"));assert.ok(r.penalty<=10);});
test("missing activity data stays neutral",()=>{assert.equal(evaluateActivityQuality({}).penalty,0);});
test("very large liquidity pools are warned but not automatically rejected",()=>{const r=evaluateLiquidityDurability({liquidity:1000000,growthPercent:-40,sampleAgeSeconds:90});assert.equal(r.reject,false);assert.equal(r.status,"DECLINING");});
test("liquidity durability requires fresh history and catches sharp shallow-pool withdrawals",()=>{assert.equal(evaluateLiquidityDurability({liquidity:20000,growthPercent:-40,sampleAgeSeconds:90}).reject,true);assert.equal(evaluateLiquidityDurability({liquidity:20000,growthPercent:-40,sampleAgeSeconds:20}).status,"UNKNOWN");assert.equal(evaluateLiquidityDurability({liquidity:500000,growthPercent:-40,sampleAgeSeconds:90}).reject,false);});
