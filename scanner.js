
const API_BASE = "https://api.dexscreener.com";

const SETTINGS = {
  minLiquidity: 8000,
  minVolume24h: 15000,
  minTransactions24h: 30,

  maxTokensToCheck: 30,
  requestDelayMs: 250,
  requestTimeoutMs: 12000,

  // How far back we consider a new launch
  newTokenHours: 48
};

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

async function fetchJSON(url) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    SETTINGS.requestTimeoutMs
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

function getTokenAgeHours(createdAt) {
  if (!createdAt) return null;

  const timestamp = Number(createdAt);

  if (!Number.isFinite(timestamp)) return null;

  return Math.max(
    0,
    (Date.now() - timestamp) / 3600000
  );
}

function calculateScore(token) {
  let score = 0;

  // Liquidity: maximum 25 points
  score += Math.min(
    25,
    (token.liquidity / 50000) * 25
  );

  // 24-hour volume: maximum 20 points
  score += Math.min(
    20,
    (token.volume24h / 100000) * 20
  );

  // Transactions: maximum 15 points
  score += Math.min(
    15,
    (token.transactions24h / 500) * 15
  );

  // Buy pressure: maximum 25 points
  if (token.buyRatio >= 0.55 && token.buyRatio <= 0.75) {
    score += 25;
  } else if (token.buyRatio >= 0.45 && token.buyRatio <= 0.85) {
    score += 15;
  } else if (token.buyRatio >= 0.35) {
    score += 8;
  }

  // Volume relative to liquidity: maximum 15 points
  if (
    token.volumeLiquidityRatio >= 0.5 &&
    token.volumeLiquidityRatio <= 5
  ) {
    score += 15;
  } else if (token.volumeLiquidityRatio > 0) {
    score += 7;
  }

  return Math.round(score);
}

function classifyToken(ageHours) {
  if (ageHours === null) return "ESTABLISHED_OR_UNKNOWN";

  return ageHours <= SETTINGS.newTokenHours
    ? "NEW_LAUNCH"
    : "ESTABLISHED";
}

async function discoverTokens() {
  const [profiles, boosted] = await Promise.allSettled([
    fetchJSON(`${API_BASE}/token-profiles/latest/v1`),
    fetchJSON(`${API_BASE}/token-boosts/latest/v1`)
  ]);

  const addresses = new Set();

  for (const result of [profiles, boosted]) {
    if (result.status !== "fulfilled") continue;

    if (!Array.isArray(result.value)) continue;

    for (const token of result.value) {
      if (
        token.chainId === "solana" &&
        typeof token.tokenAddress === "string"
      ) {
        addresses.add(token.tokenAddress);
      }
    }
  }

  return [...addresses];
}

async function scanTokens() {
  console.log("\n================================");
  console.log("MEME HUNTER AI - PREDATOR MODE");
  console.log("Scanning Solana opportunities...");
  console.log("================================");

  const addresses = await discoverTokens();

  console.log(`Discovered ${addresses.length} token addresses.`);

  const opportunities = [];

  // Keep discovery broad, but limit API requests per scan.
  const selected = addresses.slice(
    0,
    SETTINGS.maxTokensToCheck
  );

  for (const address of selected) {
    try {
      const data = await fetchJSON(
        `${API_BASE}/latest/dex/tokens/${address}`
      );

      const pairs = (data.pairs || [])
        .filter(pair =>
          pair.chainId === "solana" &&
          Number(pair.liquidity?.usd) > 0
        )
        .sort((a, b) =>
          Number(b.liquidity.usd) -
          Number(a.liquidity.usd)
        );

      if (!pairs.length) continue;

      const pair = pairs[0];

      const liquidity = Number(pair.liquidity?.usd || 0);
      const volume = Number(pair.volume?.h24 || 0);

      const buys = Number(pair.txns?.h24?.buys || 0);
      const sells = Number(pair.txns?.h24?.sells || 0);

      const transactions = buys + sells;
      const price = Number(pair.priceUsd || 0);

      const buyRatio = transactions > 0
        ? buys / transactions
        : 0;

      const volumeLiquidityRatio = liquidity > 0
        ? volume / liquidity
        : 0;

      const ageHours = getTokenAgeHours(
        pair.pairCreatedAt
      );

      const token = {
        name: pair.baseToken?.name || "Unknown",
        symbol: pair.baseToken?.symbol || "Unknown",
        address,
        pairAddress: pair.pairAddress || null,

        price,
        liquidity,
        volume24h: volume,
        transactions24h: transactions,

        buys,
        sells,
        buyRatio,
        volumeLiquidityRatio,

        pairCreatedAt: pair.pairCreatedAt || null,
        ageHours,

        category: classifyToken(ageHours)
      };

      if (
        liquidity < SETTINGS.minLiquidity ||
        volume < SETTINGS.minVolume24h ||
        transactions < SETTINGS.minTransactions24h ||
        price <= 0
      ) {
        continue;
      }

      // Avoid extreme one-sided buying or selling.
      if (buyRatio > 0.85 || buyRatio < 0.30) {
        continue;
      }

      token.score = calculateScore(token);

      opportunities.push(token);

    } catch (error) {
      console.error(
        `Token check failed ${address}:`,
        error.message
      );
    }

    await wait(SETTINGS.requestDelayMs);
  }

  opportunities.sort((a, b) => b.score - a.score);

  console.log("\nTOP OPPORTUNITIES:");

  for (const token of opportunities.slice(0, 10)) {
    console.log(
      `${token.symbol} | ${token.category} | ` +
      `Score: ${token.score}/100 | ` +
      `Liquidity: $${Math.round(token.liquidity)} | ` +
      `Volume: $${Math.round(token.volume24h)} | ` +
      `Buy ratio: ${(token.buyRatio * 100).toFixed(1)}%`
    );
  }

  console.log(
    `\nScan complete: ${opportunities.length} candidates found.`
  );

  return opportunities;
}

module.exports = {
  scanTokens,
  SETTINGS
};

