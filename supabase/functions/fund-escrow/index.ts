// Verifies a buyer's on-chain SOL payment, then creates the escrow.
// Dependency-free (raw JSON-RPC + REST) to stay within edge memory limits.
// The browser is never trusted for "was I paid": this function fetches the
// transaction from a Solana RPC and confirms it actually transferred at least
// the expected lamports to the operator's escrow wallet before unsealing.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const DEFAULT_RPC: Record<string, string> = {
  devnet: 'https://api.devnet.solana.com',
  mainnet: 'https://api.mainnet-beta.solana.com',
};
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const db = (path: string, init: RequestInit = {}) =>
  fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });

async function solUsd(): Promise<number> {
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
    if (r.ok) { const j = await r.json(); if (j?.solana?.usd) return Number(j.solana.usd); }
  } catch (_) { /* fall through */ }
  const r2 = await fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot');
  const j2 = await r2.json();
  return Number(j2.data.amount);
}

async function rpc(url: string, method: string, params: unknown[]) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  return j.result;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  let body: any;
  try { body = await req.json(); } catch (_) { return json({ error: 'bad request' }, 400); }
  const listingId = String(body.listing_id || '');
  const claimCode = String(body.claim_code || '');
  const signature = String(body.signature || '');
  if (!listingId || !claimCode || !signature) return json({ error: 'listing_id, claim_code and signature are required' }, 400);
  if (claimCode.length < 16) return json({ error: 'invalid claim code' }, 400);
  if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) return json({ error: 'invalid signature format' }, 400);

  // Operator config (server-trusted).
  const cfgRes = await db('app_config?id=eq.1&select=*');
  const cfg = (await cfgRes.json())[0];
  const escrowWallet = (cfg?.escrow_wallet || '').trim();
  const chain = cfg?.escrow_chain || 'devnet';
  const rpcUrl = (cfg?.solana_rpc || '').trim() || DEFAULT_RPC[chain];
  const tolBps = Number(cfg?.price_tolerance_bps ?? 500);
  if (!escrowWallet || !B58.test(escrowWallet)) return json({ error: 'on-chain payments are not configured' }, 400);

  // Replay protection / idempotency.
  const exRes = await db(`escrows?payment_signature=eq.${signature}&select=id`);
  const ex = await exRes.json();
  if (Array.isArray(ex) && ex.length) return json({ escrow_id: ex[0].id, already: true });

  const lRes = await db(`listings?id=eq.${listingId}&select=id,price_usd,status`);
  const listing = (await lRes.json())[0];
  if (!listing) return json({ error: 'listing not found' }, 404);
  if (listing.status !== 'active') return json({ error: 'listing is no longer available' }, 409);

  // Server decides the expected amount — never the client.
  let rate: number;
  try { rate = await solUsd(); } catch (_) { return json({ error: 'price feed unavailable, try again' }, 503); }
  if (!(rate > 0)) return json({ error: 'price feed unavailable' }, 503);
  const expectedLamports = Math.round(Number(listing.price_usd) / rate * 1e9);
  const minLamports = Math.floor(expectedLamports * (1 - tolBps / 10000));

  // Fetch the transaction (a few retries in case it is still propagating).
  let tx: any = null;
  for (let i = 0; i < 5; i++) {
    tx = await rpc(rpcUrl, 'getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    if (tx) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!tx) return json({ error: 'transaction not found yet — wait for confirmation and retry' }, 409);
  if (tx.meta?.err) return json({ error: 'payment transaction failed on-chain' }, 402);

  // Sum lamports transferred to the escrow wallet (top-level + inner ixs).
  let paid = 0; let from = '';
  const scan = (ixs: any[]) => {
    for (const ix of ixs || []) {
      const p = ix?.parsed;
      if (ix?.program === 'system' && p?.type === 'transfer' && p?.info?.destination === escrowWallet) {
        paid += Number(p.info.lamports || 0);
        if (!from) from = String(p.info.source || '');
      }
    }
  };
  scan(tx.transaction?.message?.instructions);
  for (const inner of tx.meta?.innerInstructions || []) scan(inner.instructions);

  if (paid < minLamports) return json({ error: `insufficient payment: got ${paid} lamports, need ${minLamports}` }, 402);

  const payment = {
    method: 'chain', chain: 'solana', signature, from,
    network: chain === 'mainnet' ? 'Solana Mainnet' : 'Solana Devnet',
    url: `https://explorer.solana.com/tx/${signature}${chain === 'mainnet' ? '' : '?cluster=devnet'}`,
  };

  const fRes = await db('rpc/fund_escrow_internal', {
    method: 'POST',
    body: JSON.stringify({
      p_listing_id: listingId, p_claim_code: claimCode, p_payment: payment,
      p_signature: signature, p_lamports: paid, p_payout_status: 'unpaid',
    }),
  });
  if (!fRes.ok) {
    const e2 = await (await db(`escrows?payment_signature=eq.${signature}&select=id`)).json();
    if (Array.isArray(e2) && e2.length) return json({ escrow_id: e2[0].id, already: true });
    let msg = 'could not create escrow';
    try { msg = (await fRes.json()).message || msg; } catch (_) {}
    return json({ error: msg }, 400);
  }
  const eid = await fRes.json();
  return json({ escrow_id: eid, paid_lamports: paid });
});
