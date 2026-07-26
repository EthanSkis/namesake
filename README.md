# Namesake

An escrowed marketplace for social / gaming **accounts**, where the handle is
the product and the login credentials are delivered through escrow. Buyers pay
into escrow, the seller's sealed credentials unseal to the buyer at the same
moment, and funds "release" once the buyer confirms (or after a 24h inspection
window).

This build has **real users** (Supabase Auth) and **real data** (Postgres with
row-level security), and supports **real on-chain payments** (MetaMask, Sepolia
testnet by default).

## Running locally

It's a static site — any static server works:

```bash
python -m http.server 4173
# open http://127.0.0.1:4173/index.html
```

(`launch.json` runs exactly this.)

## Configuration — `config.js`

All deploy-time settings live in `config.js`. These values are public by design:
the Supabase **anon** key is safe to ship to the browser because access is
enforced server-side by RLS and `SECURITY DEFINER` RPCs.

| Setting | Meaning |
| --- | --- |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | Backend project + publishable key. |
| `ESCROW_WALLET` | Platform address that receives buyer payments. **Operator-only** — not editable from the UI, so no user can redirect escrow payments. Empty ⇒ on-chain payment disabled (demo path still works). |
| `ESCROW_CHAIN` | `sepolia` (default, real on-chain tx with valueless test ETH) or `mainnet`. |
| `ALLOW_MAINNET` | Gate for real-Ether payments. Off by default. |
| `REQUIRE_CONFIRMATION` | Wait for the payment to be mined & successful before escrow funds. |

## Users

One account both buys and sells. The **Buyer / Seller** switch is just a view —
listings you create are yours, and you can't buy your own listing. Sign-up is
email + password with a unique username.

## How credentials stay safe

The whole point of the marketplace is that a seller's login must reach **only**
the buyer who funds escrow. That's enforced in the database, not the client:

- `listing_secrets` — sealed credentials for a live listing. RLS allows **only
  the owning seller** to read them.
- On funding, the `fund_escrow` RPC (runs as definer) moves the credentials into
  `escrow_secrets`, which RLS exposes to **only the buyer** of that escrow, and
  deletes them from the listing. The seller can never read the delivered login.
- Every state transition (`create_listing`, `fund_escrow`, `release_escrow`,
  `open_dispute`, `resolve_dispute`, `delist_listing`, `set_payout`) is a
  `SECURITY DEFINER` RPC that authorizes the caller with `auth.uid()`. Clients
  have **no direct write access** to any table.
- A `pg_cron` job auto-releases escrows past their 24h inspection window,
  server-side.

## On-chain payments

Choosing MetaMask at checkout signs and broadcasts a **real** transaction to
`ESCROW_WALLET`, then waits for on-chain confirmation before the escrow funds
and credentials unseal. Sepolia is the default so this is real crypto rails with
no money at risk.

**Limitation:** this is a frontend-only build with no automated payout —
"release" records the outcome but does not move funds from the escrow wallet to
the seller. A production deployment needs an on-chain escrow contract or a
custodial payout agent, which is why `ALLOW_MAINNET` is off by default.
