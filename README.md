# Predator X 10.0

Solana token discovery and trading-system development project.

## Current capabilities

- Discovers a broad pool of up to 1,000 unique Solana token addresses per run from DexScreener sources.
- Requires at least $10 million in 24-hour volume on the selected Solana pair, while separately enforcing the existing $10,000 minimum liquidity floor.
- Advances no more than the top 50 risk-adjusted eligible candidates to downstream risk and quote checks; this is a candidate cap, not a promise of 50 trades.
- Ranks eligible pairs with risk-adjusted liquidity, volume, activity, buy pressure, multi-window momentum, and downside/chase penalties; adaptive learning adds only a bounded ranking adjustment after enough confirmed closes.
- Rejects candidates that fail configured scanner thresholds.
- Applies persistent risk checks: $20 target position size, maximum 5 open positions, and a $50 daily-loss shutdown for new entries.
- Screens SPL and Token-2022 tokens using Jupiter and RugCheck reports, mint/freeze authorities, token extensions, LP-lock coverage, top-holder concentration, aggregated owner concentration, creator holdings, and reported insider holdings. Missing audit evidence fails closed.
- Checks up to 15 highest-ranked candidates and requests USDC buy/reverse-sell quotes until up to 5 candidates pass preflight. Requests are paced for the free API tier.
- Rejects candidates without a valid reverse quote or with estimated round-trip quote loss above 5%; live execution also checks quote deterioration and a 1.5% maximum reported price impact.
- Uses Jupiter Swap API V2 Meta-Aggregator `/order` + `/execute` for wallet-signed buys and sells. Jupiter documents partial wallet signing for JupiterZ orders, where the market maker supplies its own additional signature during execution.
- Records confirmed buys in the persistent position ledger. Bot-managed exits quote each open position against USDC and submit a Swap V2 sale at the configured 15% stop-loss or 30% take-profit threshold.
- Persists ambiguous buy and sell attempts, including submitted sell signatures, and blocks automatic retries when an execution outcome is unknown. A sell retry requires the exact persisted signature to report a finalized transaction failure plus an independent wallet balance equal to the original reserved token amount; missing signatures, missing history, successful signatures, or malformed status remain locked for reconciliation.
- Persists risk and order-intent ledgers and fails closed when persisted state is malformed.
- Tracks mark freshness, unrealized P&L, portfolio drawdown from position high-water marks, and a bounded realized-close ledger. Reports distinguish lifetime tracked P&L baseline, recent trade sample win rate, unrealized P&L, and stale marks.
- Calibrates bullish, bearish, and neutral model-entry buckets from confirmed closed trades only when the entry prediction and realized P&L are present; legacy trades without prediction evidence are excluded.
- Collects optional read-only Solana RPC evidence for mint-authority/freeze-authority changes, large holder balance movements (at least 5% of reported mint supply), and explicitly parsed DEX liquidity-removal instructions.
- Builds wallet-link evidence only when distinct token-account owners share a transaction fee payer in observed token-account history; links are risk indicators, not proof of common ownership.
- Calculates pairwise Pearson return correlations from timestamp-aligned GeckoTerminal hourly OHLCV candles (minimum 8 aligned hourly returns); missing or misaligned history remains unavailable rather than being guessed.
- Reports per-provider status, observation counts, and on-chain/market-data freshness. Optional intelligence feeds are diagnostics-only and do not alter scanner eligibility, position sizing, quote preflight, or execution.

## Performance intelligence and position health

- Closed-trade performance is grouped only by explicit entry-strategy labels and uses confirmed realized P&L; unlabelled trades remain unattributed and small samples are not ranked.
- Position health is an advisory score based on executable mark availability, sell-quote impact, liquidity warnings/shocks, drawdown, and pending-exit state.
- Entry failure diagnosis separates scanner rejections, quote-preflight rejections, and live execution outcomes so a quote pass is never mistaken for a confirmed buy.
- Trailing profit protection uses executable sell values and progressively tightens the peak drawdown trigger from the existing 8% base to 6% after a 30% peak gain, 5% after 60%, and 4% after 100%.
- Strategy testing combines shadow/tournament research with realized closed-trade outcomes. It does not automatically promote strategies or claim historical replay without timestamped historical candidate data.

All performance and strategy diagnostics are advisory. Existing token-safety, quote, portfolio, ambiguous-order, and confirmed-fill controls remain authoritative. No change is made to the $20 position size, five-position limit, $100 exposure cap, or $50 daily loss shutdown.
## Advanced intelligence providers

The optional advanced-intelligence provider is enabled when `SOLANA_RPC_URL` or `HELIUS_API_KEY` is configured, or when `PREDATOR_X_ADVANCED_INTELLIGENCE_ENABLED=true` is explicitly set. It prefers `SOLANA_RPC_URL` and falls back to the Helius mainnet RPC endpoint when only `HELIUS_API_KEY` is present. No wallet private key is sent to these read-only data requests.

- Solana RPC checks up to 4 approved candidate mints per run, reads recent mint/pool signatures, up to 5 largest token accounts per mint, and a bounded sample of recent transactions. The scanner caps candidate history requests and does not enumerate the full chain.
- Liquidity removals are reported only when the RPC provider returns a recognized parsed DEX instruction from the allowlist and the transaction includes the selected pool address. Unsupported or unparsed DEX instructions are not guessed; the feed can therefore miss removals.
- Authority-change events are based on parsed `setAuthority` instructions. Large-holder movements require a transaction balance delta of at least 5% of the reported mint supply. This is a bounded monitoring sample, not a complete index of all holders or transactions.
- Wallet links require observed shared fee-payer evidence across distinct top-holder token accounts. The report explicitly warns that shared funding is not proof of common ownership or coordination.
- GeckoTerminal hourly candles are matched by timestamp before Pearson correlations are calculated. At least 8 aligned hourly returns are required; these are historical co-movement diagnostics, not causal relationships or forecasts.
- Provider failures, missing credentials, stale evidence, unsupported instruction formats, and insufficient history are surfaced as unavailable/unknown. No optional feed can create an entry approval or override an existing risk gate.

The run report exposes these results under `advancedIntelligence.providerHealth`, `walletNetwork`, `onChainEvents`, and `portfolioExposure.highCorrelationPairs`.


## Sell execution reliability and operations dashboard

- The independent position monitor checks open positions on its scheduled five-minute workflow and evaluates executable sell quotes; it is not a continuous on-chain stop order.
- Exit triggers use explicit priority: manual exit, liquidity shock, hard stop-loss, confirmed momentum-drawdown exit, trailing-profit, maximum hold, stagnant-loss, then full-position take-profit. A higher-priority full exit wins when multiple conditions coincide.
- The early momentum-drawdown exit sells the full position once executable P&L is at or below -8% and a consecutive executable Jupiter sell quote confirms the mark is still falling at least four minutes after the prior mark. The existing 15% hard stop-loss remains unchanged and takes priority. Missing mark history never triggers this early exit.
- Proven pre-submission Jupiter sell failures are recorded in the persistent risk ledger and retried only on a later monitor cycle with bounded backoff (5 minutes, then 15 minutes). Ambiguous submitted sells are not treated as ordinary failures: the exact persisted signature must have a finalized failure status and the independent wallet balance must still equal the reserved amount before retry is allowed. After three definitive pre-submission failures, automated retries stop and the position is flagged for operator review.
- Ambiguous submissions remain locked. They are never blindly retried; retry is allowed only after finalized block-height expiry and unchanged wallet token balance prove no fill.
- The sell watchdog reports triggered exits, confirmed full/partial sells, definitive failures, retry backoff/exhaustion, ambiguous locked exits, unavailable marks, and triggered exits that were not executed.
- Confirmed sell output is recorded in exact raw USDC units. Read-only USDC balance snapshots before and after the monitor run provide a wallet-level delta check; unrelated wallet transfers can cause a mismatch, so this is a reconciliation signal rather than per-transaction proof.
- Partial sales are disabled. Every bot-managed sell requests the full remaining raw token balance, then verifies the wallet balance is exactly zero before closing the position ledger. The monitor then verifies the persisted remaining token amount/cost basis against a fresh read-only wallet token balance; mismatches or unavailable reads are surfaced and block new entries for operator review. A confirmed sell is not treated as realized until the ledger accepts the exact exit reservation and transaction ID.
- A sell-operation attention state blocks new entries while position exits continue to be monitored. This does not change the $20 position size, five-position limit, $100 exposure cap, or $50 daily loss shutdown.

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

The project uses Jupiter Swap API V2 for wallet-signed buys and bot-managed sells. The scheduled GitHub Actions workflow is configured for approximately five-minute intervals, but GitHub schedules are best-effort and are not continuous monitoring. The latest run report is the source of truth for the most recent observed scan, confirmed orders, open positions, and P&L; it can become stale between runs.

A 15% stop-loss is a trigger target, not a guaranteed maximum loss. Prices can move sharply between checks, and failed, delayed, or illiquid exits can worsen the realized result. The $50 daily-loss setting blocks new entries; it cannot cap losses on existing positions.

CI validates code behavior, not real fills, wallet balances, security, or profitability. A confirmed fill must be supported by Jupiter execution confirmation and the transaction signature in the run report. A token passing screening is not proof that it is safe or will remain sellable.

## Jupiter Swap V2 flow

1. The scanner and quote-only preflight evaluate candidates without signing.
2. The bot rechecks token safety and reserves exactly $20 of exposure.
3. Jupiter Swap V2 `/order` returns the transaction. The configured wallet signs its own required signature; Jupiter completes any JupiterZ market-maker signature during `/execute`.
4. The bot records a position only after Jupiter reports a confirmed successful swap.
5. Each scheduled run quotes open positions against USDC. At the stop-loss or take-profit threshold, it requests a fresh taker order and executes the sale through `/execute`.
6. Ambiguous execution outcomes are held for reconciliation and never blindly retried. Expiry alone is insufficient: the bot requires a persisted signature, finalized failure status, and exact unchanged wallet token balance before retrying an ambiguous sell.

The implementation does not register a Trigger vault, transfer funds to a vault, or use the old OTOCO deposit-craft flow.

## Free infrastructure

The scheduled scanner uses GitHub Actions and public/free data endpoints. Free-tier rate limits and scheduled-run delays apply. Do not add paid services without owner approval.

## Secrets

Set these only in GitHub Actions repository secrets. Never commit or paste them into source files:
- `BS58_PRIVATE_KEY`
- `EXPECTED_WALLET`
- `JUPITER_API_KEY`
- Optional: `SOLANA_RPC_URL` (or `HELIUS_API_KEY` for the configured Helius RPC fallback)

Never print or expose a wallet recovery phrase or private key. If a recovery phrase has ever been exposed, treat that wallet as compromised and do not fund it.


## Predator X 10.0 — scanner and selection engine

Candidate pair selection is quality-first rather than highest-volume-first. It considers pool depth, 24-hour turnover, transaction activity, buy pressure across daily/hourly/six-hour windows, quote-token quality, and abnormal volume-to-liquidity turnover. The candidate score is bounded to 100 and includes explicit downside, chase, selling-pressure, turnover, and trend-conflict penalties. Existing volume-tier eligibility and all preflight/risk safeguards remain separate hard gates; ranking cannot make a rejected token eligible.

## Adaptive learning v3 — validated ranking only

The bounded online model uses 15 normalized market features, including six-hour confirmation, trend alignment, downside risk, and buy-pressure consistency. It learns only from confirmed closed-trade outcomes in the persistent ledger. It requires at least 20 new v3 training closes and ramps confidence through 60; legacy v1/v2 sample counts are retained for audit but do not count toward v3 confidence. Learning only changes ranking among already eligible candidates and cannot alter eligibility, sizing, preflight, or exits. No predictive accuracy or profitability is claimed before sufficient out-of-sample live outcomes.


### Model validation and diagnostics

Every newly confirmed position stores the model's prediction and confidence as they existed at entry. When the position closes, those frozen entry-time predictions are compared with the realized outcome. Adaptive ranking confidence is discounted when those out-of-sample directional predictions are weak; today's model is never used to retroactively score an old trade. The run report includes the top-ranked candidate explanations, score ranges, model confidence, and prediction-validation statistics. Missing legacy prediction records do not count as validated predictions.

## Patch 16 quality controls

- Scanner price-change windows are treated as unknown when the provider omits or malforms them; missing 5m, 1h, 6h, or 24h movement data blocks eligibility instead of being silently converted to zero.
- Token discovery now supplements DexScreener with Jupiter Token API recent, top-traded, top-trending, and top-organic-score feeds across 5m/1h/6h/24h intervals (up to 100 results per category feed), paced serially at the documented free-tier request rate.
- Discovery retries transient rate-limit and server failures, honors a bounded Retry-After value, and stops retrying permanent client errors.
- Holder concentration checks require reported holder identities, reject duplicate account rows, and calculate the largest ten reported accounts independent of provider sort order.
- Live buys force a fresh Jupiter/RugCheck mint audit after quote preflight and immediately before requesting the executable order. Cached audit results are not accepted as the final live-entry recheck.
- The executor revalidates the exact order request/response binding, validates transaction base64 and size, and confirms the serialized transaction fee payer matches the configured taker wallet before signing or submitting.
- Live buy candidates must still be scanner-eligible at execution time, and duplicate preflight entries for the same mint are collapsed to one attempt.
- Confirmed positions retain the model's frozen entry-time prediction and confidence in the close ledger, allowing directional validation against the actual closed-trade outcome.
- Learning labels and cumulative model statistics are bounded against extreme finite P&L values; actual accounting remains unchanged in the risk ledger.
- Pending risk reservations accept valid partial actual costs on restart, and confirmed submission states cannot be downgraded to ambiguous states.

- Risk management blocks new entries when any existing position has not received a fresh mark for more than ten minutes; exit monitoring continues independently so stale marks cannot silently justify adding exposure.
- Automated tests include real local VersionedTransaction signing fixtures, mismatched fee-payer rejection, fresh audit behavior, missing market-window handling, retry semantics, and end-to-end entry-prediction validation.

These controls improve engineering safeguards; they do not establish token safety, guaranteed execution, or profitability. Patch 16 remains a draft until all subsystem reviews and adversarial/integration checks are complete.


## Patch 16 hardening

- Treats missing or malformed 5-minute, 1-hour, 6-hour, or 24-hour price-change windows as unknown and ineligible; missing market data is never silently converted into neutral momentum.
- Retries transient discovery HTTP failures (rate limits and server errors) with bounded backoff and Retry-After handling; permanent client errors are not retried.
- Forces a fresh Jupiter/RugCheck token audit immediately before a live order instead of relying on a prior cached screening result.
- Requires complete holder identities, rejects duplicate reported holder accounts, and calculates top-ten concentration from the ten largest reported accounts even when provider ordering is inconsistent.
- Validates the Jupiter order envelope, requested mints and input amount, signer/fee-payer identity, transaction encoding and serialized size before signing.
- Validates the canonical 64-byte base58 transaction signature and positive actual input/output amounts before recording a confirmed execution.
- Persists the learning prediction and confidence frozen at entry, then measures those predictions against the confirmed closed-trade result. Extreme P&L ratios are bounded before they can distort the learning model.
- Keeps pending-entry state monotonic and restart-safe, including partial actual spend and explicit handling of ambiguous submissions.

These controls improve software integrity; they do not establish that the bot is profitable, that provider reports are complete, or that live execution will always succeed.


## Patch 16 additional reliability work

- Authenticated Jupiter Token API discovery forwards the configured JUPITER_API_KEY header and retains the existing one-request-per-second pacing.
- Every discovery provider/query reports an explicit health state (healthy, partial, failed, disabled, or skipped for missing credentials), including zero-result feeds.
- Market-data batch failures are retained as structured coverage data instead of disappearing into console logs. Run reports now summarize failed/partial discovery sources and incomplete market-data batches.
- Jupiter /order and /execute requests have bounded timeouts that remain active through response-body parsing; a timeout after submission remains an ambiguous outcome and is not blindly retried.
- RugCheck liquidity summaries must identify the same mint as the requested audit, and malformed risk records fail closed.
- Risk-ledger mark updates validate all metadata before mutating in-memory P&L/drawdown state; future-dated marks are treated as stale and cannot authorize new exposure.
- Automated coverage now includes a full scanner path from discovery feeds through market-pair selection, eligibility, ranking, missing-pair rejection, and coverage reporting.

The latest completed full CI run passed 291/291 automated tests, 0 failures, and JavaScript syntax checks. Critical-path coverage measured 94.72% lines, 79.17% branches, and 94.76% functions. The CI coverage gates are now being raised to 90% lines, 78% branches, and 90% functions. These are engineering verification metrics, not proof of profitability.


## Patch 16 additional safeguards

- Jupiter Organic Score metadata is preserved from Token API discovery and used only as a secondary tie-breaker after the main quality score; it never overrides scanner eligibility or risk gates.
- Live input spend is checked in exact raw USDC units against the $20 ceiling, avoiding floating-point tolerance around the limit.
- The risk ledger will only close a position when the exact persisted Jupiter exit reservation matches the confirmed sell request.
- New entries are blocked unless the scanner can confirm complete market-data batch coverage; position exits continue independently.
- Automated tests now cover forged preflight attestations, malformed audit settings, future-dated positions, incomplete market-data shutdown, and exact exit-reservation matching.


## Per-candidate diagnostics and entry timing

Run reports include a bounded per-mint decision trace joining scanner candidates, quote-preflight outcomes, and live-execution outcomes. Quote-only approval is explicitly not a fill; confirmed buys require the executor's confirmed status and transaction signature. The entry-timing classifier distinguishes early momentum confirmation from developing, extended, and late conditions using volume, transaction, liquidity, and one-hour buy-pressure acceleration. This is ranking/reporting intelligence only: it does not bypass scanner eligibility, token safety, quote checks, persistent risk limits, or execution controls.

The position monitor already wires a trailing-profit exit into its sell-signal decision: it activates after a 12% peak gain and triggers after an 8% drawdown from the position high-water value. This is additional to, not a replacement for, the existing 15% stop-loss and 30% take-profit triggers. Scheduled monitoring can still miss fast moves; no exit threshold guarantees a maximum loss or a realized profit.


## Wallet reconciliation, provider health, and learning quality

Position monitoring records read-only on-chain token-balance comparisons against the persistent position ledger. Reports distinguish exact matches, wallet surplus, and ledger shortfalls with raw-unit deltas; a shortfall still blocks quote/sell processing rather than silently rewriting the ledger. Pending orders remain fail-closed until an authoritative outcome is proven. Wallet reconciliation is diagnostic only and never mutates token balances or risk-ledger quantities.

Run reports classify discovery and market-data provider health, including failed/skipped feeds, failed batches, malformed pairs, and coverage completeness. Incomplete market data remains a hard block on new entries while position exits continue. The learning report exposes training examples remaining, model confidence, out-of-sample directional and balanced accuracy, and the quality factor applied to learning. Learning continues to use confirmed closed trades only and cannot override eligibility, sizing, preflight, or exits.

## Manual wallet-sale detection

- The position monitor now recognizes when the configured wallet holds fewer tokens than the risk ledger records and reports `MANUAL_WALLET_SALE_OR_BALANCE_CHANGE_DETECTED` instead of a generic unavailable mark.
- The affected position is held with `HELD_NO_RETRY`; the bot will not submit another sell against a stale token amount.
- The report includes the verified raw wallet balance and a proportional remaining-cost estimate for operator context, but explicitly leaves the risk ledger unchanged.
- A balance reduction alone cannot prove a Phantom sale: transfers, burns, account changes, and pending transactions can also reduce the balance. Sale proceeds and realized P&L must not be fabricated. Full automatic ledger reconciliation requires a confirmed wallet transaction-history match before the remaining quantity/cost basis or realized proceeds are committed.

## Advanced intelligence integration audit

Each run report now includes `advancedIntelligence.integrationStatus`, which separately reports whether wallet-graph, portfolio-exposure, correlation, on-chain-event, signal-outcome, and alternative-route inputs actually arrived for that run. Missing feeds are explicitly marked `NO_DATA`; an implemented analysis function is not counted as an active provider integration. The report also states whether each output currently affects entry/exit gates, sizing, ranking, or only diagnostics. Market-regime analysis remains a separate active ranking and entry-gate component.

Current implementation boundaries: the scanner's scheduled GitHub Actions workflow runs approximately every five minutes rather than continuously; target position size remains fixed at $20; and the Jupiter Swap V2 order response controls the actual execution route. Route ranking, wallet-graph analysis, portfolio correlations, and on-chain event analysis must not be described as live decision-making until their upstream feeds and policy wiring are verified. This audit is observability only and does not weaken eligibility or risk controls.
