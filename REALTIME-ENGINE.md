# Predator X real-time discovery worker

## What this adds

- A persistent Solana WebSocket listener using `logsSubscribe` for configured DEX program IDs.
- Transaction-level swap observations from confirmed transaction token-balance deltas, including USDC/USDT, wrapped SOL and native SOL quotes.
- New-pool log hints with observed non-quote token mints when transaction metadata exposes them. These are discovery hints, not proof of a tradable pool.
- DexScreener liquidity enrichment with a short cache.
- Rolling one-minute OHLCV/trade-count candles and an intraminute pre-breakout accumulation signal.
- A momentum-rollover evaluator requiring consecutive red candles plus sell-side transaction pressure.
- A realtime entry preflight adapter that calls the existing entry-timing, mint/RugCheck safety, persistent portfolio-risk and Jupiter round-trip quote checks.
- An optional momentum provider hook in the Swap V2 position monitor. If configured, it can trigger a momentum-rollover exit while the executable quote remains above cost. Existing trailing, stop-loss, pending-exit and wallet-balance protections remain in force.

## Run locally or as a hosted worker

Use Node.js 22 or later. Set:

- `SOLANA_RPC_URL`: HTTPS Solana RPC endpoint.
- `SOLANA_RPC_WS_URL`: matching WSS endpoint (for example, a Helius RPC WebSocket endpoint).
- `PREDATOR_X_STREAM_PROGRAM_IDS`: comma-separated DEX program IDs to subscribe to. The default is Pump.fun's program ID; add only verified program IDs for venues you intend to monitor.

Start with `npm run realtime`. A hosted worker blueprint is provided in `render.yaml`.

## Important operating boundary

The worker is intentionally **paper-signal-only** by default. It logs qualified one-minute setups and does not sign or submit buys. `createRealtimeEntryPreflight` is a separate adapter: it can only return a read-only `QUOTE_ONLY` result after safety, portfolio and round-trip quote checks; it does not execute a buy. Wiring a live order handler requires an explicit, separately reviewed integration with the existing live execution coordinator.

The realtime worker's in-memory candles reset when the process restarts. Do not treat a process restart as a continuous chart history. The listener uses standard Solana `logsSubscribe` and transaction RPC, not a guaranteed complete firehose; provider limits, dropped events, unsupported transaction formats and DEX program coverage can cause gaps. Missing or ambiguous swap data is discarded, not guessed.

The worker now exposes `marketMomentumProvider`, which returns only completed, fresh one-minute candles from its in-memory engine. `startBot` accepts either this provider or a `realtimeEngine` and passes the resulting provider to `SwapV2PositionMonitor`; the monitor evaluates rollover only after a fresh executable Jupiter sell quote and only when the quoted value is above cost. This is an explicit same-process integration seam, not an automatic deployment: the standalone `npm run realtime` worker and GitHub Actions bot are separate processes and do not share memory. A persistent production runtime still needs a shared, durable risk-ledger/data deployment and must be verified before enabling live rollover sells.

## Signal conditions

A pre-breakout accumulation setup requires at least $15,000 observed liquidity, three confirmed trades in the current minute, at least $300 current-minute volume, at least 60% buy-side trade count, and a 0.35%-4% lift from the current minute open. It does not wait for a prior candle to close. One-minute moves above 4% and five-minute moves above 12% are rejected as already extended. The signal is emitted at most once per mint per minute. These are paper-discovery thresholds only; they do not bypass mint/freeze authority, RugCheck, holder concentration, quote quality, wallet, position-count, exposure or daily-loss controls. These are discovery thresholds only; they do not bypass mint/freeze authority, RugCheck, holder concentration, quote quality, wallet, position-count, exposure or daily-loss controls.

All trade event prices are estimates derived from on-chain balance deltas. Ambiguous multi-token routes and transactions without a reliable quote-asset delta are ignored. DexScreener liquidity is a cross-check, not an executable quote. The Jupiter preflight remains the source for quote validation.
