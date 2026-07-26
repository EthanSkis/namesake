// Automated SOL settlement (backend signer). Runs from a per-minute cron
// sweep: pays sellers on released escrows and refunds buyers on refunds,
// signing from the operator's escrow wallet. Safe no-op until the operator
// sets the ESCROW_SECRET_KEY secret. Gated by a shared cron secret.
import { Connection, Keypair, PublicKey, Transaction, SystemProgram } from '@solana/web3.js';
import bs58 from 'bs58';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const FEE_RATE = 0.025;
const DEFAULT_RPC: Record<string, string> = {
  devnet: 'https://api.devnet.solana.com',
  mainnet: 'https://api.mainnet-beta.solana.com',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });

const db = (path: string, init: RequestInit = {}) =>
  fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });

function loadKeypair(raw: string): Keypair {
  raw = raw.trim();
  if (raw.startsWith('[')) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  return Keypair.fromSecretKey(bs58.decode(raw));
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const secretRow = (await (await db(`app_secrets?key=eq.cron_secret&select=value`)).json())[0];
  if (!secretRow || req.headers.get('X-Cron-Secret') !== secretRow.value) return json({ error: 'unauthorized' }, 401);

  const rawKey = Deno.env.get('ESCROW_SECRET_KEY');
  if (!rawKey) return json({ ok: true, skipped: 'ESCROW_SECRET_KEY not set' });
  let signer: Keypair;
  try { signer = loadKeypair(rawKey); } catch (_) { return json({ error: 'ESCROW_SECRET_KEY invalid' }, 500); }

  const cfg = (await (await db('app_config?id=eq.1&select=*')).json())[0];
  const chain = cfg?.escrow_chain || 'devnet';
  const rpcUrl = (cfg?.solana_rpc || '').trim() || DEFAULT_RPC[chain];
  const escrowWallet = (cfg?.escrow_wallet || '').trim();
  if (signer.publicKey.toBase58() !== escrowWallet) {
    return json({ error: 'ESCROW_SECRET_KEY does not match app_config.escrow_wallet' }, 500);
  }
  const conn = new Connection(rpcUrl, 'confirmed');

  const rows = await (await db(
    'escrows?payout_status=eq.unpaid&status=in.(completed,refunded)&payment_signature=not.is.null' +
    '&select=id,status,paid_lamports,seller_id,payment,name&limit=10')).json();

  const result = { processed: 0, sent: 0, refunded: 0, skipped: 0, failed: 0, errors: [] as string[] };

  for (const e of rows as any[]) {
    const claim = await db(`escrows?id=eq.${e.id}&payout_status=eq.unpaid`, {
      method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ payout_status: 'sending' }),
    });
    const claimed = await claim.json();
    if (!Array.isArray(claimed) || !claimed.length) continue;
    result.processed++;

    try {
      let recipient = ''; let lamports = 0; let done = 'sent';
      if (e.status === 'completed') {
        const prof = (await (await db(`profiles?id=eq.${e.seller_id}&select=payout_addr`)).json())[0];
        recipient = (prof?.payout_addr || '').trim();
        lamports = Math.floor(Number(e.paid_lamports) * (1 - FEE_RATE));
        if (!recipient) { await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: 'skipped', payout_error: 'seller has no payout address' }) }); result.skipped++; continue; }
      } else {
        recipient = String(e.payment?.from || ''); lamports = Number(e.paid_lamports); done = 'refunded';
        if (!recipient) { await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: 'skipped', payout_error: 'no buyer address to refund' }) }); result.skipped++; continue; }
      }

      let toPk: PublicKey;
      try { toPk = new PublicKey(recipient); } catch (_) { await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: 'failed', payout_error: 'invalid recipient address' }) }); result.failed++; continue; }

      const bal = await conn.getBalance(signer.publicKey);
      if (lamports <= 0 || lamports > bal - 5000) { await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: 'failed', payout_error: `insufficient escrow balance (have ${bal}, need ${lamports})` }) }); result.failed++; continue; }

      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: signer.publicKey, recentBlockhash: blockhash })
        .add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: toPk, lamports }));
      const sig = await conn.sendTransaction(tx, [signer]);
      await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');

      await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: done, payout_signature: sig, payout_at: new Date().toISOString(), payout_error: null }) });
      if (done === 'sent') result.sent++; else result.refunded++;
    } catch (err) {
      await db(`escrows?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ payout_status: 'failed', payout_error: String((err as Error).message || err).slice(0, 300) }) });
      result.failed++; result.errors.push(String((err as Error).message || err).slice(0, 200));
    }
  }
  return json({ ok: true, ...result });
});
