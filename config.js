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
     ESCROW_WALLET is the platform Solana address (base58) that
     receives buyer payments. Operator-only — NOT editable from the
     UI, so a user can never redirect escrow payments to themselves.
     Leave it empty ('') to keep on-chain payment disabled (the
     demo/simulated path still works). Set it to an address YOU
     control to enable real SOL payments. */
  ESCROW_WALLET: '',

  /* Target Solana cluster:
       'devnet'  — real on-chain SOL transfers with valueless devnet
                   SOL (recommended: real crypto rails, no money at risk).
       'mainnet' — real SOL. Only meaningful with ALLOW_MAINNET.       */
  ESCROW_CHAIN: 'devnet',

  /* Optional RPC endpoint override. Empty ⇒ the public endpoint for
     the selected cluster. Public endpoints are rate-limited; for real
     traffic use your own (Helius, QuickNode, Triton, …). */
  SOLANA_RPC: '',

  /* Mainnet is gated off by default. This is a frontend-only build
     with no automated payout: SOL paid into the escrow wallet cannot
     be released to sellers programmatically. Only enable mainnet if
     you operate a real arbiter / manual payout process. */
  ALLOW_MAINNET: false,

  /* Require the buyer's SOL payment to be confirmed on-chain before
     the escrow funds and credentials unseal. Keep true for real
     settlement guarantees. */
  REQUIRE_CONFIRMATION: true,
};
