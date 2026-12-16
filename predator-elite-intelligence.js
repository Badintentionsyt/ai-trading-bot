"use strict";

// Evidence-only intelligence. Aggregate DEX data cannot establish fraud or common ownership.
function finite(v) { return typeof v === "number" && Number.isFinite(v) ? v : null; }
function evaluateFakeVolume(token = {}) {
  const v=finite(token.volume24h), tx=finite(token.transactions24h), liq=finite(token.liquidity);
  const buys=finite(token.activity?.twentyFourHours?.buys), sells=finite(token.activity?.twentyFourHours?.sells);
  const flags=[]; let penalty=0;
  if(v!==null&&tx!==null&&tx>0&&v/tx>=50000){flags.push("HIGH_AVERAGE_TRADE_SIZE");penalty+=2;}
  if(v!==null&&liq!==null&&liq>0&&v/liq>=30){flags.push("EXTREME_VOLUME_TO_LIQUIDITY");penalty+=3;}
  if(buys!==null&&sells!==null&&buys+sells>=100&&Math.min(buys,sells)/(buys+sells)<0.03){flags.push("ONE_SIDED_TRADE_COUNT");penalty+=2;}
  return {status:flags.length?"ANOMALY_INDICATORS":"NO_STRONG_ANOMALY",flags,penalty:Math.min(6,penalty),evidence:{averageTradeUsd:v!==null&&tx>0?v/tx:null,volumeLiquidityRatio:v!==null&&liq>0?v/liq:null,buys,sells},verdict:"NOT_A_FRAUD_DETERMINATION"};
}
function evaluateMicrostructure(token = {}) {
  const liquidity=finite(token.liquidity), buys=finite(token.activity?.oneHour?.buys), sells=finite(token.activity?.oneHour?.sells);
  const buyRatio=buys!==null&&sells!==null&&buys+sells>0?buys/(buys+sells):null;
  const volume=finite(token.activity?.oneHour?.volume);
  const turnover=liquidity>0&&volume!==null?volume/liquidity:null;
  const flags=[];
  if(liquidity!==null&&liquidity<25000)flags.push("THIN_LIQUIDITY");
  if(buyRatio!==null&&buyRatio<0.4)flags.push("SELL_PRESSURE");
  if(buyRatio!==null&&buyRatio>0.8)flags.push("BUY_PRESSURE_CONCENTRATED");
  if(turnover!==null&&turnover>10)flags.push("HIGH_HOURLY_TURNOVER");
  return {status:flags.length?"MICROSTRUCTURE_WARNINGS":"INSUFFICIENT_OR_NEUTRAL_DATA",flags,buyRatio,liquidityUsd:liquidity,hourlyTurnover:turnover,rankAdjustment:flags.includes("SELL_PRESSURE")?-2:0};
}
function evaluateDeployerReputation(metadata = {}) {
  const launches=finite(metadata.priorLaunches), abandoned=finite(metadata.abandonedLaunches), rugs=finite(metadata.confirmedRugEvents);
  const authority=metadata.mintAuthorityRevoked, freeze=metadata.freezeAuthorityRevoked;
  const observed=[launches,abandoned,rugs].filter(x=>x!==null).length+(typeof authority==="boolean")+(typeof freeze==="boolean");
  if(!observed)return {status:"UNKNOWN",penalty:0,evidence:null,reason:"NO_VERIFIABLE_DEPLOYER_HISTORY"};
  let penalty=0;const flags=[];
  if(rugs!==null&&rugs>0){penalty+=Math.min(8,rugs*4);flags.push("DOCUMENTED_PRIOR_RUG_EVENTS");}
  if(launches!==null&&abandoned!==null&&launches>=3&&abandoned/launches>=0.5){penalty+=3;flags.push("HIGH_ABANDONED_LAUNCH_RATIO");}
  if(authority===false){penalty+=2;flags.push("MINT_AUTHORITY_NOT_REVOKED");}
  if(freeze===false){penalty+=1;flags.push("FREEZE_AUTHORITY_NOT_REVOKED");}
  return {status:flags.length?"REPUTATION_WARNINGS":"NO_REPORTED_WARNING",flags,penalty:Math.min(10,penalty),evidence:{priorLaunches:launches,abandonedLaunches:abandoned,confirmedRugEvents:rugs,mintAuthorityRevoked:authority??null,freezeAuthorityRevoked:freeze??null}};
}
function evaluateMomentumExhaustion(token = {}) {
  const m5=finite(token.priceChanges?.fiveMinutes), h1=finite(token.priceChanges?.oneHour), h6=finite(token.priceChanges?.sixHours);
  const accel=token.marketAcceleration||{};const volumeGrowth=finite(accel.volumeGrowthPercent),txGrowth=finite(accel.transactionGrowthPercent);
  const flags=[];let penalty=0;
  if(m5!==null&&h1!==null&&h6!==null&&h6>20&&h1<0&&m5<0){flags.push("MULTI_WINDOW_MOMENTUM_REVERSAL");penalty+=4;}
  if(volumeGrowth!==null&&volumeGrowth< -25){flags.push("VOLUME_ACCELERATION_NEGATIVE");penalty+=2;}
  if(txGrowth!==null&&txGrowth< -25){flags.push("TRANSACTION_ACCELERATION_NEGATIVE");penalty+=2;}
  if(m5!==null&&h1!==null&&h1>10&&m5< -5){flags.push("SHORT_TERM_BREAKOUT_FAILURE");penalty+=2;}
  return {status:flags.length?"EXHAUSTION_RISK":"INSUFFICIENT_OR_NO_EXHAUSTION_SIGNAL",flags,penalty:Math.min(8,penalty),evidence:{fiveMinuteChange:m5,oneHourChange:h1,sixHourChange:h6,volumeGrowthPercent:volumeGrowth,transactionGrowthPercent:txGrowth}};
}
function calculateRiskBudget({baseBudgetUsd,volatilityPercent,liquidityUsd,executionUncertaintyPercent,correlationPercent}={}) {
  const base=finite(baseBudgetUsd);
  if(base===null||base<=0)return {status:"UNKNOWN",budgetUsd:null,scale:0,reason:"BASE_BUDGET_UNAVAILABLE"};
  const factors=[];
  for(const [name,value,limit] of [["volatility",volatilityPercent,80],["executionUncertainty",executionUncertaintyPercent,50],["correlation",correlationPercent,100]]) {
    const n=finite(value); if(n!==null&&n>=0) factors.push([name,Math.max(0.25,1-Math.min(n,limit)/limit*0.75)]);
  }
  const liq=finite(liquidityUsd);if(liq!==null&&liq>=0)factors.push(["liquidity",Math.max(0.25,Math.min(1,liq/100000))]);
  const scale=factors.reduce((s,[,f])=>s*f,1);
  return {status:"ADVISORY_ONLY",budgetUsd:Number((base*scale).toFixed(2)),scale:Number(scale.toFixed(4)),factors:Object.fromEntries(factors),hardCapUsd:base,canIncreaseBudget:false};
}
module.exports={evaluateFakeVolume,evaluateMicrostructure,evaluateDeployerReputation,evaluateMomentumExhaustion,calculateRiskBudget};
