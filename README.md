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
- Builds OTOCO entry/TP/SL plans with a hash of the exact order parameters.
- Wires the separately gated Jupiter OTOCO executor into the scheduled scanner. It validates wallet/vault identity, source USDC account, exact plan hash, deposit transaction, and an instruction allowlist before any signing attempt. The current Jupiter deposit-craft response is rejected because it contains three required unsigned signer slots; no live order has been submitted.

## Current risk settings

- Target trade size: $20
- Maximum open positions: 5
- Maximum recorded exposure: $100
- Daily loss shutdown: $50 (blocks new entries; does not guarantee a $50 maximum loss)
- Stop-loss signal: 15%
- Take-profit signal: 30%
- Maximum quote-only preflight successes per scan: 5; maximum attempts: 15
- Live execution switch: **enabled in GitHub Actions, but execution is currently blocked by Jupiter deposit transaction signer-layout validation**

## Important execution status

Predator X is **not currently an automated live-trading bot**.

The scheduled scanner-to-Jupiter connection performs read-only USDC buy/reverse-sell quotes and creates plan-only OTOCO previews. A separate submitter module can craft, sign, and submit an OTOCO deposit/order only when the live switch, exact confirmation phrase, and exact plan hash are supplied. That submitter is not wired into scheduled scanning and has not been used on mainnet.

The dedicated Phantom wallet and Jupiter Privy vault were previously verified as empty. No live buy, sell, deposit, or withdrawal has been authorized or performed.

Before live use, the project still needs:
1. Identify why Jupiter's deposit-craft transaction contains three required unsigned signer slots and obtain a documented, supported signing flow. Do not sign unknown accounts or weaken validation.
2. Confirm the required USDC source balance and vault balance with read-only checks before any first live order.
3. Complete a controlled, separately approved small live test only after signer roles and transaction instructions are independently verified.
4. Reliably reconcile vault balances, OTOCO parent state, child OCO state, fills, and token positions. Jupiter's documented history does not expose a definitive parent-child ID link, so ambiguous child matches must not be treated as verified.
5. Add robust alerts and monitoring. GitHub's five-minute schedule is not continuous monitoring.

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
