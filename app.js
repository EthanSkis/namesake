/* ═══════════════════════════════════════════════════
   NAMESAKE — escrowed name marketplace
   Browsing and buying are open to everyone; only sellers need an
   account (Supabase Auth). A buyer is identified per-purchase by a
   secret claim code kept in their browser — no account required.
   Every purchase is paid individually into escrow, which holds BOTH
   sides — the buyer's funds and the seller's sealed login — until
   delivery is confirmed. On-chain payments are real SOL transfers
   signed in Phantom (Solana devnet by default).
   ═══════════════════════════════════════════════════ */

'use strict';

/* ── Deploy config ─────────────────────────────────── */
const CFG = window.NAMESAKE_CONFIG || {};

/* ── Crypto / on-chain escrow config (Solana) ──────────
   The escrow wallet, cluster and RPC live server-side in the
   `app_config` table so the operator controls them centrally and no
   user can redirect payments. config.js only supplies fall-back
   defaults for the very first paint; loadRuntimeConfig() overwrites
   these from the database once Supabase is reachable. */
let ESCROW_WALLET = (CFG.ESCROW_WALLET || '').trim();
let ESCROW_CHAIN  = (CFG.ESCROW_CHAIN || 'devnet').toLowerCase();
let SOLANA_RPC    = (CFG.SOLANA_RPC || '').trim();
let DEMO_ENABLED  = true;   // set from app_config.demo_enabled at boot
const ALLOW_MAINNET = !!CFG.ALLOW_MAINNET;
const REQUIRE_CONFIRMATION = CFG.REQUIRE_CONFIRMATION !== false;

/* Pull operator-controlled settings from the database. Falls back to
   the config.js defaults if the row can't be read. */
async function loadRuntimeConfig() {
  try {
    const { data, error } = await sb
      .from('app_config')
      .select('escrow_wallet,escrow_chain,solana_rpc,demo_enabled')
      .eq('id', 1).maybeSingle();
    if (error || !data) return;
    if (data.escrow_wallet != null) ESCROW_WALLET = String(data.escrow_wallet).trim();
    if (data.escrow_chain)          ESCROW_CHAIN  = String(data.escrow_chain).toLowerCase();
    if (data.solana_rpc != null)    SOLANA_RPC    = String(data.solana_rpc).trim();
    DEMO_ENABLED = data.demo_enabled !== false;
  } catch (_) { /* keep config.js defaults */ }
}

function solChain() {
  const mainnet = ESCROW_CHAIN === 'mainnet' && ALLOW_MAINNET;
  return {
    cluster: mainnet ? 'mainnet-beta' : 'devnet',
    name: mainnet ? 'Solana Mainnet' : 'Solana Devnet',
    rpc: SOLANA_RPC || (mainnet ? 'https://api.mainnet-beta.solana.com' : 'https://api.devnet.solana.com'),
    explorer: 'https://explorer.solana.com/tx/',
    clusterQS: mainnet ? '' : '?cluster=devnet',
  };
}
function getPhantom() {
  if (window.phantom && window.phantom.solana && window.phantom.solana.isPhantom) return window.phantom.solana;
  if (window.solana && window.solana.isPhantom) return window.solana;
  return null;
}
const walletReady = () => !!getPhantom() && !!ESCROW_WALLET && !!window.solanaWeb3;

const FEE_RATE = 0.025;              // marketplace fee, seller-side
const MAX_SECRET = 400;
const PREFS_KEY = 'namesake_prefs';
const GUESTS_KEY = 'namesake_guests';

const CUR = {
  sol:  { code: 'SOL',  name: 'Solana',    glyph: 'S', color: '#9945ff', dec: 4, cg: 'solana' },
  usd:  { code: 'USD',  name: 'US Dollar', glyph: '$', color: '#2ecc71', dec: 2, cg: null },
  btc:  { code: 'BTC',  name: 'Bitcoin',   glyph: 'B', color: '#f7931a', dec: 8, cg: 'bitcoin' },
  eth:  { code: 'ETH',  name: 'Ethereum',  glyph: 'Ξ', color: '#627eea', dec: 6, cg: 'ethereum' },
  ltc:  { code: 'LTC',  name: 'Litecoin',  glyph: 'Ł', color: '#95a5b8', dec: 4, cg: 'litecoin' },
  doge: { code: 'DOGE', name: 'Dogecoin',  glyph: 'Ð', color: '#c2a633', dec: 2, cg: 'dogecoin' },
  usdt: { code: 'USDT', name: 'Tether',    glyph: 'T', color: '#26a17b', dec: 2, cg: 'tether' },
};
let rates = { usd: 1, btc: 67000, eth: 3500, sol: 150, ltc: 85, doge: 0.12, usdt: 1 };
let ratesLive = false;

const PLATFORMS = {
  ig: 'Instagram', x: 'X / Twitter', tiktok: 'TikTok',
  snap: 'Snapchat', discord: 'Discord', gaming: 'Gaming',
};
const PLAT_COLORS = { ig: '#e1306c', x: '#4d9fff', tiktok: '#25f4ee', snap: '#f5d90a', discord: '#5865f2', gaming: '#00e701' };
const CRED_LABELS = ['Login username or email', 'Password'];

const STATUS_META = {
  awaiting_payment: { label: 'Awaiting payment', cls: 'pending' },
  held:             { label: 'In escrow',        cls: 'pending' },
  completed:        { label: 'Released',         cls: 'confirmed' },
  disputed:         { label: 'Disputed',         cls: 'failed' },
  refunded:         { label: 'Refunded',         cls: 'failed' },
  cancelled:        { label: 'Cancelled',        cls: 'failed' },
};

/* ── State ─────────────────────────────────────────── */

let sb = null;
let currentUser = null;        // seller identity; null when browsing as a guest
let pendingAuthAction = null;  // run after a successful seller sign-in
let rtChannel = null;
let refreshTimer = null, ratesTimer = null, tickTimer = null, refreshDebounce = null;

const state = {
  role: 'buyer',               // view: 'buyer' | 'seller' (seller requires auth)
  currency: 'sol',
  listings: [],
  escrows: [],                 // seller-side (sales), from RLS when authed
  purchases: [],               // guest buyer-side, from localStorage + guest_get
  activity: [],
  marketStats: { live: 0, in_escrow: 0, settled: 0, volume: 0 },
};

const view = { page: 'browse', cat: null, rarity: 'all', sort: 'new', search: '', feed: 'all' };

/* ── Prefs + guest store (localStorage) ────────────── */

function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ role: state.role, currency: state.currency })); } catch (e) {}
}
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (p.role === 'buyer' || p.role === 'seller') state.role = p.role;
    if (p.currency && CUR[p.currency]) state.currency = p.currency;
  } catch (e) {}
}
function loadGuests() { try { return JSON.parse(localStorage.getItem(GUESTS_KEY) || '[]'); } catch (e) { return []; } }
function saveGuests(a) { try { localStorage.setItem(GUESTS_KEY, JSON.stringify(a)); } catch (e) {} }
function addGuest(id, code) { const a = loadGuests(); if (!a.some(x => x.id === id)) { a.unshift({ id, code }); saveGuests(a); } }
function guestCode(id) { const g = loadGuests().find(x => x.id === id); return g ? g.code : null; }

// 256-bit URL-safe random claim code — the buyer's only key to their purchase.
function genClaimCode() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  let s = ''; for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ── Helpers ───────────────────────────────────────── */

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const myName = () => (currentUser ? currentUser.username : '');
const myId   = () => (currentUser ? currentUser.id : null);
const ownsListing = (l) => !!currentUser && l.seller_id === currentUser.id;

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmt(usd) {
  const c = state.currency || 'usd';
  if (c === 'usd') return '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (usd / rates[c]).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: CUR[c].dec }) + ' ' + CUR[c].code;
}
function fmtInt(usd) {
  const c = state.currency || 'usd';
  if (c === 'usd') return '$' + Math.round(usd).toLocaleString('en-US');
  return fmt(usd);
}
const fmtUsd = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const solAmount = (usd) => Math.max(0.000001, Math.round(usd / rates.sol * 1e6) / 1e6);

function coinIcon(c, size = 17) {
  const cfg = CUR[c];
  return `<svg viewBox="0 0 24 24" style="width:${size}px;height:${size}px"><circle cx="12" cy="12" r="10" fill="${cfg.color}"/><text x="12" y="16.2" text-anchor="middle" font-size="11" font-weight="800" fill="rgba(0,0,0,.55)">${cfg.glyph}</text></svg>`;
}
function timeAgo(ts) {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60); if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60); if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}
function countdown(ms) {
  if (ms <= 0) return 'expired';
  const h = Math.floor(ms / 3600e3), m = Math.floor(ms % 3600e3 / 60e3), s = Math.floor(ms % 60e3 / 1000);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}
function rarityOf(name) {
  const n = name.length;
  return n <= 2 ? 'legendary' : n <= 4 ? 'epic' : n <= 6 ? 'rare' : 'common';
}
const rarityLabel = (r) => r.charAt(0).toUpperCase() + r.slice(1);
function nameFontSize(name) {
  const l = name.length;
  return l <= 2 ? 40 : l <= 4 ? 32 : l <= 6 ? 26 : l <= 8 ? 21 : 17;
}

/* ── Row mappers ───────────────────────────────────── */

function mapListing(r) {
  return {
    id: r.id, seller_id: r.seller_id, seller: r.seller_name,
    name: r.name, platform: r.platform, priceUsd: Number(r.price_usd),
    status: r.status, escrowId: r.escrow_id, listedAt: Date.parse(r.created_at),
  };
}
function mapEscrow(r) {
  return {
    id: r.id, listingId: r.listing_id, name: r.name, platform: r.platform,
    priceUsd: Number(r.price_usd), feeUsd: Number(r.fee_usd),
    buyer_id: r.buyer_id, seller_id: r.seller_id, buyer: r.buyer_name, seller: r.seller_name,
    status: r.status, payment: r.payment || {}, dispute: r.dispute || null,
    timeline: (r.timeline || []).map(t => ({ at: Number(t.at), text: t.text })),
    createdAt: Date.parse(r.created_at),
    paidAt: r.paid_at ? Date.parse(r.paid_at) : null,
    inspectionEndsAt: r.inspection_ends_at ? Date.parse(r.inspection_ends_at) : null,
    completedAt: r.completed_at ? Date.parse(r.completed_at) : null,
    resolvedAt: r.resolved_at ? Date.parse(r.resolved_at) : null,
    secrets: r.secrets || null,
  };
}
function mapActivity(r) {
  return { kind: r.kind, text: r.text, name: r.name, amount: r.amount != null ? Number(r.amount) : null, actor: r.actor, at: Date.parse(r.at) };
}

/* ── Data layer ────────────────────────────────────── */

async function refreshData() {
  if (!sb) return;
  const [lRes, aRes, sRes] = await Promise.all([
    sb.from('listings').select('*'),
    sb.from('activity').select('*').order('at', { ascending: false }).limit(60),
    sb.rpc('market_stats'),
  ]);
  if (!lRes.error) state.listings = (lRes.data || []).map(mapListing);
  if (!aRes.error) state.activity = (aRes.data || []).map(mapActivity);
  if (!sRes.error && sRes.data) state.marketStats = {
    live: Number(sRes.data.live) || 0, in_escrow: Number(sRes.data.in_escrow) || 0,
    settled: Number(sRes.data.settled) || 0, volume: Number(sRes.data.volume) || 0,
  };

  if (currentUser) {
    const eRes = await sb.from('escrows').select('*').order('created_at', { ascending: false });
    state.escrows = eRes.error ? [] : (eRes.data || []).map(mapEscrow);
  } else {
    state.escrows = [];
  }
  await refreshPurchases();
}

// Guest purchases live only in this browser: {escrowId, claimCode}. We fetch
// each via the claim-code RPC, which also returns the delivered credentials.
async function refreshPurchases() {
  const gs = loadGuests();
  const out = [];
  for (const g of gs) {
    const { data, error } = await sb.rpc('guest_get', { p_escrow_id: g.id, p_claim_code: g.code });
    if (!error && data) { const m = mapEscrow(data); m.claimCode = g.code; out.push(m); }
  }
  state.purchases = out;
}

function scheduleRefresh() {
  clearTimeout(refreshDebounce);
  refreshDebounce = setTimeout(async () => { await refreshData(); renderAll(); }, 350);
}
function rpcMsg(error, fallback) {
  if (!error) return fallback || 'Something went wrong.';
  const m = (error.message || '').replace(/^.*?:\s*/, '');
  return m || fallback || 'Something went wrong.';
}

/* ── Navigation ────────────────────────────────────── */

function navGroups() {
  const authed = !!currentUser;
  const g = [
    { group: 'Marketplace', items: [{ page: 'browse', label: 'Browse Accounts', icon: 'diamond' }] },
    { group: 'Platforms', items: Object.entries(PLATFORMS).map(([k, v]) => ({ cat: k, label: v })) },
  ];
  if (state.role === 'seller' && authed) {
    g.push({ group: 'Seller', items: [
      { page: 'listings', label: 'My Listings', icon: 'tag', badge: 'listings' },
      { page: 'sales', label: 'My Sales', icon: 'cart', badge: 'sales' },
      { action: 'sell', label: 'List an Account', icon: 'plus' },
      { action: 'payout', label: 'Payout Address', icon: 'gear' },
    ]});
  } else {
    g.push({ group: 'Buyer', items: [{ page: 'purchases', label: 'My Purchases', icon: 'cart', badge: 'purchases' }] });
  }
  g.push({ group: 'Account', items: authed
    ? [{ action: 'signout', label: 'Sign out', icon: 'out' }]
    : [{ action: 'signin', label: 'Seller sign in', icon: 'out' }] });
  return g;
}

const ICO = {
  diamond: '<path d="M12 2L2 9l10 13L22 9 12 2zm0 3.3L18.6 9 12 17.6 5.4 9 12 5.3z"/>',
  cart: '<path d="M7 18a2 2 0 100 4 2 2 0 000-4zm10 0a2 2 0 100 4 2 2 0 000-4zM7.2 14.8l.6-2.3h8.9c.7 0 1.4-.4 1.7-1.1l3.2-6.1a1 1 0 00-.9-1.5H6.5L6 2.4A1 1 0 005 1.6H2.5a1 1 0 000 2h1.7l2.6 10.4c-.5.4-.8 1-.8 1.7 0 1.1.9 2 2 2h11a1 1 0 000-2H8a.4.4 0 01-.4-.5l-.4-.4z"/>',
  tag: '<path d="M21.4 11.6l-9-9C12 2.2 11.5 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .5.2 1 .6 1.4l9 9c.8.8 2 .8 2.8 0l7-7c.8-.8.8-2 0-2.8zM6.5 8C5.7 8 5 7.3 5 6.5S5.7 5 6.5 5 8 5.7 8 6.5 7.3 8 6.5 8z"/>',
  plus: '<path d="M12 4a1.2 1.2 0 011.2 1.2v5.6h5.6a1.2 1.2 0 010 2.4h-5.6v5.6a1.2 1.2 0 01-2.4 0v-5.6H5.2a1.2 1.2 0 010-2.4h5.6V5.2A1.2 1.2 0 0112 4z"/>',
  gear: '<path d="M12 8a4 4 0 100 8 4 4 0 000-8zm9.4 4a7.5 7.5 0 00-.1-1.2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 00-2-1.2L16.5 3h-4l-.4 2.6c-.7.3-1.4.7-2 1.2l-2.4-1-2 3.4 2 1.6a7.5 7.5 0 000 2.4l-2 1.6 2 3.4 2.4-1c.6.5 1.3.9 2 1.2l.4 2.6h4l.4-2.6c.7-.3 1.4-.7 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z"/>',
  out: '<path d="M14 3a1 1 0 010 2H6a1 1 0 00-1 1v12a1 1 0 001 1h8a1 1 0 010 2H6a3 3 0 01-3-3V6a3 3 0 013-3h8zm4.3 5.3l3.4 3.4a1 1 0 010 1.4l-3.4 3.4a1 1 0 01-1.4-1.4l1.7-1.7H10a1 1 0 010-2h8.6l-1.7-1.7a1 1 0 011.4-1.4z"/>',
};

function badgeCount(kind) {
  const uid = myId();
  if (kind === 'purchases') return state.purchases.filter(e => ['awaiting_payment', 'held', 'disputed'].includes(e.status)).length;
  if (kind === 'listings') return state.listings.filter(l => l.seller_id === uid && l.status === 'active').length;
  if (kind === 'sales') return state.escrows.filter(e => e.seller_id === uid && ['held', 'disputed'].includes(e.status)).length;
  return 0;
}

function renderNav() {
  const nav = $('#sidebarNav');
  nav.innerHTML = navGroups().map(g => `
    <div class="nav-group">
      <div class="nav-group-label">${g.group}</div>
      ${g.items.map(it => {
        const active = it.page ? (view.page === it.page && !view.cat) : it.cat ? view.cat === it.cat : false;
        const n = it.badge ? badgeCount(it.badge) : 0;
        return `<button class="nav-item ${active ? 'active' : ''}"
          ${it.page ? `data-page="${it.page}"` : ''} ${it.cat ? `data-cat="${it.cat}"` : ''} ${it.action ? `data-action="${it.action}"` : ''}>
          ${it.cat
            ? `<span class="cat-dot" style="--c:${PLAT_COLORS[it.cat]}"></span>`
            : `<svg viewBox="0 0 24 24" fill="currentColor">${ICO[it.icon] || ''}</svg>`}
          <span>${it.label}</span>
          ${n ? `<span class="nav-badge">${n}</span>` : ''}
        </button>`;
      }).join('')}
    </div>`).join('');

  nav.querySelectorAll('[data-page]').forEach(b => b.addEventListener('click', () => go(b.dataset.page)));
  nav.querySelectorAll('[data-cat]').forEach(b => b.addEventListener('click', () => { view.cat = b.dataset.cat; go('browse', true); }));
  nav.querySelectorAll('[data-action="sell"]').forEach(b => b.addEventListener('click', openSellModal));
  nav.querySelectorAll('[data-action="payout"]').forEach(b => b.addEventListener('click', () => openPayoutModal(false)));
  nav.querySelectorAll('[data-action="signout"]').forEach(b => b.addEventListener('click', signOut));
  nav.querySelectorAll('[data-action="signin"]').forEach(b => b.addEventListener('click', () => openAuth('signin')));
}

function go(page, keepCat) {
  view.page = page;
  if (!keepCat) view.cat = null;
  $('#sidebar').classList.remove('open');
  renderAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ── Header / stats ────────────────────────────────── */

function renderHeader() {
  const authed = !!currentUser;
  $('#signInBtn').classList.toggle('hidden', authed);
  $('#userChip').classList.toggle('hidden', !authed);
  $('#roleSwitch').classList.toggle('hidden', !authed);
  if (authed) {
    $('#userName').textContent = currentUser.username;
    $('#userRole').textContent = state.role === 'buyer' ? 'Buyer view' : 'Seller view';
    $('#userAvatar').textContent = currentUser.username[0].toUpperCase();
    $('#userAvatar').className = 'avatar ' + state.role;
    document.querySelectorAll('#roleSwitch .role-btn').forEach(b => b.classList.toggle('active', b.dataset.role === state.role));
  }
  $('#curCode').textContent = CUR[state.currency || 'usd'].code;
  $('#curCoinIcon').innerHTML = coinIcon(state.currency || 'usd');
  $('#promoEscrowCount').textContent = state.marketStats.in_escrow;
}

function renderStats() {
  const s = state.marketStats;
  $('#statListings').textContent = s.live;
  $('#statEscrows').textContent = s.in_escrow;
  $('#statSettled').textContent = s.settled;
  $('#statVolume').textContent = s.settled ? fmtInt(s.volume) : '—';
}

/* ── Browse grid ───────────────────────────────────── */

function visibleListings() {
  let list = state.listings.filter(l => l.status === 'active');
  if (view.cat) list = list.filter(l => l.platform === view.cat);
  if (view.rarity !== 'all') list = list.filter(l => rarityOf(l.name) === view.rarity);
  if (view.search) {
    const q = view.search.toLowerCase();
    list = list.filter(l => l.name.toLowerCase().includes(q) || l.seller.toLowerCase().includes(q));
  }
  const s = view.sort;
  list.sort((a, b) =>
    s === 'price-asc' ? a.priceUsd - b.priceUsd :
    s === 'price-desc' ? b.priceUsd - a.priceUsd :
    s === 'az' ? a.name.localeCompare(b.name) :
    b.listedAt - a.listedAt);
  return list;
}

function listingCard(l, i) {
  const r = rarityOf(l.name);
  const mine = ownsListing(l);
  return `
    <div class="card ${r}" style="--i:${Math.min(i, 20)}" role="button" tabindex="0" data-listing="${l.id}">
      <div class="card-top">
        <span class="plat-chip"><span class="cat-dot" style="--c:${PLAT_COLORS[l.platform]}"></span>${PLATFORMS[l.platform]}</span>
        <span class="card-sealed" title="Login credentials held in escrow">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 9V7A5 5 0 007 7v2H5v12h14V9h-2zM9 7a3 3 0 016 0v2H9V7z"/></svg>
        </span>
      </div>
      <div class="card-name-wrap">
        <div class="card-at">@</div>
        <div class="card-name" style="font-size:${nameFontSize(l.name)}px">${esc(l.name)}</div>
        <span class="rarity-chip ${r}">${rarityLabel(r)}</span>
      </div>
      <div class="card-bottom">
        <div class="card-price">${fmtInt(l.priceUsd)}</div>
        <div class="card-seller">by ${mine ? '<span class="you">you</span>' : esc(l.seller)}</div>
      </div>
      ${mine ? '<div class="card-owned-tag">Your listing</div>' : ''}
    </div>`;
}

function renderGrid() {
  const grid = $('#grid'), empty = $('#emptyState');
  const showMarketChrome = view.page === 'browse';
  $('#searchWrap').classList.toggle('hidden', !showMarketChrome);
  $('#toolbar').classList.toggle('hidden', !showMarketChrome);
  $('#heroSection').classList.toggle('hidden', !showMarketChrome);

  let html = '', count = 0, title = '', emptyTitle = '', emptySub = '', showCta = false;
  const uid = myId();

  if (view.page === 'browse') {
    const list = visibleListings();
    count = list.length;
    title = view.search ? `Results for “${esc(view.search)}”` : view.cat ? PLATFORMS[view.cat] : 'Marketplace';
    html = list.map(listingCard).join('');
    const anyActive = state.listings.some(l => l.status === 'active');
    emptyTitle = anyActive ? 'No matches' : 'The marketplace is empty';
    emptySub = anyActive ? 'No accounts match your filters.'
      : 'Every account here is seller-supplied. Nothing has been listed yet — sign in as a seller and list the first one.';
    showCta = !anyActive;
  } else if (view.page === 'purchases') {
    const rows = state.purchases.slice().sort((a, b) => b.createdAt - a.createdAt);
    count = rows.length;
    title = 'My Purchases';
    html = rows.map(e => orderCard(e, true)).join('');
    emptyTitle = 'No purchases yet';
    emptySub = 'Buy an account and its escrow will appear here — kept in this browser, no account needed.';
  } else if (view.page === 'sales') {
    const rows = state.escrows.filter(e => e.seller_id === uid).sort((a, b) => b.createdAt - a.createdAt);
    count = rows.length;
    title = 'My Sales';
    html = rows.map(e => orderCard(e, false)).join('');
    emptyTitle = 'No sales yet';
    emptySub = 'When a buyer funds escrow on one of your listings, it shows up here.';
  } else if (view.page === 'listings') {
    const rows = state.listings.filter(l => l.seller_id === uid).sort((a, b) => b.listedAt - a.listedAt);
    count = rows.length;
    title = 'My Listings';
    html = rows.map(sellerListingRow).join('');
    emptyTitle = 'You have no listings';
    emptySub = 'List an account, set your price, and seal its login credentials.';
    showCta = true;
  }

  $('#sectionTitle').textContent = title;
  $('#sectionCount').textContent = count ? count + (count === 1 ? ' item' : ' items') : '';
  grid.className = view.page === 'browse' ? 'grid' : 'grid grid-wide';
  grid.innerHTML = html;
  empty.classList.toggle('hidden', count > 0);
  $('#emptyTitle').textContent = emptyTitle;
  $('#emptySub').textContent = emptySub;
  $('#emptyCta').classList.toggle('hidden', !showCta);

  grid.querySelectorAll('[data-listing]').forEach(c => {
    c.addEventListener('click', () => openListingModal(c.dataset.listing));
    c.addEventListener('keydown', e => { if (e.key === 'Enter') openListingModal(c.dataset.listing); });
  });
  grid.querySelectorAll('[data-escrow]').forEach(c => c.addEventListener('click', () => openEscrowModal(c.dataset.escrow)));
  grid.querySelectorAll('[data-delist]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); delist(b.dataset.delist); }));
}

function orderCard(e, asBuyer) {
  const m = STATUS_META[e.status];
  const counterparty = asBuyer ? e.seller : e.buyer;
  let sub = '';
  if (e.status === 'awaiting_payment') sub = 'Payment not completed';
  else if (e.status === 'held') {
    const left = e.inspectionEndsAt - Date.now();
    sub = asBuyer ? `Secrets unsealed · auto-releases in ${countdown(left)}` : `Buyer inspecting · auto-releases in ${countdown(left)}`;
  } else if (e.status === 'completed') sub = 'Funds released to seller';
  else if (e.status === 'disputed') sub = 'Dispute open — awaiting resolution';
  else if (e.status === 'refunded') sub = 'Refunded to buyer';

  return `
    <div class="order-card ${e.status}" role="button" tabindex="0" data-escrow="${e.id}">
      <div class="order-main">
        <div class="order-name">${esc(e.name)}</div>
        <div class="order-sub">${asBuyer ? 'from' : 'to'} ${esc(counterparty)} · ${timeAgo(e.createdAt)}</div>
        <div class="order-sub2">${sub}</div>
      </div>
      <div class="order-right">
        <div class="order-price">${fmtInt(e.priceUsd)}</div>
        <span class="status-pill ${m.cls}">${m.label}</span>
      </div>
    </div>`;
}

function sellerListingRow(l) {
  const active = l.status === 'active';
  const esr = l.escrowId ? state.escrows.find(x => x.id === l.escrowId) : null;
  return `
    <div class="order-card" role="button" tabindex="0" ${active ? `data-listing="${l.id}"` : esr ? `data-escrow="${esr.id}"` : ''}>
      <div class="order-main">
        <div class="order-name">${esc(l.name)}</div>
        <div class="order-sub">${PLATFORMS[l.platform]} · listed ${timeAgo(l.listedAt)}</div>
        <div class="order-sub2">Credentials sealed · you net ${fmtInt(l.priceUsd * (1 - FEE_RATE))} after ${(FEE_RATE * 100).toFixed(1)}% fee</div>
      </div>
      <div class="order-right">
        <div class="order-price">${fmtInt(l.priceUsd)}</div>
        ${active
          ? `<button class="btn btn-red btn-xs" data-delist="${l.id}">Delist</button>`
          : `<span class="status-pill ${l.status === 'sold' ? 'confirmed' : 'pending'}">${l.status === 'sold' ? 'Sold' : 'In escrow'}</span>`}
      </div>
    </div>`;
}

/* ── Activity feed ─────────────────────────────────── */

function renderFeed() {
  const body = $('#feedBody');
  let rows = state.activity.slice(0, 40);
  if (view.feed === 'mine') {
    const mine = new Set();
    if (currentUser) mine.add(currentUser.username);
    state.purchases.forEach(p => mine.add(p.buyer));
    rows = rows.filter(a => mine.has(a.actor));
  }
  rows = rows.slice(0, 12);
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted-2);padding:24px">No activity yet. It starts when the first account is listed.</td></tr>';
    return;
  }
  body.innerHTML = rows.map(a => `
    <tr>
      <td><span class="ev-chip ev-${a.kind}">${esc(a.text)}</span></td>
      <td class="feed-name">${a.name ? '@' + esc(a.name) : '—'}</td>
      <td class="feed-user hide-sm">${esc(a.actor)}</td>
      <td class="feed-time hide-sm">${timeAgo(a.at)}</td>
      <td class="num feed-price">${a.amount ? fmtInt(a.amount) : '—'}</td>
    </tr>`).join('');
}

/* ── Toasts ────────────────────────────────────────── */

const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 9V7A5 5 0 007 7v2H5v12h14V9h-2zM9 7a3 3 0 016 0v2H9V7z"/></svg>',
};
function toast(title, sub, type = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' error' : type === 'gold' ? ' gold' : '');
  el.innerHTML = `<div class="toast-icon">${type === 'error' ? ICONS.x : type === 'gold' ? ICONS.lock : ICONS.check}</div>
    <div><div class="toast-title">${esc(title)}</div><div class="toast-sub">${esc(sub)}</div></div>`;
  $('#toastStack').appendChild(el);
  setTimeout(() => { el.classList.add('out'); el.addEventListener('animationend', () => el.remove(), { once: true }); }, 4400);
}

/* ── Modal plumbing ────────────────────────────────── */

function openModal(title, html, wide) {
  $('#modalTitle').innerHTML = title;
  $('#modalBody').innerHTML = html;
  $('#modalCard').classList.toggle('modal-wide', !!wide);
  $('#modal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeModal() {
  $('#modal').classList.add('hidden');
  document.body.style.overflow = '';
}
const mTitle = (ico, text) => `<svg viewBox="0 0 24 24" fill="currentColor">${ICO[ico]}</svg><span>${text}</span>`;

/* ── Listing detail + checkout ─────────────────────── */

function openListingModal(id) {
  const l = state.listings.find(x => x.id === id);
  if (!l) return;
  const r = rarityOf(l.name);
  const mine = ownsListing(l);
  const fee = l.priceUsd * FEE_RATE;

  openModal(mTitle('diamond', 'Account Listing'), `
    <div class="buy-preview ${r}">
      <div class="preview-plat"><span class="cat-dot" style="--c:${PLAT_COLORS[l.platform]}"></span>${PLATFORMS[l.platform]}</div>
      <div class="buy-preview-name">@${esc(l.name)}</div>
      <span class="rarity-chip ${r}">${rarityLabel(r)} handle</span>
    </div>
    <div class="detail-rows">
      <div class="detail-row"><span class="k">Platform</span><span class="v">${PLATFORMS[l.platform]}</span></div>
      <div class="detail-row"><span class="k">Handle</span><span class="v">@${esc(l.name)}</span></div>
      <div class="detail-row"><span class="k">Seller</span><span class="v">${mine ? 'you' : esc(l.seller)}</span></div>
      <div class="detail-row"><span class="k">Listed</span><span class="v">${timeAgo(l.listedAt)}</span></div>
      <div class="detail-row"><span class="k">Handle length</span><span class="v">${l.name.length} character${l.name.length === 1 ? '' : 's'}</span></div>
    </div>

    <div class="sealed-block">
      <div class="sealed-head">
        <svg viewBox="0 0 24 24" fill="currentColor">${'<path d="M17 9V7A5 5 0 007 7v2H5v12h14V9h-2zM9 7a3 3 0 016 0v2H9V7z"/>'}</svg>
        Login credentials — delivered via escrow
      </div>
      <div class="sealed-field"><span class="sf-label">${esc(CRED_LABELS[0])}</span><span class="sf-mask">••••••••••••</span></div>
      <div class="sealed-field"><span class="sf-label">${esc(CRED_LABELS[1])}</span><span class="sf-mask">••••••••••••</span></div>
      <div class="sealed-note">The username and password unseal to the buyer the moment escrow is funded.</div>
    </div>

    ${mine ? `
      <button class="btn btn-red btn-block" id="delistBtn">Delist this account</button>` : `
      <div class="detail-rows" style="margin-top:16px">
        <div class="detail-row"><span class="k">Price</span><span class="v">${fmt(l.priceUsd)}</span></div>
        <div class="detail-row"><span class="k">Escrow fee (buyer)</span><span class="v">${fmtUsd(0)}</span></div>
      </div>
      <div class="buy-total"><span class="k">You pay</span><span class="v">${fmt(l.priceUsd)}</span></div>
      <button class="btn btn-green btn-block" id="buyBtn">Buy with escrow</button>
      <p class="sell-hint" style="text-align:center">No account needed to buy. Seller receives ${fmtInt(l.priceUsd - fee)} after the ${(FEE_RATE * 100).toFixed(1)}% marketplace fee.</p>`}`);

  if (mine) $('#delistBtn').onclick = () => { delist(l.id); closeModal(); };
  else $('#buyBtn').onclick = () => openCheckout(l.id);
}

function openCheckout(listingId) {
  const l = state.listings.find(x => x.id === listingId);
  if (!l) return;
  if (ownsListing(l)) { toast('That\'s your listing', 'You can\'t buy an account you listed.', 'error'); return; }
  const sol = solAmount(l.priceUsd);
  const chain = solChain();
  const chainReady = walletReady();

  openModal(mTitle('cart', 'Pay into Escrow'), `
    <div class="checkout-name">
      <div class="preview-plat"><span class="cat-dot" style="--c:${PLAT_COLORS[l.platform]}"></span>${PLATFORMS[l.platform]}</div>
      <div class="co-name">@${esc(l.name)}</div>
      <div class="co-seller">account from ${esc(l.seller)}</div>
    </div>

    <div class="escrow-flow">
      <div class="ef-step done"><span class="ef-n">1</span>Pay</div>
      <div class="ef-line"></div>
      <div class="ef-step"><span class="ef-n">2</span>Get login</div>
      <div class="ef-line"></div>
      <div class="ef-step"><span class="ef-n">3</span>Secure &amp; confirm</div>
    </div>

    <div class="buy-total"><span class="k">Amount into escrow</span><span class="v">${fmt(l.priceUsd)}</span></div>
    <div class="est-row"><span>≈ on-chain</span><span class="v">${sol} SOL${ratesLive ? '' : ' (offline rate)'}</span></div>

    <div class="sell-label">Payment method</div>
    <div class="pay-methods" id="payMethods">
      <button class="pay-method ${chainReady ? 'selected' : 'disabled'}" data-pay="chain" ${chainReady ? '' : 'disabled'}>
        <span class="pm-ico">👻</span>
        <span class="pm-meta">
          <span class="pm-t">Phantom · ${chain.name}</span>
          <span class="pm-s">${!getPhantom() ? 'Phantom wallet not detected' : !ESCROW_WALLET ? 'Escrow address not configured' : 'Real on-chain SOL payment to the escrow address'}</span>
        </span>
      </button>
      ${DEMO_ENABLED ? `<button class="pay-method ${chainReady ? '' : 'selected'}" data-pay="demo">
        <span class="pm-ico">◆</span>
        <span class="pm-meta">
          <span class="pm-t">Simulated payment</span>
          <span class="pm-s">Marks escrow funded instantly — demo only, no money moves</span>
        </span>
      </button>` : ''}
    </div>

    <button class="btn btn-green btn-block sell-submit" id="payBtn">Fund escrow · ${fmt(l.priceUsd)}</button>
    <div class="dep-warn"><b>Escrow holds both sides.</b> Your payment is held and the account's login unseals to
    you at the same moment. A private claim code is saved in this browser so only you can reopen this purchase —
    keep this browser/profile. Log in, change the password and recovery email, then confirm. You have 24 hours;
    doing nothing auto-releases the funds to the seller.</div>`);

  let method = chainReady ? 'chain' : (DEMO_ENABLED ? 'demo' : null);
  $('#payMethods').querySelectorAll('.pay-method').forEach(b =>
    b.addEventListener('click', () => {
      if (b.disabled) return;
      method = b.dataset.pay;
      $('#payMethods').querySelectorAll('.pay-method').forEach(x => x.classList.toggle('selected', x === b));
    }));

  const payBtn = $('#payBtn');
  if (!method) {
    payBtn.disabled = true;
    payBtn.textContent = 'No payment method available';
  }
  payBtn.onclick = () => {
    if (!method) return;
    const code = genClaimCode();
    if (method === 'chain') paySol(l.id, sol, code);
    else fundEscrowDemo(l.id, code);
  };
}

/* ── Escrow actions ────────────────────────────────── */

/* Shared tail once an escrow exists (demo or verified chain payment):
   the caller has already stored the claim code — refresh and open it. */
async function afterFunded(eid) {
  await refreshData();
  closeModal();
  renderAll();
  const nm = state.purchases.find(e => e.id === eid)?.name || '';
  toast('Escrow funded', `Login for @${nm} unsealed. Secure the account, then confirm within 24h.`, 'gold');
  setTimeout(() => openEscrowModal(eid), 350);
}

/* Simulated (no-money) funding — only when the operator leaves demo
   payments enabled in app_config. */
async function fundEscrowDemo(listingId, code) {
  const btn = $('#payBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Funding escrow…'; }
  const { data: eid, error } = await sb.rpc('fund_escrow_demo', { p_listing_id: listingId, p_claim_code: code });
  if (error) {
    toast('Could not fund escrow', rpcMsg(error, 'This account may no longer be available.'), 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Fund escrow'; }
    return;
  }
  addGuest(eid, code);
  await afterFunded(eid);
}

/* Real SOL payment: sign & send in Phantom, then let the server verify
   the transaction on-chain before any escrow is created or credentials
   are released. The browser NEVER marks a payment as received itself. */
async function paySol(listingId, sol, code) {
  const provider = getPhantom();
  const w3 = window.solanaWeb3;
  if (!provider || !ESCROW_WALLET || !w3) { toast('Wallet unavailable', 'Phantom or the Solana library is not available.', 'error'); return; }
  const chain = solChain();
  const btn = $('#payBtn');
  const setBtn = (t, dis = true) => { if (btn) { btn.textContent = t; btn.disabled = dis; } };
  setBtn('Connecting wallet…');
  try {
    const conn = new w3.Connection(chain.rpc, 'confirmed');
    const resp = await provider.connect();
    const from = resp.publicKey;
    let toPk;
    try { toPk = new w3.PublicKey(ESCROW_WALLET); }
    catch (e) { toast('Bad escrow address', 'The configured escrow wallet is not a valid Solana address.', 'error'); setBtn('Fund escrow', false); return; }

    const lamports = Math.round(sol * w3.LAMPORTS_PER_SOL);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    const tx = new w3.Transaction({ feePayer: from, recentBlockhash: blockhash })
      .add(w3.SystemProgram.transfer({ fromPubkey: from, toPubkey: toPk, lamports }));

    setBtn('Confirm in Phantom…');
    const signed = await provider.signTransaction(tx);
    const signature = await conn.sendRawTransaction(signed.serialize());

    if (REQUIRE_CONFIRMATION) {
      setBtn('Confirming on-chain…');
      const conf = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
      if (conf.value && conf.value.err) { toast('Transaction failed', 'The on-chain payment did not confirm. Nothing was placed into escrow.', 'error'); setBtn('Fund escrow', false); return; }
    }

    // Server-side verification is the ONLY thing that funds the escrow.
    setBtn('Verifying payment…');
    const eid = await verifyAndFund(listingId, signature, code, setBtn);
    if (eid) { addGuest(eid, code); await afterFunded(eid); }
  } catch (err) {
    const rejected = err && (err.code === 4001 || /reject|denied|user rejected/i.test(err.message || ''));
    toast(rejected ? 'Payment cancelled' : 'Payment failed',
      rejected ? 'The transaction was rejected in your wallet.' : (err && err.message) || 'Could not complete the SOL payment.',
      'error');
    setBtn('Fund escrow', false);
  }
}

/* Call the fund-escrow Edge Function, which re-checks the payment on
   the chain (recipient, amount, confirmation, no replay) with the
   service role and creates the escrow only if it genuinely paid.
   Returns the escrow id on success, or null (with a toast) otherwise. */
async function verifyAndFund(listingId, signature, code, setBtn) {
  const url = `${CFG.SUPABASE_URL}/functions/v1/fund-escrow`;
  const headers = {
    'Content-Type': 'application/json',
    apikey: CFG.SUPABASE_ANON_KEY,
    Authorization: 'Bearer ' + CFG.SUPABASE_ANON_KEY,
  };
  const body = JSON.stringify({ listing_id: listingId, claim_code: code, signature });
  // The tx is confirmed on our RPC, but the verifier's node may lag a
  // moment; retry briefly on "not found yet" (409) before giving up.
  for (let attempt = 0; attempt < 6; attempt++) {
    let res, data;
    try {
      res = await fetch(url, { method: 'POST', headers, body });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      toast('Verification failed', 'Could not reach the payment verifier. Your funds are safe on-chain; retry from your purchases.', 'error');
      setBtn('Fund escrow', false);
      return null;
    }
    if (res.status === 409 && attempt < 5) {   // not visible to verifier yet
      if (setBtn) setBtn('Waiting for confirmation…');
      await new Promise(r => setTimeout(r, 2000));
      continue;
    }
    if (res.ok && data && data.escrow_id) return data.escrow_id;
    toast('Payment not accepted',
      data && data.error ? data.error : 'The payment could not be verified, so nothing was placed into escrow.',
      'error');
    setBtn('Fund escrow', false);
    return null;
  }
  setBtn('Fund escrow', false);
  return null;
}

async function guestRelease(id) {
  const code = guestCode(id);
  const { error } = await sb.rpc('guest_release', { p_escrow_id: id, p_claim_code: code });
  if (error) { toast('Could not release', rpcMsg(error), 'error'); return; }
  const e = state.purchases.find(x => x.id === id);
  await refreshData(); renderAll(); closeModal();
  if (e) toast('Escrow released', `${esc(e.seller)} has been paid ${fmtInt(e.priceUsd - e.feeUsd)}.`);
}

async function guestDispute(id, reason) {
  const code = guestCode(id);
  const { error } = await sb.rpc('guest_dispute', { p_escrow_id: id, p_claim_code: code, p_reason: reason });
  if (error) { toast('Could not open dispute', rpcMsg(error), 'error'); return; }
  await refreshData(); renderAll(); closeModal();
  toast('Dispute opened', 'Funds stay locked in escrow until it is resolved.', 'error');
}

async function resolveDispute(id, outcome) {
  const e = state.escrows.find(x => x.id === id);
  const { error } = await sb.rpc('resolve_dispute', { p_escrow_id: id, p_outcome: outcome });
  if (error) { toast('Could not resolve', rpcMsg(error), 'error'); return; }
  await refreshData(); renderAll(); closeModal();
  if (outcome === 'refund') toast('Refund issued', `${fmtInt(e ? e.priceUsd : 0)} returned to ${e ? e.buyer : 'the buyer'}.`);
  else toast('Dispute contested', 'Escalated — a real deployment routes this to an arbiter.', 'error');
}

/* ── Escrow detail modal ───────────────────────────── */

function openEscrowModal(id) {
  const g = state.purchases.find(x => x.id === id);
  const s = state.escrows.find(x => x.id === id);
  const e = g || s;
  if (!e) return;
  const isBuyer = !!g;
  const isSeller = !g && !!currentUser && s && s.seller_id === currentUser.id;
  const revealed = e.status !== 'awaiting_payment';
  const left = e.inspectionEndsAt - Date.now();

  const fields = (isBuyer && e.secrets && e.secrets.length) ? e.secrets : CRED_LABELS.map(label => ({ label, value: '' }));
  const secretsHtml = fields.map((sf, i) => `
    <div class="secret-field">
      <div class="sf-top">
        <span class="sf-label">${esc(sf.label)}</span>
        ${revealed && isBuyer && sf.value ? `<button class="sf-copy" data-copy="${i}">Copy</button>` : ''}
      </div>
      <div class="sf-value ${revealed && isBuyer && sf.value ? '' : 'masked'}" data-secret="${i}">${
        revealed && isBuyer && sf.value ? esc(sf.value) : '•'.repeat(18)
      }</div>
    </div>`).join('');

  const payLink = e.payment && e.payment.method === 'chain'
    ? `<a class="tx-link" href="${esc(e.payment.url || (solChain().explorer + (e.payment.signature || '') + solChain().clusterQS))}" target="_blank" rel="noopener">${String(e.payment.signature || '').slice(0, 10)}…</a>`
    : 'Simulated (demo)';

  openModal(mTitle('diamond', 'Escrow ' + e.id.slice(0, 8)), `
    <div class="escrow-top">
      <div>
        <div class="co-name">@${esc(e.name)}</div>
        <div class="co-seller">${esc(e.buyer)} → ${esc(e.seller)}</div>
      </div>
      <span class="status-pill ${STATUS_META[e.status].cls}">${STATUS_META[e.status].label}</span>
    </div>

    <div class="detail-rows">
      <div class="detail-row"><span class="k">Amount held</span><span class="v">${fmt(e.priceUsd)}</span></div>
      <div class="detail-row"><span class="k">Marketplace fee (${(FEE_RATE * 100).toFixed(1)}%)</span><span class="v">${fmt(e.feeUsd)}</span></div>
      <div class="detail-row"><span class="k">Seller receives</span><span class="v green">${fmt(e.priceUsd - e.feeUsd)}</span></div>
      <div class="detail-row"><span class="k">Payment</span><span class="v">${payLink}</span></div>
      ${e.status === 'held' ? `<div class="detail-row"><span class="k">Auto-release in</span><span class="v gold">${countdown(left)}</span></div>` : ''}
    </div>

    <div class="sealed-block ${revealed && isBuyer ? 'open' : ''}">
      <div class="sealed-head">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 9V7A5 5 0 007 7v2H5v12h14V9h-2zM9 7a3 3 0 016 0v2H9V7z"/></svg>
        ${revealed && isBuyer ? 'Account login — delivered' : 'Account login — sealed'}
      </div>
      ${secretsHtml}
      ${revealed && isBuyer ? `<div class="sealed-note">Log in now, then change the password and recovery email to lock the seller out before you confirm.</div>` : ''}
      ${!isBuyer ? `<div class="sealed-note">${isSeller
        ? 'Hidden from you — only the buyer can read the delivered login.'
        : 'Visible only to the buyer on this escrow.'}</div>` : ''}
    </div>

    ${isBuyer && e.status === 'held' ? `
      <div class="action-row">
        <button class="btn btn-green" id="confirmBtn">Confirm & release</button>
        <button class="btn btn-ghost" id="disputeBtn">Open dispute</button>
      </div>
      <p class="sell-hint">Confirm only once you've logged in and secured the account. Releasing is final.</p>` : ''}

    ${isSeller && e.status === 'disputed' ? `
      <div class="dispute-box">
        <div class="db-head">Buyer's reason</div>
        <div class="db-reason">${esc(e.dispute ? e.dispute.reason : '')}</div>
      </div>
      ${e.dispute && e.dispute.contested ? '' : `
      <div class="action-row">
        <button class="btn btn-red" id="refundBtn">Refund buyer</button>
        <button class="btn btn-ghost" id="contestBtn">Contest</button>
      </div>`}` : ''}

    ${isBuyer && e.status === 'disputed' ? `
      <div class="dispute-box">
        <div class="db-head">Your dispute</div>
        <div class="db-reason">${esc(e.dispute ? e.dispute.reason : '')}</div>
        <div class="sealed-note">${e.dispute && e.dispute.contested
          ? 'The seller contested. A real deployment escalates this to an arbiter.'
          : 'Waiting on the seller to refund or contest.'}</div>
      </div>` : ''}

    <div class="tx-list">
      <div class="tx-head">Timeline</div>
      ${e.timeline.map(t => `<div class="tl-row"><span class="tl-dot"></span>
        <span class="tl-text">${esc(t.text)}</span><span class="tl-time">${timeAgo(t.at)}</span></div>`).join('')}
    </div>`, true);

  document.querySelectorAll('[data-copy]').forEach(b =>
    b.addEventListener('click', () => {
      navigator.clipboard.writeText(fields[+b.dataset.copy].value)
        .then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1400); })
        .catch(() => toast('Copy failed', 'Select the value and copy manually.', 'error'));
    }));

  const cb = $('#confirmBtn'); if (cb) cb.onclick = () => guestRelease(e.id);
  const db = $('#disputeBtn'); if (db) db.onclick = () => openDisputeForm(e.id);
  const rb = $('#refundBtn'); if (rb) rb.onclick = () => resolveDispute(e.id, 'refund');
  const ctb = $('#contestBtn'); if (ctb) ctb.onclick = () => resolveDispute(e.id, 'contest');
}

function openDisputeForm(id) {
  openModal(mTitle('gear', 'Open a Dispute'), `
    <p class="sell-hint" style="margin-top:0">Funds stay locked while a dispute is open. Tell the seller what's wrong.</p>
    <div class="sell-label">Reason</div>
    <div class="reason-opts" id="reasonOpts">
      <button class="reason-opt selected" data-r="The login credentials do not work">Can't log in</button>
      <button class="reason-opt" data-r="The account has 2FA I can't remove">Locked by 2FA</button>
      <button class="reason-opt" data-r="The handle does not match the listing">Handle doesn't match</button>
      <button class="reason-opt" data-r="The account is banned or restricted">Account banned</button>
      <button class="reason-opt" data-r="Other">Other</button>
    </div>
    <div class="sell-label">Details (optional)</div>
    <textarea class="ta" id="disputeNote" rows="3" maxlength="300" placeholder="What happened when you tried to log in?"></textarea>
    <div class="action-row" style="margin-top:16px">
      <button class="btn btn-red" id="submitDispute">Open dispute</button>
      <button class="btn btn-ghost" id="cancelDispute">Back</button>
    </div>`);

  let reason = "The login credentials do not work";
  document.querySelectorAll('#reasonOpts .reason-opt').forEach(b =>
    b.addEventListener('click', () => {
      reason = b.dataset.r;
      document.querySelectorAll('#reasonOpts .reason-opt').forEach(x => x.classList.toggle('selected', x === b));
    }));
  $('#cancelDispute').onclick = () => openEscrowModal(id);
  $('#submitDispute').onclick = () => {
    const note = $('#disputeNote').value.trim();
    guestDispute(id, note ? `${reason} — ${note}` : reason);
  };
}

/* ── Seller: list a name ───────────────────────────── */

function openSellModal() {
  if (!currentUser) { openAuth('signin', openSellModal); return; }
  if (state.role !== 'seller') { state.role = 'seller'; savePrefs(); renderAll(); }
  if (!currentUser.payoutAddr) { openPayoutModal(true); return; }

  openModal(mTitle('plus', 'List an Account'), `
    <div class="sell-label">Platform</div>
    <div class="cat-opts" id="catOpts">
      ${Object.entries(PLATFORMS).map(([k, v], i) => `
        <button class="cat-opt ${i === 0 ? 'selected' : ''}" data-c="${k}">
          <span class="cat-dot" style="--c:${PLAT_COLORS[k]}"></span>${v}</button>`).join('')}
    </div>

    <div class="sell-label">Account handle <span class="lbl-hint">— the name buyers are paying for</span></div>
    <div class="handle-input">
      <span class="handle-at">@</span>
      <input class="ti" id="nName" maxlength="24" placeholder="ghost" autocomplete="off" spellcheck="false">
    </div>
    <div class="name-preview" id="namePreview"></div>

    <div class="sell-label">Price (USD)</div>
    <div class="price-input-wrap">
      <span class="cur">$</span>
      <input type="number" id="nPrice" min="1" max="1000000" step="1" placeholder="0" value="500">
    </div>
    <div class="quick-prices">
      ${[100, 500, 1000, 5000, 25000].map(p => `<button class="quick-price" data-p="${p}">$${p >= 1000 ? p / 1000 + 'K' : p}</button>`).join('')}
    </div>
    <div class="est-row"><span>You net after ${(FEE_RATE * 100).toFixed(1)}% fee</span><span class="v" id="netEst">—</span></div>

    <div class="cred-head">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 9V7A5 5 0 007 7v2H5v12h14V9h-2zM9 7a3 3 0 016 0v2H9V7z"/></svg>
      Login credentials — sealed until a buyer funds escrow
    </div>
    <div class="sell-label">${CRED_LABELS[0]}</div>
    <input class="ti mono" id="s1value" maxlength="${MAX_SECRET}" placeholder="ghost@example.com" autocomplete="off" spellcheck="false">

    <div class="sell-label">${CRED_LABELS[1]}</div>
    <input class="ti mono" id="s2value" maxlength="${MAX_SECRET}" placeholder="the account password" autocomplete="off" spellcheck="false">

    <button class="btn btn-green btn-block sell-submit" id="listBtn">Seal &amp; list account</button>
    <div class="dep-warn"><b>How credentials are stored.</b> The username and password are held server-side in
    Supabase under row-level security: sealed while the listing is live, then released only to the buyer who funds
    escrow — never visible to other buyers, and hidden from you once sold. Only list accounts you have the right to sell.</div>`);

  let cat = 'ig';
  document.querySelectorAll('#catOpts .cat-opt').forEach(b =>
    b.addEventListener('click', () => {
      cat = b.dataset.c;
      document.querySelectorAll('#catOpts .cat-opt').forEach(x => x.classList.toggle('selected', x === b));
    }));

  const nameInput = $('#nName'), priceInput = $('#nPrice');
  const updatePreview = () => {
    const v = nameInput.value.trim();
    const p = $('#namePreview');
    if (!v) { p.innerHTML = ''; return; }
    const r = rarityOf(v);
    p.innerHTML = `<span class="rarity-chip ${r}">${rarityLabel(r)} handle</span>
      <span class="np-note">${v.length}-character handle — shorter handles are rarer</span>`;
  };
  const updateNet = () => {
    const p = Number(priceInput.value);
    $('#netEst').textContent = p > 0 ? fmtInt(p * (1 - FEE_RATE)) : '—';
  };
  nameInput.addEventListener('input', updatePreview);
  priceInput.addEventListener('input', updateNet);
  document.querySelectorAll('.quick-price').forEach(b =>
    b.addEventListener('click', () => { priceInput.value = b.dataset.p; updateNet(); }));
  updateNet();
  nameInput.focus();

  $('#listBtn').onclick = async () => {
    const name = nameInput.value.trim().replace(/^@+/, '');
    const price = Math.floor(Number(priceInput.value));
    const s1v = $('#s1value').value.trim(), s2v = $('#s2value').value.trim();

    if (!name) { toast('Handle required', 'Enter the account handle you\'re selling.', 'error'); return; }
    if (!/^[\w.\-]{1,24}$/.test(name)) { toast('Invalid handle', 'Letters, numbers, dot, dash and underscore only.', 'error'); return; }
    if (!(price >= 1 && price <= 1000000)) { toast('Invalid price', 'Pick a price between $1 and $1,000,000.', 'error'); return; }
    if (!s1v) { toast('Username required', 'Enter the login username or email for the account.', 'error'); return; }
    if (!s2v) { toast('Password required', 'Enter the account password the buyer will receive.', 'error'); return; }

    const btn = $('#listBtn');
    btn.disabled = true; btn.textContent = 'Sealing…';
    const { error } = await sb.rpc('create_listing', { p_name: name, p_platform: cat, p_price_usd: price, p_secret1: s1v, p_secret2: s2v });
    if (error) { toast('Could not list', rpcMsg(error, 'Check the handle and try again.'), 'error'); btn.disabled = false; btn.textContent = 'Seal & list account'; return; }
    await refreshData();
    closeModal();
    view.page = 'listings';
    renderAll();
    toast(`@${name} is live`, `${PLATFORMS[cat]} account listed at ${fmtInt(price)} · login sealed.`);
  };
}

async function delist(id) {
  const l = state.listings.find(x => x.id === id);
  const { error } = await sb.rpc('delist_listing', { p_listing_id: id });
  if (error) { toast('Could not delist', rpcMsg(error), 'error'); return; }
  await refreshData(); renderAll();
  if (l) toast(`@${l.name} delisted`, 'Account removed from the marketplace along with its sealed login.');
}

function openPayoutModal(fromSell) {
  const cur = currentUser ? currentUser.payoutAddr : null;
  openModal(mTitle('gear', 'Seller Payout Address'), `
    <p class="sell-hint" style="margin-top:0">${fromSell
      ? 'Set a Solana payout address before listing — released escrows pay out here.'
      : 'Released escrows pay out to this Solana address.'}</p>
    <div class="sell-label">SOL address (base58)</div>
    <input class="ti mono" id="payoutInput" maxlength="44" placeholder="e.g. 7EqQ…wJeK" value="${cur ? esc(cur) : ''}" spellcheck="false">
    <button class="btn btn-green btn-block sell-submit" id="savePayout">Save address</button>
    <div class="dep-warn"><b>Payouts are not automated in this build.</b> Releasing an escrow records the
    payout against this address; actually moving SOL out of the escrow wallet needs an on-chain escrow program
    or a backend signer.</div>`);

  $('#savePayout').onclick = async () => {
    const v = $('#payoutInput').value.trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) { toast('Invalid address', 'Enter a base58 Solana address.', 'error'); return; }
    const btn = $('#savePayout');
    btn.disabled = true; btn.textContent = 'Saving…';
    const { error } = await sb.rpc('set_payout', { p_addr: v });
    if (error) { toast('Could not save', rpcMsg(error), 'error'); btn.disabled = false; btn.textContent = 'Save address'; return; }
    currentUser.payoutAddr = v;
    closeModal();
    toast('Payout address saved', v.slice(0, 4) + '…' + v.slice(-4));
    if (fromSell) setTimeout(openSellModal, 300);
  };
}

/* ── Live rates + currency menu ────────────────────── */

async function fetchRates() {
  const ids = Object.values(CUR).map(c => c.cg).filter(Boolean).join(',');
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`);
    if (!res.ok) throw new Error('rates ' + res.status);
    const j = await res.json();
    for (const [k, cfg] of Object.entries(CUR)) if (cfg.cg && j[cfg.cg]?.usd) rates[k] = j[cfg.cg].usd;
    ratesLive = true;
  } catch (e) { ratesLive = false; }
  renderAll();
  if (!$('#currencyMenu').classList.contains('hidden')) renderCurrencyMenu();
}

function renderCurrencyMenu() {
  const menu = $('#currencyMenu');
  menu.innerHTML = `
    <div class="menu-head"><span>Display currency</span>
      <span class="rates-status ${ratesLive ? 'live' : ''}"><span class="rdot"></span>${ratesLive ? 'Live prices' : 'Offline rates'}</span>
    </div>
    ${Object.entries(CUR).map(([k, cfg]) => `
      <button class="coin-row ${k === state.currency ? 'selected' : ''}" data-cur="${k}">
        <span class="coin-ico">${coinIcon(k, 22)}</span>
        <span class="coin-meta"><div class="coin-code">${cfg.code}</div><div class="coin-name">${cfg.name}</div></span>
        <span class="coin-price">${k === 'usd' ? '—' : fmtUsd(rates[k])}</span>
      </button>`).join('')}`;
  menu.querySelectorAll('.coin-row').forEach(b =>
    b.addEventListener('click', () => {
      state.currency = b.dataset.cur;
      savePrefs(); menu.classList.add('hidden'); renderAll();
    }));
}

/* ── Render root ───────────────────────────────────── */

function renderAll() {
  renderHeader();
  renderNav();
  renderStats();
  renderGrid();
  renderFeed();
}

/* ── Auth (sellers only) ───────────────────────────── */

function showAuthError(msg) {
  const el = $('#authError');
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}
function setAuthMode(mode) {
  const signup = mode === 'signup';
  document.querySelectorAll('#authTabs .auth-tab').forEach(b => b.classList.toggle('active', b.dataset.auth === mode));
  $('#authUsernameField').classList.toggle('hidden', !signup);
  $('#authUsername').required = signup;
  $('#authPassword').autocomplete = signup ? 'new-password' : 'current-password';
  $('#authSubmit').textContent = signup ? 'Create seller account' : 'Sign in';
  showAuthError('');
}
function openAuth(mode, onSuccess) {
  pendingAuthAction = onSuccess || null;
  setAuthMode(mode || 'signin');
  $('#authScreen').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('#authEmail').focus(), 60);
}
function closeAuth() {
  $('#authScreen').classList.add('hidden');
  if ($('#modal').classList.contains('hidden')) document.body.style.overflow = '';
  showAuthError('');
}

function wireAuthForm() {
  document.querySelectorAll('#authTabs .auth-tab').forEach(b => b.addEventListener('click', () => setAuthMode(b.dataset.auth)));
  $('#authClose').addEventListener('click', closeAuth);
  $('#authScreen').addEventListener('click', e => { if (e.target.id === 'authScreen') closeAuth(); });

  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = document.querySelector('#authTabs .auth-tab.active').dataset.auth;
    const email = $('#authEmail').value.trim();
    const password = $('#authPassword').value;
    const username = $('#authUsername').value.trim();
    const btn = $('#authSubmit');
    showAuthError('');

    if (!email || !password) { showAuthError('Enter your email and password.'); return; }
    if (mode === 'signup' && !/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
      showAuthError('Username must be 3–24 characters: letters, numbers, dot, dash, underscore.'); return;
    }
    btn.disabled = true; btn.textContent = mode === 'signup' ? 'Creating…' : 'Signing in…';
    try {
      if (mode === 'signup') {
        const { data: ok, error: chkErr } = await sb.rpc('username_available', { p_username: username });
        if (chkErr) throw chkErr;
        if (!ok) { showAuthError('That username is taken. Pick another.'); return; }
        const { data, error } = await sb.auth.signUp({ email, password, options: { data: { username } } });
        if (error) throw error;
        if (!data.session) {
          const { error: siErr } = await sb.auth.signInWithPassword({ email, password });
          if (siErr) { showAuthError('Account created. Please sign in.'); setAuthMode('signin'); return; }
        }
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      showAuthError(rpcMsg(err, 'Authentication failed.'));
    } finally {
      btn.disabled = false;
      btn.textContent = document.querySelector('#authTabs .auth-tab.active').dataset.auth === 'signup' ? 'Create seller account' : 'Sign in';
    }
  });
}

async function loadProfile(user) {
  const { data } = await sb.from('profiles').select('id, username, payout_addr').eq('id', user.id).maybeSingle();
  if (data) return { id: data.id, username: data.username, payoutAddr: data.payout_addr };
  const uname = (user.user_metadata && user.user_metadata.username) || ('user_' + user.id.slice(0, 8));
  return { id: user.id, username: uname, payoutAddr: null };
}

let entering = false;
async function onSignedIn(user) {
  if (entering || (currentUser && currentUser.id === user.id)) return;
  entering = true;
  try { currentUser = await loadProfile(user); } finally { entering = false; }
  closeAuth();
  $('#authEmail').value = ''; $('#authPassword').value = ''; $('#authUsername').value = '';
  await refreshData();
  renderAll();
  const act = pendingAuthAction; pendingAuthAction = null;
  if (act) setTimeout(act, 100);
}
async function onSignedOut() {
  currentUser = null;
  if (state.role === 'seller') { state.role = 'buyer'; savePrefs(); }
  await refreshData();
  renderAll();
}
async function signOut() {
  try { await sb.auth.signOut(); } catch (e) {}
}

/* ── Timers + realtime ─────────────────────────────── */

function startTimers() {
  stopTimers();
  ratesTimer = setInterval(fetchRates, 60000);
  refreshTimer = setInterval(async () => { await refreshData(); renderAll(); }, 30000);
  tickTimer = setInterval(() => { if (view.page !== 'browse') renderGrid(); }, 1000);
}
function stopTimers() {
  [ratesTimer, refreshTimer, tickTimer].forEach(t => t && clearInterval(t));
  ratesTimer = refreshTimer = tickTimer = null;
}
function subscribeRealtime() {
  if (rtChannel) return;
  rtChannel = sb.channel('namesake-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'listings' }, scheduleRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'escrows' }, scheduleRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'activity' }, scheduleRefresh)
    .subscribe();
}

/* ── Static UI wiring ──────────────────────────────── */

function wireStaticUI() {
  document.querySelectorAll('#roleSwitch .role-btn').forEach(b =>
    b.addEventListener('click', () => {
      if (!currentUser) { openAuth('signin'); return; }
      state.role = b.dataset.role;
      view.page = 'browse'; view.cat = null;
      savePrefs(); renderAll();
      toast('View switched', `Now in your ${state.role} view.`);
    }));

  $('#signInBtn').addEventListener('click', () => openAuth('signin'));
  $('#burgerBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#logoLink').addEventListener('click', e => { e.preventDefault(); go('browse'); });
  $('#userChip').addEventListener('click', () => go(state.role === 'seller' ? 'listings' : 'purchases'));
  $('#heroSellBtn').addEventListener('click', openSellModal);
  $('#emptyCta').addEventListener('click', openSellModal);

  document.querySelectorAll('#rarityPills .pill').forEach(b =>
    b.addEventListener('click', () => {
      view.rarity = b.dataset.rarity;
      document.querySelectorAll('#rarityPills .pill').forEach(x => x.classList.toggle('active', x === b));
      renderGrid();
    }));
  $('#sortSelect').addEventListener('change', e => { view.sort = e.target.value; renderGrid(); });

  const si = $('#searchInput');
  si.addEventListener('input', () => { view.search = si.value.trim(); renderGrid(); });
  $('#searchTopBtn').addEventListener('click', () => { go('browse'); setTimeout(() => si.focus(), 120); });
  document.addEventListener('keydown', e => {
    if (e.key === '/' && document.activeElement !== si && !e.target.closest('input,textarea')) { e.preventDefault(); si.focus(); }
    if (e.key === 'Escape') { closeModal(); if (!$('#authScreen').classList.contains('hidden')) closeAuth(); }
  });

  document.querySelectorAll('#feedTabs .feed-tab').forEach(b =>
    b.addEventListener('click', () => {
      view.feed = b.dataset.feed;
      document.querySelectorAll('#feedTabs .feed-tab').forEach(x => x.classList.toggle('active', x === b));
      renderFeed();
    }));

  $('#curPill').addEventListener('click', e => {
    e.stopPropagation();
    const menu = $('#currencyMenu');
    if (menu.classList.contains('hidden')) { renderCurrencyMenu(); menu.classList.remove('hidden'); }
    else menu.classList.add('hidden');
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('#curPill') && !e.target.closest('#currencyMenu')) $('#currencyMenu').classList.add('hidden');
  });

  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  $('#modal').querySelector('[data-close]').addEventListener('click', closeModal);
}

/* ── Init ──────────────────────────────────────────── */

async function init() {
  loadPrefs();
  if (state.role === 'seller') state.role = 'buyer';   // seller view unlocks after sign-in
  wireStaticUI();
  renderAll();

  if (!window.supabase || !CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY) {
    toast('Backend not configured', 'Set SUPABASE_URL and SUPABASE_ANON_KEY in config.js.', 'error');
    return;
  }
  sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  wireAuthForm();

  await loadRuntimeConfig();
  await refreshData();
  renderAll();
  fetchRates();
  startTimers();
  subscribeRealtime();

  sb.auth.onAuthStateChange((event, session) => {
    const user = session && session.user;
    if (user) { if (!currentUser || currentUser.id !== user.id) setTimeout(() => onSignedIn(user), 0); }
    else if (currentUser) { setTimeout(onSignedOut, 0); }
  });
}

init();
