/* ═══════════════════════════════════════════════════
   NAMESAKE — deploy-time configuration
   These values are PUBLIC by design (the Supabase anon key is
   safe to ship to the browser; row-level security enforces access).
   Edit this file to point the app at your own backend / escrow wallet.
   ═══════════════════════════════════════════════════ */

window.NAMESAKE_CONFIG = {
  /* ── Supabase (real users + data) ────────────────
     URL and the publishable "anon" key. Access is governed by RLS
     policies and SECURITY DEFINER RPCs on the server, so this key
     grants nothing beyond what a signed-in user is allowed to do. */
  SUPABASE_URL: 'https://facixtwhwnufscuabdyb.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZhY2l4dHdod251ZnNjdWFiZHliIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwMTQ5NjIsImV4cCI6MjEwMDU5MDk2Mn0.zG6wqUsuB-AuUylSP68cnPSWpGxK_FjP6ZDhyoXIVLI',

  /* ── Crypto / on-chain escrow (Solana) ───────────
     IMPORTANT: the live escrow settings are stored SERVER-SIDE in the
     `app_config` table (escrow_wallet, escrow_chain, solana_rpc,
     demo_enabled) and are loaded from there at runtime. The values
     below are only first-paint fall-backs used before the database is
     reached; the database always wins. Change the real settings with:

       update public.app_config
         set escrow_wallet = '<YOUR_SOLANA_ADDRESS>',
             escrow_chain  = 'devnet',      -- or 'mainnet'
             demo_enabled  = false          -- turn off simulated pay
         where id = 1;

     A buyer's SOL is paid to escrow_wallet, then the `fund-escrow`
     Edge Function re-verifies the transaction on-chain (recipient,
     amount, confirmation, no replay) before any escrow is created —
     the browser can never mark a payment as received on its own.

     PAYOUTS ARE AUTOMATED: the `payout` Edge Function runs every
     minute (pg_cron) and pays released escrows to sellers / refunds
     to buyers, signing from the escrow wallet. It stays inert until
     the operator sets the wallet's secret key:

       supabase secrets set ESCROW_SECRET_KEY='[..64 bytes..]'   (or base58)

     Keep that key on the server ONLY. It is never shipped to the browser. */
  ESCROW_WALLET: '',

  /* First-paint fall-back cluster (app_config.escrow_chain overrides):
       'devnet'  — real on-chain SOL transfers with valueless devnet
                   SOL (recommended: real crypto rails, no money at risk).
       'mainnet' — real SOL. Only meaningful with ALLOW_MAINNET.       */
  ESCROW_CHAIN: 'devnet',

  /* First-paint fall-back RPC (app_config.solana_rpc overrides). Empty
     ⇒ the public endpoint for the selected cluster. Public endpoints
     are rate-limited; for real traffic use your own (Helius,
     QuickNode, Triton, …). */
  SOLANA_RPC: '',

  /* Mainnet is gated off in the client by default. Real SOL settles
     for real; only enable mainnet once you have funded the escrow
     wallet and set ESCROW_SECRET_KEY so automated payouts can run. */
  ALLOW_MAINNET: false,

  /* Require the buyer's SOL payment to be confirmed on-chain before
     handing the signature to the verifier. Keep true. */
  REQUIRE_CONFIRMATION: true,
};
