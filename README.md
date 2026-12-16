# Predator X

Solana token discovery and trading-system development project.

## Current verified capabilities

- Discovers and market-scans up to 250 unique Solana token addresses per run from DexScreener latest/recent profiles, boosts, community takeovers, ads, up to ten trending meta categories, and ten keyword pair searches, balanced across sources and fetched in batches of 30.
- Scores market pairs using liquidity, volume, transactions, and price movement.
- Rejects candidates that fail configured scanner thresholds.
- Applies persistent risk checks: $20 target position size, maximum 5 open positions, and a $50 daily-loss shutdown for new entries.
- Batch-checks token program, mint/freeze authority status, Jupiter suspicious-token flags, and top-holder concentration through Jupiter's Token API. Token-2022 is screened through RugCheck; only an explicit allowlist of metadata/group extensions is accepted, while unknown or risky extensions are rejected.
- Checks Jupiter Token API safety for up to 15 highest-ranked risk-approved candidates, then requests buy and reverse-sell quotes until up to 5 candidates pass preflight; requests are paced to the free API rate limit.
- Rejects candidates without a valid reverse quote or with estimated round-trip quote loss above 5%.
- Monitors any locally recorded positions with read-only reverse quotes and reports stop-loss/take-profit signals.
- Persists risk and order-intent ledgers and fails closed when persisted state is malformed.
- Reads Jupiter Trigger V2 vault and order history.
- Plans Jupiter OTOCO entry/TP/SL orders; the planner is not an order-submission integration.

## Current risk settings

- Target trade size: $20
- Maximum open positions: 5
- Maximum recorded exposure: $100
- Daily loss shutdown: $50 (blocks new entries; does not guarantee a $50 maximum loss)
- Stop-loss signal: 15%
- Take-profit signal: 30%
- Maximum quote-only preflight successes per scan: 5; maximum attempts: 15
- Live execution: **disabled**

## Important execution status

Predator X is **not currently an automated live-trading bot**.

The scanner-to-Jupiter connection currently performs read-only quotes. It does not sign or submit swaps. The Jupiter Trigger OTOCO component currently creates a validated plan only; it does not craft or sign a deposit transaction or submit an order.

The dedicated Phantom wallet and Jupiter Privy vault were previously verified as empty. No live buy, sell, deposit, or withdrawal has been authorized or performed.

Before live use, the project still needs:
1. A fully implemented and reviewed Jupiter Trigger V2 deposit-and-OTOCO submission path.
2. Explicit parent, take-profit, and stop-loss slippage settings.
3. Reliable reconciliation of actual vault balances, open orders, fills, and token positions.
4. A secure always-on or event-driven monitoring/alerting arrangement. GitHub's five-minute schedule is not continuous monitoring.
5. A separately approved, small live end-to-end test after funding and reviewing the exact transaction details.

A successful CI run proves the tested code passed; it does not prove profitable trading, guaranteed fills, or live execution readiness.

## OTOCO strategy configuration

The scanner's USDC quote-only preflight can build an OTOCO plan, but it will not submit it. To make a plan, GitHub Actions repository variables must explicitly provide:

- `PREDATOR_X_ENTRY_PULLBACK_PERCENT` — entry trigger discount below the latest market price (must be greater than 0 and no more than 20%).
- `PREDATOR_X_PARENT_SLIPPAGE_BPS`
- `PREDATOR_X_TP_SLIPPAGE_BPS`
- `PREDATOR_X_SL_SLIPPAGE_BPS`

Each slippage value is restricted to 1–500 bps (0.01%–5%). OTOCO expiry defaults to 24 hours; optional `PREDATOR_X_OTOCO_EXPIRY_HOURS` can be 1–72.

These variables only generate a plan. They do not authorize deposits, signing, or order submission.

## Free infrastructure

The scheduled scanner uses GitHub Actions and public/free data endpoints. Free-tier rate limits and scheduled-run delays apply. Do not add paid services without owner approval.

## Secrets

Set these only in GitHub Actions repository secrets. Never commit or paste them into source files:
- `BS58_PRIVATE_KEY`
- `EXPECTED_WALLET`
- `JUPITER_API_KEY`
- Optional: `SOLANA_RPC_URL`

Never print or expose a wallet recovery phrase or private key. If a recovery phrase has ever been exposed, treat that wallet as compromised and do not fund it.
