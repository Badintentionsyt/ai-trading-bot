# Predator X

Solana token discovery and trading-system development project.

## Current capabilities

- Discovers a broad pool of up to 250 unique Solana token addresses per run from DexScreener sources.
- Requires at least $10 million in 24-hour volume on the selected Solana pair, while separately enforcing the existing $10,000 minimum liquidity floor.
- Ranks qualified candidates by 24-hour pair volume and advances no more than the top 50 to downstream risk and quote checks; this is a candidate cap, not a promise of 50 trades.
- Scores market pairs using liquidity, volume, transactions, and price movement.
- Rejects candidates that fail configured scanner thresholds.
- Applies persistent risk checks: $20 target position size, maximum 5 open positions, and a $50 daily-loss shutdown for new entries.
- Batch-checks token program, mint/freeze authority status, Jupiter suspicious-token flags, and top-holder concentration. Unknown or risky Token-2022 extensions are rejected.
- Checks up to 15 highest-ranked candidates and requests USDC buy/reverse-sell quotes until up to 5 candidates pass preflight. Requests are paced for the free API tier.
- Rejects candidates without a valid reverse quote or with estimated round-trip quote loss above 5%.
- Uses Jupiter Swap API V2 Meta-Aggregator `/order` + `/execute` for wallet-signed buys and sells. Jupiter documents partial wallet signing for JupiterZ orders, where the market maker supplies its own additional signature during execution.
- Records confirmed buys in the persistent position ledger. Bot-managed exits quote each open position against USDC and submit a Swap V2 sale at the configured 15% stop-loss or 30% take-profit threshold.
- Persists ambiguous buy and sell attempts and blocks automatic retries when an execution outcome is unknown.
- Persists risk and order-intent ledgers and fails closed when persisted state is malformed.

## Current risk settings

- Target trade size: $20
- Maximum open positions: 5
- Maximum recorded exposure: $100
- Daily loss shutdown: $50 (blocks new entries; does not guarantee a $50 maximum loss)
- Stop-loss trigger: 15%
- Take-profit trigger: 30%
- Maximum quote-only preflight successes per scan: 5; maximum attempts: 15
- Execution path: Jupiter Swap API V2 Meta-Aggregator (`/order` + `/execute`)

## Important execution status

The project has been rewired from Jupiter Trigger OTOCO to Jupiter Swap API V2. Automated buys and bot-managed sells are implemented in the code. The complete automated test suite passed, the wallet verification passed, and the scheduled read-only scan completed successfully. The live workflow switch is now enabled under the previously approved risk limits. No claim of a confirmed live fill is made until Jupiter reports one in the run report.

The free GitHub Actions schedule runs approximately every five minutes. This is not continuous monitoring. A 15% stop-loss is a trigger target, not a guaranteed maximum loss; prices can move sharply between checks, and failed or delayed transactions can worsen the exit price. The $50 daily-loss setting blocks new entries; it cannot cap losses on existing positions.

No live order should be considered verified merely because CI passes. CI validates code behavior, not real fills or profitability. The wallet was last reported by the owner as empty; no funds have been moved and no live trade has been placed during this migration.

## Jupiter Swap V2 flow

1. The scanner and quote-only preflight evaluate candidates without signing.
2. The bot rechecks token safety and reserves exactly $20 of exposure.
3. Jupiter Swap V2 `/order` returns the transaction. The configured wallet signs its own required signature; Jupiter completes any JupiterZ market-maker signature during `/execute`.
4. The bot records a position only after Jupiter reports a confirmed successful swap.
5. Each scheduled run quotes open positions against USDC. At the stop-loss or take-profit threshold, it requests a fresh taker order and executes the sale through `/execute`.
6. Ambiguous execution outcomes are held for reconciliation and never blindly retried.

The implementation does not register a Trigger vault, transfer funds to a vault, or use the old OTOCO deposit-craft flow.

## Free infrastructure

The scheduled scanner uses GitHub Actions and public/free data endpoints. Free-tier rate limits and scheduled-run delays apply. Do not add paid services without owner approval.

## Secrets

Set these only in GitHub Actions repository secrets. Never commit or paste them into source files:
- `BS58_PRIVATE_KEY`
- `EXPECTED_WALLET`
- `JUPITER_API_KEY`
- Optional: `SOLANA_RPC_URL`

Never print or expose a wallet recovery phrase or private key. If a recovery phrase has ever been exposed, treat that wallet as compromised and do not fund it.
