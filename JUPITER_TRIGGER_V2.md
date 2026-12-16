# Predator X — Jupiter Trigger V2 integration notes

Status: documentation verified; code remains plan-only. No authentication, wallet signing, deposit, order creation, cancellation, or withdrawal is performed by this repository's OCO planner.

## Verified API flow

Base URL: `https://api.jup.ag/trigger/v2`

1. Request a wallet challenge: `POST /auth/challenge`.
2. Sign the challenge message locally and verify: `POST /auth/verify`. Use `authMode: "access_refresh"`; the recommended access token lasts 15 minutes and the refresh token rotates.
3. Resolve the wallet's Privy-managed vault: `GET /vault`; only if no vault exists, register via `GET /vault/register`.
4. Craft the deposit: `POST /deposit/craft` with `orderType: "price"` and `orderSubType: "oco"`. This returns an unsigned transaction and a single-use `requestId`.
5. A wallet must sign the deposit transaction. The signed transaction and request ID are passed to `POST /orders/price` with `orderType: "oco"`, token input/output mints, token amount, trigger mint, TP price, SL price, and expiry.
6. Confirm the created order and monitor it through `GET /orders/history?state=active`.

## Current OCO parameters

- Input: the token being sold from the vault.
- Output: USDC.
- Trigger mint: the token being monitored.
- Take profit: entry price +30%.
- Stop loss: entry price -15%.
- Minimum deposit/order value: USD $10.
- Expiry is required and must be a future timestamp in milliseconds.
- TP price must be above SL price.
- The API accepts separate optional TP and SL slippage basis-point values. These must be deliberately configured before live use; leaving them out relies on Jupiter defaults and can materially affect execution.

## Custody and operational risks

- Trigger V2 deposits are held in a Privy-managed vault, not in the Phantom wallet while the order is active.
- OCO shares one deposit; when one leg fills, the other is cancelled automatically.
- Trigger prices are not guaranteed execution prices. Slippage, liquidity, failed swap attempts, or market gaps can produce a worse result or no fill.
- Cancellation is two-step: initiate cancellation, then sign and confirm the withdrawal transaction. A failed second step can leave funds awaiting withdrawal.
- An OCO created after a separate market buy leaves an unprotected interval between the buy and the confirmed vault deposit/order. The live design must explicitly address this gap; a five-minute GitHub Actions schedule is not an acceptable stop-loss monitor.

## Safety gates before any live integration

- Keep `autoBuy`, `autoSell`, and `liveTradingEnabled` false.
- Never register/fund a vault, sign a deposit, create/cancel an order, or submit a transaction as part of a test.
- Keep wallet secrets in GitHub Actions secrets only; never print them.
- Verify wallet identity before any future signing.
- Require an explicit, reviewed approval step for each transaction type.
- Verify active order history and vault balances before considering a position protected.
- Keep the configured $20 trade cap, five-position cap, and $50 daily-loss entry shutdown. These are not guaranteed maximum-loss limits.

## Official references

- https://developers.jup.ag/docs/trigger/authentication
- https://developers.jup.ag/docs/trigger/deposit
- https://developers.jup.ag/docs/trigger/create-order
- https://developers.jup.ag/docs/trigger/order-history
- https://developers.jup.ag/docs/trigger/manage-orders
