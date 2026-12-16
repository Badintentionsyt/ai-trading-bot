# Read-only balance verification

`read-only-balance-checker.js` reads native SOL and USDC balances for both the Phantom wallet and the registered Jupiter Privy vault.

- Confirms the vault's `userPubkey` matches the expected wallet before making RPC balance reads.
- Uses Solana JSON-RPC read calls only: `getBalance` and `getParsedTokenAccountsByOwner`.
- Aggregates USDC token accounts using integer raw amounts.
- Never registers a vault, creates/signs/submits a transaction, transfers funds, or creates an order.
- Default RPC is PublicNode's free, keyless Solana mainnet endpoint (`https://solana-rpc.publicnode.com`); `SOLANA_RPC_URL` can override it. It is shared and rate-limited, with no uptime guarantee.
- A zero balance is a valid result; unavailable or malformed data fails closed rather than being treated as zero.

This is a balance snapshot, not an available-to-trade calculation. Active Trigger orders, reserved amounts, rent, token restrictions, and network changes must be reconciled separately before any execution can be considered.
