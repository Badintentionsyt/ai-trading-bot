"use strict";
function finite(value) { return typeof value === "number" && Number.isFinite(value) ? value : null; }
// Public DEX aggregates cannot prove wash trading. These are ranking indicators, not fraud claims.
function evaluateActivityQuality(token) {
 const oneHour=token?.activity?.oneHour||{},day=token?.activity?.twentyFourHours||{};
 const liquidity=finite(token?.liquidity),volume1h=finite(oneHour.volume),transactions1h=finite(oneHour.transactions);
 const volume24h=finite(token?.volume24h),transactions24h=finite(token?.transactions24h),flags=[];let penalty=0;
 if(volume1h!==null&&transactions1h!==null&&liquidity>0&&transactions1h<10&&volume1h>=100000&&volume1h/liquidity>=3){flags.push("HIGH_1H_VOLUME_LOW_TRANSACTION_COUNT");penalty+=5;}
 if(volume24h!==null&&transactions24h!==null&&transactions24h>=50){const avg=volume24h/transactions24h;if(avg>=25000){flags.push("UNUSUALLY_HIGH_AVERAGE_TRADE_SIZE");penalty+=avg>=75000?4:2;}}
 const buyRatio=finite(day.buyRatio);if(buyRatio!==null&&buyRatio>0.90&&transactions24h>=100){flags.push("EXTREME_BUY_SIDE_CONCENTRATION");penalty+=3;}
 return {status:flags.length?"ANOMALY_INDICATORS":"NO_STRONG_ANOMALY",flags,penalty:Math.min(10,penalty),evidence:{oneHourVolumeUsd:volume1h,oneHourTransactions:transactions1h,average24hTradeUsd:volume24h!==null&&transactions24h>0?Number((volume24h/transactions24h).toFixed(2)):null}};
}
function evaluateLiquidityDurability({liquidity,growthPercent,sampleAgeSeconds,minimumLiquidity=10000}={}) {
 const valid=Number.isFinite(liquidity)&&liquidity>=0&&Number.isFinite(growthPercent)&&Number.isFinite(sampleAgeSeconds)&&sampleAgeSeconds>=60&&sampleAgeSeconds<=1800;
 if(!valid)return {status:"UNKNOWN",penalty:0,reject:false,changePercent:null};
 const severe=growthPercent<=-30&&liquidity<=minimumLiquidity*2.5,warning=growthPercent<=-15;
 return {status:severe?"RAPID_WITHDRAWAL":warning?"DECLINING":"STABLE",penalty:severe?10:warning?5:0,reject:severe,changePercent:Number(growthPercent.toFixed(3)),sampleAgeSeconds:Number(sampleAgeSeconds.toFixed(1))};
}
module.exports={evaluateActivityQuality,evaluateLiquidityDurability};
