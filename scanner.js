
const API_URL =
  "https://api.dexscreener.com/token-profiles/latest/v1";

const SETTINGS = {
  minLiquidity: 10000,
  minVolume24h: 25000,
  minTransactions24h: 50,
  maxTokensToCheck: 10,
  requestDelayMs: 1000
};

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

async function fetchJSON(url) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    15000
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function scanTokens() {
  console.log("Meme Hunter AI: Starting Solana scan...");

  try {
    const profiles = await fetchJSON(API_URL);

    if (!Array.isArray(profiles)) {
      throw new Error("Unexpected API response.");
    }

    const tokens = [
      ...new Set(
        profiles
          .filter(token =>
            token.chainId === "solana" &&
            typeof token.tokenAddress === "string"
          )
          .map(token => token.tokenAddress)
      )
    ].slice(0, SETTINGS.maxTokensToCheck);

    console.log(`Checking ${tokens.length} tokens...`);

    const opportunities = [];

    for (const address of tokens) {
      try {
        const data = await fetchJSON(
          `https://api.dexscreener.com/latest/dex/tokens/${address}`
        );

        const pairs = (data.pairs || [])
          .filter(pair =>
            pair.chainId === "solana" &&
            pair.liquidity?.usd
          )
          .sort(
            (a, b) =>
              (Number(b.liquidity.usd) || 0) -
              (Number(a.liquidity.usd) || 0)
          );

        if (pairs.length === 0) continue;

        const pair = pairs[0];

        const liquidity = Number(pair.liquidity?.usd || 0);
        const volume = Number(pair.volume?.h24 || 0);

        const buys = Number(pair.txns?.h24?.buys || 0);
        const sells = Number(pair.txns?.h24?.sells || 0);

        const transactions = buys + sells;
        const price = Number(pair.priceUsd || 0);

        if (
          liquidity >= SETTINGS.minLiquidity &&
          volume >= SETTINGS.minVolume24h &&
          transactions >= SETTINGS.minTransactions24h &&
          price > 0
        ) {
          opportunities.push({
            name: pair.baseToken?.name || "Unknown",
            symbol: pair.baseToken?.symbol || "Unknown",
            address,
            price,
            liquidity,
            volume24h: volume,
            transactions24h: transactions,
            buys,
            sells,
            buyRatio: transactions > 0
              ? buys / transactions
              : 0,
            volumeLiquidityRatio: liquidity > 0
              ? volume / liquidity
              : 0,
            pairCreatedAt: pair.pairCreatedAt || null,
            pairAddress: pair.pairAddress
          });
        }
      } catch (error) {
        console.error(
          `Could not check ${address}:`,
          error.message
        );
      }

      await wait(SETTINGS.requestDelayMs);
    }

    console.log(
      `Scan complete. ${opportunities.length} candidates found.`
    );

    return opportunities;

  } catch (error) {
    console.error("Scanner failed:", error.message);
    throw error;
  }
}

module.exports = { scanTokens };
