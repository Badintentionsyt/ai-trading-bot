
const API_URL = "https://api.dexscreener.com/token-profiles/latest/v1";

const MIN_LIQUIDITY_USD = 10000;
const MIN_VOLUME_24H_USD = 25000;
const MIN_TXNS_24H = 50;

async function scanTokens() {
  try {
    console.log("Meme Hunter AI: Scanning Solana tokens...");

    const response = await fetch(API_URL);

    if (!response.ok) {
      throw new Error(`API error: ${response.status}`);
    }

    const tokens = await response.json();

    const solanaTokens = tokens.filter(
      token => token.chainId === "solana"
    );

    const opportunities = [];

    for (const token of solanaTokens) {
      try {
        const pairResponse = await fetch(
          `https://api.dexscreener.com/latest/dex/tokens/${token.tokenAddress}`
        );

        if (!pairResponse.ok) continue;

        const pairData = await pairResponse.json();

        const pairs = (pairData.pairs || [])
          .filter(pair => pair.chainId === "solana")
          .sort((a, b) =>
            (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
          );

        if (!pairs.length) continue;

        const pair = pairs[0];

        const liquidity = pair.liquidity?.usd || 0;
        const volume = pair.volume?.h24 || 0;
        const transactions =
          (pair.txns?.h24?.buys || 0) +
          (pair.txns?.h24?.sells || 0);

        if (
          liquidity >= MIN_LIQUIDITY_USD &&
          volume >= MIN_VOLUME_24H_USD &&
          transactions >= MIN_TXNS_24H
        ) {
          opportunities.push({
            name: pair.baseToken?.name,
            symbol: pair.baseToken?.symbol,
            address: token.tokenAddress,
            price: pair.priceUsd,
            liquidity,
            volume24h: volume,
            transactions24h: transactions,
            pairAddress: pair.pairAddress
          });
        }
      } catch (error) {
        console.error("Token scan failed:", error.message);
      }
    }

    console.log("Qualified opportunities:", opportunities);

    return opportunities;

  } catch (error) {
    console.error("Scanner error:", error.message);
    return [];
  }
}

module.exports = { scanTokens };
