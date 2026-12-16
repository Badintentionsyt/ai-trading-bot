# Predator X — Jupiter Trigger V2 integration notes

Status: wallet authentication and empty vault registration were verified. The scheduled workflow now invokes the gated OTOCO executor, but mainnet deposit-craft currently returns three required unsigned signer slots. The validator rejects this unknown signer layout; no deposit or order has been signed or submitted.

## Preferred entry/exit design: OTOCO

Jupiter documents OTOCO as a parent trigger that executes first and then activates a take-profit/stop-loss OCO pair on the output tokens. This is a better fit than a separate market buy followed by a later OCO deposit because the child OCO is part of the same Trigger order lifecycle.

1. Keep USDC in the registered Privy vault as the order's input asset.
2. Craft a price deposit with `orderType: "price"` and `orderSubType: "otoco"`.
3. Sign the deposit transaction only after exact transaction review and explicit approval.
4. Submit an OTOCO order with USDC as `inputMint`, the candidate token as `outputMint`, and that token as `triggerMint`.
5. Set `triggerCondition: "below"` and `triggerPriceUsd` to the desired entry level. Jupiter's parent order buys when the token price crosses below that level.
6. Configure the child TP/SL levels and explicit slippage settings. After the parent fills, Jupiter activates the OCO pair on the acquired token.
7. Verify `depositConfirmed` and active order history before recording the position as protected.

The OTOCO planner in `jupiter-trigger-otoco.js` uses the user's fixed $20 maximum order and computes the existing +30% take-profit / -15% stop-loss from the configured trigger price. These are reference levels based on the trigger price, not a promise that the actual parent fill occurs at exactly that price. Slippage settings are deliberately not guessed; they must be chosen and reviewed before any live order.


## Two-phase OTOCO approval and deposit-craft validation

- `jupiter-trigger-otoco-executor.js` now separates preparation from submission. `prepare()` obtains and validates an unsigned deposit draft, checks the wallet-owned USDC source account through confirmed RPC, and returns a human-readable review plus an approval hash. It does not sign or create an order.
- The approval hash commits to the exact unsigned serialized transaction bytes, deposit request ID, vault, wallet, source account, raw USDC amount, full OTOCO order payload, trigger/TP/SL prices, slippage values, and expiry. A plan hash alone is explicitly rejected.
- `submitPrepared()` accepts only the opaque in-memory handle created by `prepare()`, requires the exact review hash and explicit confirmation, rechecks vault identity and source balance, and consumes the handle before signing/network submission to prevent retries. An uncertain submission must be reconciled, not replayed.
- The prepared handle and unsigned transaction remain in process memory only. No private key, signed transaction, or approval state is written to the repository or trading ledger.

### Deposit-craft response validation (local only)

- `jupiter-trigger-deposit.js` validates the response shape returned by Jupiter's OTOCO `POST /deposit/craft` without making that request itself.
- It binds the response to the expected wallet fee payer, already-registered vault receiver, USDC mint, exact raw amount, six USDC decimals, request ID, and both token-account addresses.
- It deserializes the returned base64 VersionedTransaction and rejects an unexpected fee payer, unsupported signer count, malformed transaction, any pre-signed transaction, and any message that uses address lookup tables (which are not yet supported).
- It decodes the supported SPL Token TransferChecked instruction and verifies the exact USDC mint, amount, vault-associated destination, wallet authority, expected source account, and required signer/writable privileges. Associated-token-account creation is restricted to the expected wallet, vault, mint, and token program. Unknown programs, direct System Program transfers, Token-2022 transfer instructions, and unsupported instruction forms fail closed.
- Before wallet signing, the executor now requires a confirmed RPC read of the source token account and verifies that it is an SPL USDC account owned by the expected wallet with at least the planned amount. The RPC verifier is injected; without it, signing fails closed.
- Tests use generated local keypairs, synthetic transactions, and a fake read-only RPC response. They do not contact Jupiter or use the configured wallet.
- This is still not authorization to sign. Exact human approval must bind the final deposit transaction bytes and complete order payload, not merely the OTOCO plan. The live executor is wired into the scheduled scanner. GitHub Actions currently sets the live switch and exact confirmation, but execution fails closed at the three-signer deposit transaction validation step.

## OCO alternative

A standalone OCO sells tokens already held in the vault into USDC. It is suitable for protecting an existing position that is already in the vault, but buying in Phantom first and then transferring/depositing leaves an unprotected interval. Do not use the separate-buy-then-deposit flow as the bot's default entry path.

## Verified API flow

Base URL: `https://api.jup.ag/trigger/v2`

- Authenticate with `POST /auth/challenge` and `POST /auth/verify`; use `authMode: "access_refresh"`.
- Resolve the vault with `GET /vault`; register only if absent.
- Craft deposit with `POST /deposit/craft`; the response includes an unsigned transaction and single-use `requestId`.
- Sign client-side, then pass `depositRequestId` and `depositSignedTx` to `POST /orders/price`.
- Monitor using `GET /orders/history?state=active` and reconcile completed records using `state=past`. The read-only client validates the documented `active` / `past` filters, sort fields, and sort directions. `getAllOrderHistory()` reads bounded pages (maximum 100 pages of up to 100 orders each), requests stable `created_at` ascending order, checks Jupiter's reported pagination total when present, and fails closed if the total changes, the returned count disagrees, or the configured page cap is reached.
- Use `jupiter-trigger-reconcile.js` to render a plan preview and classify matching parent OTOCO history. A filled parent is deliberately **not** marked protected: child OCO activation must be independently verified.
- Cancellation and withdrawal require a separate two-step signed flow.

## Read-only preview and reconciliation

- `buildOtocoPreview()` displays the wallet, token mint, USDC amount, entry/TP/SL trigger prices, slippage values, expiry, and custody model without creating a transaction.
- `reconcileOtocoHistory()` matches history by wallet, OTOCO type, and output mint; it distinguishes pending, open, executing, filled, cancelled, expired, and failed parents.
- Parent fill does not prove that both child exits are active. The reconciler classifies successful fill events by Jupiter's documented `orderContext` values (`buy_below` / `buy_above`, `take_profit`, `stop_loss`). It reports TP/SL fill observations separately. A child fill is labeled `EXIT_FILL_OBSERVED`, not active protection; an entry fill without an observed exit is labeled `ENTRY_FILLED_EXIT_STATUS_UNVERIFIED`. The public `exitProtection` field remains `NOT_VERIFIED_FROM_PARENT_HISTORY` until child OCO state is independently confirmed. Parent history alone cannot establish that both child OCO legs are currently active.
- `reconcileOtocoChildren()` and `trigger-otoco-child-check.js` read active and past price-order history and look for possible OCO child records with matching wallet, required vault identity, reverse mint direction, and timestamp (when available). Jupiter's documented history schema does not expose a parent-child ID, so every match remains `UNLINKED_CANDIDATE_NOT_PROVEN_CHILD`; even an open OCO candidate is not labeled verified protection. The manual GitHub Actions input `verify_otoco_children` runs this read-only review. It never creates, signs, submits, cancels, or withdraws transactions.

## Custody and operational risks

- Trigger V2 deposits are held in a Privy-managed vault, not in Phantom while an order is active.
- OTOCO reduces the gap between entry and activating the child exit pair, but it does not guarantee an exit price or fill.
- Trigger prices are not guaranteed execution prices. Slippage, liquidity collapse, market gaps, failed swaps, or API/keeper failures can produce a worse result or no fill.
- The $50 daily-loss setting only blocks new entries; it is not a hard maximum-loss guarantee.
- The five-minute GitHub Actions schedule is not a suitable live stop-loss monitor. Trigger's own order service handles the conditional order lifecycle, but the bot still needs reconciliation and alerting.

## Safety gates before live integration

- Keep the signer-layout validation fail-closed until all required signer roles are documented and independently verified. Do not enable signing of unknown additional accounts.
- Never sign a deposit or create/cancel/withdraw an order in a test.
- Keep wallet secrets in GitHub Actions secrets only; never print them.
- Verify wallet identity before any future signing.
- Require explicit approval for every transaction type and display exact input mint, output mint, amount, trigger price, TP, SL, expiry, and slippage before signing.
- Never treat a parent order as a protected token position until its fill and child OCO activation are confirmed.
- Keep the $20 trade cap, five-position cap, 15% stop, 30% take profit, and $50 daily-loss entry shutdown.

## Official references

- https://developers.jup.ag/docs/trigger/authentication
- https://developers.jup.ag/docs/trigger/deposit
- https://developers.jup.ag/docs/trigger/create-order
- https://developers.jup.ag/docs/trigger/order-history
- https://developers.jup.ag/docs/trigger/manage-orders


## Scheduled read-only order monitoring

The scheduled workflow now authenticates with a signed message (not a transaction), reads complete active and past Trigger V2 order history, and writes a sanitized `data/otoco-history-report.json`. The scanner also writes `data/latest-run-report.json` with candidate quote outcomes and explicit no-execution flags. These reports contain no private keys, JWTs, signed transactions, or raw deposit payloads.

The history report deliberately does not claim that an OCO record is a child of a particular OTOCO parent. Jupiter's documented history response does not provide a parent-child identifier. Jupiter documents that an OTOCO parent activates its TP/SL OCO pair only after the parent fills; a parent that expires or fails never activates the children. A parent fill in history is therefore not represented as independent proof that both child exit legs are currently active.


## Current mainnet blocker (2026-12-16)

The latest sanitized run report shows Jupiter `/deposit/craft` returning a VersionedTransaction with three required signer slots and all slots unsigned. The first signer is the configured wallet; the other signer identities/roles are not yet established. The deposit validator rejects any required signer count other than one, so the executor stops before signing or submitting. Do not relax this check or sign the transaction until Jupiter documents the additional signer roles and the exact instruction/account constraints are validated. No live deposit or order has been made.
