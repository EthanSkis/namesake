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

  /* ── Crypto / on-chain escrow ────────────────────
     ESCROW_WALLET is the platform address that receives buyer
     payments. This is a security-critical, operator-only setting —
     it is NOT editable from the UI, so a user can never redirect
     escrow payments to themselves. Leave it empty ('') to keep
     on-chain payment disabled (the demo/simulated path still works).
     Set it to an address YOU control to enable real payments. */
  ESCROW_WALLET: '',

  /* Target chain for on-chain payments:
       'sepolia' — real on-chain transactions signed & broadcast via
                   MetaMask, confirmed on-chain, using valueless test
                   ETH. Recommended: real crypto rails, no money at risk.
       'mainnet' — real Ether. Only meaningful with ALLOW_MAINNET.   */
  ESCROW_CHAIN: 'sepolia',

  /* Mainnet is gated off by default. This is a frontend-only build
     with no automated payout: funds paid into the escrow wallet
     cannot be released to sellers programmatically. Only enable
     mainnet if you operate a real arbiter / manual payout process
     and accept that responsibility. */
  ALLOW_MAINNET: false,

  /* Require the buyer's on-chain payment to be mined & successful
     before the escrow funds and credentials unseal. Keep true for
     real settlement guarantees; false would trust an unconfirmed tx. */
  REQUIRE_CONFIRMATION: true,
};
