-- ═══════════════════════════════════════════════════════════════════
-- Namesake — real-SOL settlement schema
--
-- Documents the database objects that back verified on-chain funding and
-- automated payouts. These were applied to the live project via the
-- Supabase MCP; this file is the reviewable, reproducible source of truth.
-- Safe to re-run (idempotent where practical).
-- ═══════════════════════════════════════════════════════════════════

create extension if not exists pgcrypto with schema extensions;   -- digest(), gen_random_bytes()
create extension if not exists pg_cron;                            -- scheduled payout sweep
create extension if not exists pg_net;                             -- http_post from cron

-- ── Operator config (publicly readable, operator-written) ──────────
create table if not exists public.app_config (
  id                 int primary key default 1,
  escrow_wallet      text not null default '',      -- base58 Solana address that receives buyer SOL
  escrow_chain       text not null default 'devnet', -- 'devnet' | 'mainnet'
  solana_rpc         text not null default '',       -- optional RPC override ('' ⇒ public endpoint)
  price_tolerance_bps int not null default 500,      -- accepted underpayment slack (basis points)
  demo_enabled       boolean not null default true,  -- allow the simulated (no-money) checkout path
  constraint app_config_singleton check (id = 1)
);
insert into public.app_config (id) values (1) on conflict (id) do nothing;

alter table public.app_config enable row level security;
drop policy if exists app_config_read on public.app_config;
create policy app_config_read on public.app_config for select to anon, authenticated using (true);
-- No insert/update/delete policy: only the service role (server) may write.

-- ── Server-only secrets (NO policy ⇒ service role only) ────────────
create table if not exists public.app_secrets (
  key   text primary key,
  value text not null
);
alter table public.app_secrets enable row level security;
-- Deliberately no RLS policy: anon/authenticated get nothing; the service
-- role bypasses RLS. Holds the shared secret the payout cron presents.
insert into public.app_secrets (key, value)
  values ('cron_secret', encode(extensions.gen_random_bytes(24), 'hex'))
  on conflict (key) do nothing;

-- ── Escrow bookkeeping for on-chain settlement ─────────────────────
alter table public.escrows add column if not exists paid_lamports     bigint;
alter table public.escrows add column if not exists payment_signature text;
alter table public.escrows add column if not exists payout_status     text not null default 'none';
alter table public.escrows add column if not exists payout_signature  text;
alter table public.escrows add column if not exists payout_at         timestamptz;
alter table public.escrows add column if not exists payout_error      text;

-- One escrow per on-chain payment ⇒ replay protection at the DB level.
create unique index if not exists escrows_payment_signature_key
  on public.escrows (payment_signature) where payment_signature is not null;

-- Payout lifecycle. 'sending' is a short-lived claim lock so concurrent
-- cron sweeps can never double-pay a single escrow.
alter table public.escrows drop constraint if exists escrows_payout_status_check;
alter table public.escrows add constraint escrows_payout_status_check
  check (payout_status in ('none','unpaid','sending','sent','refunded','failed','skipped'));

-- ── Internal: create the escrow (service role only) ────────────────
-- Called by the fund-escrow Edge Function AFTER it has verified the
-- payment on-chain, and by fund_escrow_demo for the no-money demo path.
-- NOT granted to anon/authenticated, so a client can never forge funding.
create or replace function public.fund_escrow_internal(
  p_listing_id uuid, p_claim_code text, p_payment jsonb,
  p_signature text, p_lamports bigint, p_payout_status text)
returns uuid
language plpgsql security definer set search_path to 'public','extensions'
as $$
declare
  v_l public.listings; v_hash text; v_bname text; v_secrets jsonb;
  v_fee numeric(12,2); v_eid uuid; v_ms double precision := extract(epoch from now())*1000; v_paytext text;
begin
  if p_claim_code is null or length(p_claim_code) < 16 then raise exception 'claim code required'; end if;
  select * into v_l from public.listings where id = p_listing_id for update;
  if not found then raise exception 'listing not found'; end if;
  if v_l.status <> 'active' then raise exception 'listing unavailable'; end if;
  v_hash  := encode(digest(p_claim_code,'sha256'),'hex');
  v_bname := 'guest-' || left(v_hash,4);
  select secrets into v_secrets from public.listing_secrets where listing_id = p_listing_id;
  v_fee := round(v_l.price_usd * 0.025, 2);
  v_paytext := case when (p_payment->>'method') = 'chain'
    then 'Payment confirmed on-chain (' || left(coalesce(p_payment->>'signature',''),10) || '…)'
    else 'Payment simulated (demo)' end;
  insert into public.escrows(
      listing_id, name, platform, price_usd, fee_usd, buyer_id, buyer_name, seller_id, seller_name,
      status, payment, claim_hash, paid_at, inspection_ends_at, timeline,
      paid_lamports, payment_signature, payout_status)
    values (
      v_l.id, v_l.name, v_l.platform, v_l.price_usd, v_fee, null, v_bname, v_l.seller_id, v_l.seller_name,
      'held', p_payment, v_hash, now(), now()+interval '24 hours',
      jsonb_build_array(
        jsonb_build_object('at',v_ms,'text','Escrow opened by '||v_bname),
        jsonb_build_object('at',v_ms,'text',v_paytext),
        jsonb_build_object('at',v_ms,'text','Funds held · login credentials unsealed to buyer')),
      p_lamports, p_signature, p_payout_status)
    returning id into v_eid;
  insert into public.escrow_secrets(escrow_id, secrets) values (v_eid, coalesce(v_secrets,'[]'::jsonb));
  update public.listings set status='in_escrow', escrow_id=v_eid where id = v_l.id;
  delete from public.listing_secrets where listing_id = v_l.id;
  perform public.log_activity('escrow','Escrow funded', v_l.name, v_l.price_usd, v_bname);
  return v_eid;
end; $$;

revoke all on function public.fund_escrow_internal(uuid,text,jsonb,text,bigint,text) from public, anon, authenticated;
grant execute on function public.fund_escrow_internal(uuid,text,jsonb,text,bigint,text) to service_role;

-- ── Demo (no-money) funding, gated by demo_enabled ─────────────────
create or replace function public.fund_escrow_demo(p_listing_id uuid, p_claim_code text)
returns uuid
language plpgsql security definer set search_path to 'public','extensions'
as $$
declare v_demo boolean;
begin
  select demo_enabled into v_demo from public.app_config where id = 1;
  if not coalesce(v_demo, false) then raise exception 'demo payments are disabled'; end if;
  -- payout_status 'none' ⇒ demo escrows are never picked up by the payout sweep.
  return public.fund_escrow_internal(p_listing_id, p_claim_code, jsonb_build_object('method','demo'), null, null, 'none');
end; $$;

grant execute on function public.fund_escrow_demo(uuid,text) to anon, authenticated, service_role;

-- ── Scheduled payout sweep (every minute) ──────────────────────────
-- Presents the shared cron_secret to the payout Edge Function, which
-- signs and sends the actual SOL transfers.
do $$
declare v_secret text; v_url text;
begin
  select value into v_secret from public.app_secrets where key = 'cron_secret';
  v_url := current_setting('app.supabase_url', true);  -- e.g. https://<ref>.supabase.co/functions/v1/payout
  if v_url is null then v_url := 'https://<PROJECT_REF>.supabase.co'; end if;
  v_url := v_url || '/functions/v1/payout';
  perform cron.unschedule('namesake-payout') where exists (select 1 from cron.job where jobname = 'namesake-payout');
  perform cron.schedule('namesake-payout', '* * * * *', format(
    $cmd$select net.http_post(
      url := %L,
      headers := jsonb_build_object('Content-Type','application/json','X-Cron-Secret', %L),
      body := '{}'::jsonb
    );$cmd$, v_url, v_secret));
end $$;
