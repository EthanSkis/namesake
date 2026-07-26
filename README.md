# Namesake

An escrowed marketplace for social / gaming **accounts**, where the handle is
the product and the login credentials are delivered through escrow. Buyers pay
into escrow, the seller's sealed credentials unseal to the buyer at the same
moment, and funds "release" once the buyer confirms (or after a 24h inspection
window).

- **Browsing and buying are open to everyone — no account required.**
- **Only sellers need an account** (Supabase Auth) to list.
- **On-chain payments are real SOL transfers** signed in Phantom (Solana devnet
  by default).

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
| `ESCROW_WALLET` | Platform **Solana** address (base58) that receives buyer payments. **Operator-only** — not editable from the UI, so no user can redirect escrow payments. Empty ⇒ on-chain payment disabled (demo path still works). |
| `ESCROW_CHAIN` | `devnet` (default, real on-chain SOL transfers with valueless devnet SOL) or `mainnet`. |
| `SOLANA_RPC` | Optional RPC endpoint override. Empty ⇒ the public endpoint for the cluster. |
| `ALLOW_MAINNET` | Gate for real-SOL payments. Off by default. |
| `REQUIRE_CONFIRMATION` | Wait for the payment to confirm on-chain before escrow funds. |

## Accounts & identity

- **Sellers** sign in with email + password and a unique username. Listing,
  sales, payout address, and dispute resolution require a seller account.
- **Buyers have no account.** Each purchase mints a 256-bit **claim code** stored
  in the buyer's browser (`localStorage`). It's the buyer's only key to view the
  delivered login, release the escrow, or open a dispute — so a purchase lives in
  the browser/profile it was made from. The server stores only the code's
  SHA-256, never the code itself.

## How credentials stay safe

A seller's login must reach **only** the buyer who funds escrow. That's enforced
in the database, not the client:

- `listing_secrets` — sealed credentials for a live listing. RLS allows **only
  the owning seller** to read them.
- On funding, `fund_escrow` (a `SECURITY DEFINER` RPC) moves the credentials into
  `escrow_secrets`, stamps the escrow with the buyer's claim-code hash, and
  deletes them from the listing.
- `escrow_secrets` has RLS enabled with **no policy** — no client can read it
  directly. Credentials come back only from `guest_get`, which requires the
  matching claim code. The seller can never read the delivered login.
- Seller actions (`create_listing`, `delist_listing`, `set_payout`,
  `resolve_dispute`) authorize with `auth.uid()`; buyer actions (`guest_get`,
  `guest_release`, `guest_dispute`) authorize with the claim code. Clients have
  **no direct write access** to any table.
- A `pg_cron` job auto-releases escrows past their 24h inspection window.

## On-chain payments (SOL)

Choosing Phantom at checkout builds a SOL transfer to `ESCROW_WALLET`, signs it
in the wallet, submits it to the configured cluster, and waits for on-chain
confirmation before the escrow funds and credentials unseal. Devnet is the
default so this is real crypto rails with no money at risk. Prices are entered by
sellers in USD and can be displayed in SOL (default), USD, or other currencies.

**Limitation:** this is a frontend-only build with no automated payout —
"release" records the outcome but does not move SOL from the escrow wallet to the
seller. A production deployment needs an on-chain escrow program or a custodial
payout agent, which is why `ALLOW_MAINNET` is off by default.
