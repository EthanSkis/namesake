# Namesake — Supabase backend

Real on-chain SOL settlement for the Namesake escrow marketplace. The
browser is never trusted to say "I was paid": every payment is verified
on-chain server-side before an escrow is created or credentials unseal,
and payouts are signed by the operator's wallet from a scheduled job.

## Layout

```
supabase/
├── functions/
│   ├── fund-escrow/index.ts   # verify a buyer's SOL payment → create escrow (verify_jwt=true)
│   └── payout/                # sign & send seller payouts / buyer refunds (verify_jwt=false)
│       ├── index.ts
│       └── deno.json
└── migrations/
    └── 20260726_real_sol_settlement.sql   # config, secrets, escrow bookkeeping, RPCs, cron
```

## How money flows

**In (funding).** The client signs a SOL transfer to `app_config.escrow_wallet`
in Phantom and sends it. It then calls the `fund-escrow` function with just the
transaction **signature**. The function fetches that transaction from a Solana
RPC and confirms it actually transferred at least the expected lamports (listing
price ÷ live SOL/USD, within `price_tolerance_bps`) to the escrow wallet, is
confirmed, and has not been used before. Only then does it call
`fund_escrow_internal` (service-role only) to create the escrow and unseal the
login to the buyer's claim code. A client cannot forge this: `fund_escrow_internal`
is not executable by `anon`/`authenticated`.

**Out (settlement).** `pg_cron` calls the `payout` function every minute,
presenting the shared `cron_secret`. For each released escrow it pays the seller
(amount minus the 2.5% fee) to their `payout_addr`; for each refunded escrow it
returns the buyer's SOL to the paying address. A `sending` lock claimed
atomically prevents double-payment. It is a safe no-op until `ESCROW_SECRET_KEY`
is set.

## Activation (operator)

1. **Set the escrow wallet** (the address that receives buyer SOL):

   ```sql
   update public.app_config
     set escrow_wallet = '<YOUR_SOLANA_ADDRESS>',
         escrow_chain  = 'devnet',   -- or 'mainnet'
         demo_enabled  = false       -- turn off the simulated checkout path
     where id = 1;
   ```

2. **Give the payout job the wallet's secret key** (server-side only — never
   shipped to the browser). Accepts a JSON byte array or a base58 string:

   ```sh
   supabase secrets set ESCROW_SECRET_KEY='[12,34,...]'   # or a base58 secret
   ```

   The payout function refuses to run unless this key's public address matches
   `app_config.escrow_wallet`.

3. **Fund the escrow wallet with a little SOL** so it can pay network fees on
   payout transactions.

4. Deploy the functions (if not already):

   ```sh
   supabase functions deploy fund-escrow
   supabase functions deploy payout --no-verify-jwt
   ```

Until steps 1–2 are done, on-chain payments are disabled in the client
(the demo path remains available) and the payout sweep no-ops.

## Notes

- `app_secrets` has RLS enabled with **no policy** on purpose — only the
  service role can read the `cron_secret`. `app_config` is world-readable
  (settings only, no secrets).
- Public devnet RPC/faucet endpoints are rate-limited; set `app_config.solana_rpc`
  to a dedicated provider (Helius, QuickNode, Triton) for real traffic.
