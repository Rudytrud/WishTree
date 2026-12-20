import { Buffer } from 'buffer';
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

import './styles.css';
import {
  createApi, WishTreeError, detectWallets, connectWallet, WALLETS,
  startLaunch, buildLaunch, signAndSubmit, trackLaunch, loadInterrupted, clearInterrupted, imageToPng,
  LIMITS, sanitizeToken, FEE_POLICY,
  type ConnectedWallet, type LaunchSession, type LaunchProgress, type BuildResponse,
  type TokenView, type TokenSort, type ImpactResponse, type Amount, type TransparencyResponse, type WalletId,
} from '../client';

const api = createApi();
const main = document.getElementById('main')!;
const foot = document.getElementById('foot')!;
const top = document.getElementById('top')!;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// ---------- helpers ------------------------------------------------------------------------------------------------
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const short = (a: string | null | undefined, n = 4) => (!a ? '—' : a.length > n * 2 + 1 ? a.slice(0, n) + '…' + a.slice(-n) : a);
/** null means unknown: show a dash, never zero. */
function sol(a: Amount | null | undefined, digits = 3): string {
  if (!a) return '—';
  const l = BigInt(a.lamports);
  if (l === 0n) return '0';
  const min = 10n ** BigInt(9 - digits);
  if (l < min) return '<0.' + '0'.repeat(digits - 1) + '1';
  return a.sol.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}
const solHtml = (a: Amount | null | undefined, digits = 3) => '<span class="num">' + sol(a, digits) + '</span>' + (a ? '<small>SOL</small>' : '');
const date = (s: string | null | undefined) => (s ? new Date(s).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const explorerAddr = (a: string) => 'https://solscan.io/account/' + encodeURIComponent(a);
const pct = (bps: number) => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%';

function statusBadge(t: TokenView): string {
  return t.feeSharing.status === 'verified'
    ? '<span class="status">Fee split verified</span>'
    : '<span class="status changed" title="' + esc(t.feeSharing.reason ?? '') + '">Fee split changed</span>';
}

function reveals(root: ParentNode) {
  const els = root.querySelectorAll<HTMLElement>('.reveal');
  if (reduceMotion.matches || !('IntersectionObserver' in window)) { els.forEach((e) => e.classList.add('in')); return; }
  const io = new IntersectionObserver((entries) => entries.forEach((en) => { if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } }), { rootMargin: '0px 0px -8% 0px' });
  els.forEach((e) => io.observe(e));
}

// ---------- footer -------------------------------------------------------------------------------------------------
async function renderFooter() {
  let disclosure = '';
  try { disclosure = (await api.transparency()).charity.disclosure; } catch { disclosure = ''; }
  foot.innerHTML =
    '<div class="foot-in">' +
      '<div class="foot-top"><a class="foot-brand" href="/" data-link>WishTree</a>' +
      '<div class="foot-links"><a class="link" href="/coins" data-link>Coins</a><a class="link" href="/launch" data-link>Launch a coin</a><a class="link" href="/transparency" data-link>Transparency</a></div></div>' +
      (disclosure ? '<p class="foot-note">' + esc(disclosure) + '</p>' : '') +
      '<div class="foot-bottom"><span>$WISH · Solana · Pump.fun</span><span>wishtree.fun</span></div>' +
    '</div>';
}

// ---------- jar scene ----------------------------------------------------------------------------------------------
type FrameManifest = { count: number; width: number; height: number; fps: number; posterFrame: number; jar: { cx: number; base: number; top: number; w: number } };
let manifestP: Promise<FrameManifest> | null = null;
const getManifest = () => (manifestP ??= fetch('/jar/frames.json').then((r) => r.json() as Promise<FrameManifest>));
const frameUrl = (i: number) => '/jar/f' + String(i).padStart(3, '0') + '.webp';

class JarScene {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private frames: (ImageBitmap | HTMLImageElement | null)[] = [];
  private m: FrameManifest | null = null;
  private current = -1;
  private raf = 0;
  private disposed = false;
  private stage: HTMLElement;
  constructor(stage: HTMLElement, canvas: HTMLCanvasElement) {
    this.stage = stage; this.canvas = canvas; this.ctx = canvas.getContext('2d', { alpha: false })!;
  }
  async start(play: boolean) {
    // Until the manifest and frames arrive, draw the poster frame with the same placement, so the fallback never jumps.
    const posterReady = this.loadPoster();
    try { this.m = await getManifest(); } catch { return; }
    if (this.disposed) return;
    await posterReady;
    this.frames = new Array(this.m.count).fill(null);
    this.resize();
    window.addEventListener('resize', this.resize);
    const last = this.m.count - 1;
    if (!play || reduceMotion.matches) { await this.load(last); this.show(last); this.stage.classList.add('live'); return; }
    // Load the opening frames first so the drop starts on time, then the rest in order.
    await this.load(0);
    if (this.disposed) return;
    this.show(0); this.stage.classList.add('live');
    const t0 = performance.now();
    const loader = this.loadRest();
    const tick = async () => {
      if (this.disposed) return;
      const want = Math.min(last, Math.floor(((performance.now() - t0) / 1000) * this.m!.fps));
      // Hold on the last loaded frame rather than skipping ahead.
      let f = want; while (f > this.current && !this.frames[f]) f--;
      if (f > this.current) this.show(f);
      if (this.current < last) this.raf = requestAnimationFrame(() => void tick());
    };
    this.raf = requestAnimationFrame(() => void tick());
    await loader;
  }
  private poster: ImageBitmap | HTMLImageElement | null = null;
  private async loadPoster() {
    try {
      const blob = await (await fetch('/jar/poster.webp')).blob();
      this.poster = 'createImageBitmap' in window ? await createImageBitmap(blob) : await new Promise<HTMLImageElement>((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(blob); });
      if (!this.m && !this.disposed && this.poster) {
        this.m = { count: 1, width: this.poster.width, height: this.poster.height, fps: 30, posterFrame: 0, jar: { cx: 0.4992, base: 0.83125, top: 0.26625, w: 0.29375 } };
        this.resize(); this.frames = [this.poster as ImageBitmap]; this.show(0); this.stage.classList.add('live');
        this.m = null; this.frames = [];
      }
    } catch { /* the <img> poster stays visible */ }
  }
  private async loadRest() {
    const n = this.m!.count;
    const queue = Array.from({ length: n }, (_, i) => i).filter((i) => !this.frames[i]);
    const workers = Array.from({ length: 6 }, async () => { while (queue.length && !this.disposed) { const i = queue.shift()!; await this.load(i); } });
    await Promise.all(workers);
  }
  private async load(i: number) {
    if (this.frames[i]) return;
    try {
      const blob = await (await fetch(frameUrl(i))).blob();
      this.frames[i] = 'createImageBitmap' in window ? await createImageBitmap(blob) : await new Promise<HTMLImageElement>((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(blob); });
    } catch { /* a missing frame is skipped */ }
  }
  private show(i: number) {
    const img = this.frames[i]; if (!img || !this.m) return;
    this.current = i;
    const cw = this.canvas.width, ch = this.canvas.height;
    const iw = this.m.width, ih = this.m.height;
    const narrow = cw / ch < 0.9;
    const dpr = cw / Math.max(1, this.stage.getBoundingClientRect().width);
    // Cover on wide screens. On tall screens, fit the jar between the headline and the actions.
    let s = Math.max(cw / iw, ch / ih);
    let dx = 0, dy = 0;
    if (narrow) {
      const left = document.querySelector('.hero-left')?.getBoundingClientRect();
      const right = document.querySelector('.hero-right')?.getBoundingClientRect();
      const top = (left ? left.bottom : ch / dpr * 0.26) * dpr + 22 * dpr;
      const bottom = (right ? right.top : ch / dpr * 0.76) * dpr - 30 * dpr;
      const jarH = (this.m.jar.base - this.m.jar.top) * ih;
      const avail = Math.max(120 * dpr, bottom - top);
      // Jar takes about 80% of the free height, capped by width; the space above stays open for the falling coin.
      s = Math.min((avail * 0.76) / jarH, (cw * 0.72) / (this.m.jar.w * iw));
      const dw0 = iw * s, dh0 = ih * s;
      dx = cw / 2 - this.m.jar.cx * dw0;
      const jarPx = jarH * s;
      const baseY = bottom - (avail - jarPx) * 0.12;
      dy = baseY - this.m.jar.base * dh0;
    }
    const dw = iw * s, dh = ih * s;
    if (!narrow) { dx = (cw - dw) / 2; dy = (ch - dh) / 2; }
    const ctx = this.ctx;
    // Extend the backdrop by stretching the image's edge rows and columns.
    ctx.fillStyle = '#d8d2c8'; ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = 'high';
    if (dy > 0) ctx.drawImage(img as CanvasImageSource, 0, 0, iw, 2, dx, 0, dw, dy + 1);
    if (dy + dh < ch) ctx.drawImage(img as CanvasImageSource, 0, ih - 2, iw, 2, dx, dy + dh - 1, dw, ch - (dy + dh) + 1);
    if (dx > 0) ctx.drawImage(img as CanvasImageSource, 0, 0, 2, ih, 0, dy, dx + 1, dh);
    if (dx + dw < cw) ctx.drawImage(img as CanvasImageSource, iw - 2, 0, 2, ih, dx + dw - 1, dy, cw - (dx + dw) + 1, dh);
    if (dy > 0 && dx > 0) ctx.drawImage(img as CanvasImageSource, 0, 0, 2, 2, 0, 0, dx + 1, dy + 1);
    if (dy > 0 && dx + dw < cw) ctx.drawImage(img as CanvasImageSource, iw - 2, 0, 2, 2, dx + dw - 1, 0, cw - (dx + dw) + 1, dy + 1);
    if (dy + dh < ch && dx > 0) ctx.drawImage(img as CanvasImageSource, 0, ih - 2, 2, 2, 0, dy + dh - 1, dx + 1, ch - (dy + dh) + 1);
    if (dy + dh < ch && dx + dw < cw) ctx.drawImage(img as CanvasImageSource, iw - 2, ih - 2, 2, 2, dx + dw - 1, dy + dh - 1, cw - (dx + dw) + 1, ch - (dy + dh) + 1);
    ctx.drawImage(img as CanvasImageSource, dx, dy, dw, dh);
  }
  private resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = this.stage.getBoundingClientRect();
    this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
    if (this.current >= 0) this.show(this.current);
  };
  dispose() { this.disposed = true; cancelAnimationFrame(this.raf); window.removeEventListener('resize', this.resize); }
}

// ---------- views ----------------------------------------------------------------------------------------------------
let cleanup: (() => void) | null = null;

async function home() {
  document.body.classList.add('is-home');
  main.innerHTML =
    '<section class="hero" aria-labelledby="hero-title">' +
      '<div class="stage" id="stage"><img src="/jar/poster.webp" alt="" fetchpriority="high" /><canvas id="jar" aria-hidden="true"></canvas></div>' +
      '<div class="hero-copy">' +
        '<div class="hero-left"><p class="eyebrow hero-kicker">Charitable launchpad on Solana</p><h1 id="hero-title">WishTree</h1></div>' +
        '<div class="hero-right">' +
          '<p class="hero-line">Every coin launched here locks 90% of its creator fees to charity.</p>' +
          '<div class="hero-actions"><a class="btn" href="/launch" data-link>Launch a coin</a><a class="link arrow" href="/coins" data-link>View coins</a></div>' +
        '</div>' +
      '</div>' +
      '<div class="hero-meta"><span>$WISH</span><button class="replay" id="replay" type="button" hidden>Replay</button><span>Pump.fun</span></div>' +
    '</section>' +
    '<section class="section" aria-labelledby="split-title"><div class="wrap">' +
      '<div class="split-head reveal"><div><p class="eyebrow" style="margin-bottom:18px">The split</p><h2 class="h2" id="split-title">Set in the same transaction that creates the coin.</h2></div>' +
      '<p class="lede">WishTree launches native Pump.fun coins. Pump’s own fee-sharing program divides each coin’s creator fees, and the split is written and locked at launch. It applies to creator fees only, never to trading volume, liquidity or supply.</p></div>' +
      '<div class="alloc reveal"><div class="alloc-cols">' +
        '<div class="alloc-col"><div class="alloc-pct">' + FEE_POLICY.community.charityBps / 100 + '<span style="font-size:.45em">%</span></div><p class="alloc-name">Charity</p><p class="alloc-note">Held in the charity treasury until it is sent to charity.</p></div>' +
        '<div class="alloc-col"><div class="alloc-pct">' + FEE_POLICY.community.creatorBps / 100 + '<span style="font-size:.5em">%</span></div><p class="alloc-name">Creator</p><p class="alloc-note">The wallet that launched the coin.</p></div>' +
        '<div class="alloc-col"><div class="alloc-pct">' + FEE_POLICY.community.operationsBps / 100 + '<span style="font-size:.5em">%</span></div><p class="alloc-name">WishTree</p><p class="alloc-note">Keeps the launchpad running.</p></div>' +
      '</div></div>' +
    '</div></section>' +
    '<section class="section" aria-labelledby="ledger-title" style="padding-top:0"><div class="wrap">' +
      '<div class="split-head reveal"><div><p class="eyebrow" style="margin-bottom:18px">The ledger</p><h2 class="h2" id="ledger-title">From fees earned to gifts received.</h2></div>' +
      '<p class="lede">Money moves through five stages. Only the last two are gifts: sent to charity, and confirmed by the charity’s receipt. Every figure below comes from WishTree’s public ledger.</p></div>' +
      '<div id="ledger" class="figures reveal" aria-live="polite"><p class="notice">Loading the ledger…</p></div>' +
    '</div></section>' +
    '<section class="section" aria-labelledby="coins-title" style="padding-top:0"><div class="wrap">' +
      '<div class="split-head reveal"><div><p class="eyebrow" style="margin-bottom:18px">Coins</p><h2 class="h2" id="coins-title">Launched through WishTree.</h2></div>' +
      '<p class="lede">Each coin is checked against the locked fee split. <a class="link arrow" href="/coins" data-link>All coins</a></p></div>' +
      '<div id="home-coins" class="reveal"><p class="notice">Loading coins…</p></div>' +
    '</div></section>';

  const stage = document.getElementById('stage')!;
  let scene = new JarScene(stage, document.getElementById('jar') as HTMLCanvasElement);
  const seen = (() => { try { return sessionStorage.getItem('wishtree.intro') === '1'; } catch { return false; } })();
  void scene.start(!seen);
  try { sessionStorage.setItem('wishtree.intro', '1'); } catch { /* ignore */ }
  const replay = document.getElementById('replay') as HTMLButtonElement;
  if (!reduceMotion.matches) replay.hidden = false;
  replay.addEventListener('click', () => { scene.dispose(); stage.classList.remove('live'); scene = new JarScene(stage, document.getElementById('jar') as HTMLCanvasElement); void scene.start(true); });
  cleanup = () => { scene.dispose(); document.body.classList.remove('is-home'); };

  const ledger = document.getElementById('ledger')!;
  api.impact().then((i) => { ledger.innerHTML = ledgerHtml(i); }).catch(() => { ledger.innerHTML = '<p class="notice">The ledger cannot be reached right now.</p>'; });
  const hc = document.getElementById('home-coins')!;
  api.tokens({ sort: 'newest', limit: 5 }).then((r) => { hc.innerHTML = r.tokens.length ? coinList(r.tokens) : emptyCoins(); }).catch(() => { hc.innerHTML = '<p class="notice">Coins cannot be loaded right now.</p>'; });
}

function ledgerHtml(i: ImpactResponse): string {
  const rows: [string, string, Amount | null, boolean][] = [
    ['Creator fees earned', 'All creator fees earned by verified coins, collected or not.', i.creatorFeesAccrued, false],
    ['Set aside for charity', 'The charity share of those creator fees.', i.charityAccrued, false],
    ['In the charity treasury', 'The charity share that has landed in the treasury.', i.charityCollected, false],
    ['Sent to charity', 'Sent on-chain from the treasury to the charity.', i.donated, true],
    ['Confirmed by receipt', 'The part of what was sent that the charity has confirmed with a receipt.', i.donationsConfirmed, true],
  ];
  return rows.map(([label, sub, amt, fin], n) =>
    '<div class="figure' + (fin ? ' is-final' : '') + '"><span class="figure-n">0' + (n + 1) + '</span><span class="figure-label">' + label + '<span class="figure-sub">' + sub + '</span></span><span class="figure-val">' + solHtml(amt) + '</span></div>').join('') +
    '<p class="asof">' + + i.verifiedLaunches + ' verified ' + (i.verifiedLaunches === 1 ? 'coin' : 'coins') + ' · Treasury balance ' + (i.treasuryBalance ? sol(i.treasuryBalance) + ' SOL' : '—') + ' · Updated ' + esc(new Date(i.updatedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + '</p>';
}

function emptyCoins(): string {
  return '<div class="empty"><p>No coins have been launched yet.</p><p class="muted">When the first coin launches through WishTree, it will be listed here with its fee split and the amount set aside for charity.</p></div>';
}

function coinList(tokens: TokenView[]): string {
  return '<div class="coin-head" aria-hidden="true"><span></span><span>Coin</span><span>In the charity treasury</span><span>Market cap</span><span>Fee split</span></div>' +
    '<ul class="coins">' + tokens.map((t) =>
      '<li><a class="coin-row" href="/coin/' + encodeURIComponent(t.mint) + '" data-link>' +
        '<img class="coin-img" src="' + esc(t.imageUrl) + '" alt="" loading="lazy" width="64" height="64" />' +
        '<span><span class="coin-name">' + esc(t.name) + '</span><span class="coin-ticker" style="display:block">$' + esc(t.ticker) + '</span></span>' +
        '<span class="coin-cell"><span class="k">In the charity treasury</span><span class="num">' + sol(t.charity.collected) + '</span>' + (t.charity.collected ? ' SOL' : '') + '</span>' +
        '<span class="coin-cell"><span class="k">Market cap</span>' + (t.market.marketCapUsd == null ? '—' : '$' + Math.round(t.market.marketCapUsd).toLocaleString('en-US')) + '</span>' +
        '<span class="coin-cell coin-status">' + statusBadge(t) + '</span>' +
      '</a></li>').join('') + '</ul>';
}

async function coins(url: URL) {
  const sort = (['newest', 'charity', 'market_cap', 'volume'].includes(url.searchParams.get('sort') ?? '') ? url.searchParams.get('sort') : 'newest') as TokenSort;
  const q = url.searchParams.get('q') ?? '';
  main.innerHTML =
    '<div class="page"><div class="page-head"><p class="eyebrow">Coins</p><h1 class="page-title">Launched through<br>WishTree.</h1></div>' +
    '<div class="page-body">' +
      '<div class="toolbar"><div class="tabs" role="group" aria-label="Sort coins">' +
        ([['newest', 'Newest'], ['charity', 'Charity treasury'], ['market_cap', 'Market cap'], ['volume', '24h volume']] as [TokenSort, string][]).map(([k, l]) => '<button class="tab" type="button" data-sort="' + k + '" aria-pressed="' + (k === sort) + '">' + (k === 'volume' ? '<span class="tab-long">24h volume</span><span class="tab-short">Volume</span>' : l) + '</button>').join('') +
      '</div><form class="search" role="search" id="search-form"><label for="q" class="eyebrow" style="white-space:nowrap">Search</label><input id="q" name="q" type="search" value="' + esc(q) + '" placeholder="Name or ticker" autocomplete="off" /></form></div>' +
      '<div id="coin-results" aria-live="polite"><p class="notice">Loading coins…</p></div>' +
      '<div id="coin-more" style="margin-top:28px"></div>' +
    '</div></div>';
  let current = { sort, q };
  let offset = 0; const limit = 24; let loaded: TokenView[] = [];
  const results = document.getElementById('coin-results')!; const more = document.getElementById('coin-more')!;
  const load = async (reset: boolean) => {
    if (reset) { offset = 0; loaded = []; results.innerHTML = '<p class="notice">Loading coins…</p>'; more.innerHTML = ''; }
    try {
      const r = await api.tokens({ sort: current.sort, search: current.q || undefined, limit, offset });
      loaded = loaded.concat(r.tokens); offset += r.tokens.length;
      results.innerHTML = loaded.length ? coinList(loaded) : (current.q ? '<div class="empty"><p>No coins match “' + esc(current.q) + '”.</p></div>' : emptyCoins());
      more.innerHTML = offset < r.total ? '<button class="btn btn-ghost btn-sm" type="button" id="more-btn">Show more</button>' : '';
      document.getElementById('more-btn')?.addEventListener('click', () => void load(false));
    } catch { results.innerHTML = '<p class="notice">Coins cannot be loaded right now.</p>'; }
  };
  const sync = () => { const p = new URLSearchParams(); if (current.sort !== 'newest') p.set('sort', current.sort); if (current.q) p.set('q', current.q); history.replaceState(null, '', '/coins' + (p.toString() ? '?' + p : '')); };
  main.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => b.addEventListener('click', () => {
    current.sort = b.dataset.sort as TokenSort;
    main.querySelectorAll('.tab').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    sync(); void load(true);
  }));
  let timer = 0;
  const input = document.getElementById('q') as HTMLInputElement;
  input.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(() => { current.q = input.value.trim(); sync(); void load(true); }, 250); });
  document.getElementById('search-form')!.addEventListener('submit', (e) => { e.preventDefault(); current.q = input.value.trim(); sync(); void load(true); });
  await load(true);
}

async function coinDetail(mint: string) {
  main.innerHTML = '<div class="page"><div class="page-body"><p class="notice">Loading coin…</p></div></div>';
  let t: TokenView;
  try { t = await api.token(mint); }
  catch (e) {
    const nf = e instanceof WishTreeError && e.code === 'not_found';
    main.innerHTML = '<div class="page"><div class="page-body"><div class="empty"><p>' + (nf ? 'This coin is not on WishTree.' : 'This coin cannot be loaded right now.') + '</p><p><a class="link arrow" href="/coins" data-link>All coins</a></p></div></div></div>';
    return;
  }
  document.title = t.name + ' ($' + t.ticker + ') · WishTree';
  const verified = t.feeSharing.status === 'verified';
  const links = [t.website ? ['Website', t.website] : null, t.x ? ['X', t.x] : null, t.telegram ? ['Telegram', t.telegram] : null].filter(Boolean) as [string, string][];
  main.innerHTML =
    '<div class="page"><div class="page-body"><p class="eyebrow" style="margin-bottom:28px"><a class="link" href="/coins" data-link>Coins</a></p>' +
    '<div class="detail"><div><img class="detail-img" src="' + esc(t.imageUrl) + '" alt="' + esc(t.name) + ' coin image" />' +
      (links.length ? '<p style="margin-top:18px; display:flex; gap:20px; flex-wrap:wrap">' + links.map(([l, u]) => '<a class="link" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer nofollow">' + l + '</a>').join('') + '</p>' : '') +
    '</div><div>' +
      '<p class="eyebrow" style="margin-bottom:14px">$' + esc(t.ticker) + (t.kind === 'official' ? ' · Official WishTree coin' : '') + '</p>' +
      '<h1>' + esc(t.name) + '</h1>' +
      '<p class="lede" style="margin-top:22px">' + esc(t.description) + '</p>' +
      '<div style="margin:26px 0 34px; display:flex; gap:22px; align-items:center; flex-wrap:wrap">' + statusBadge(t) + '<a class="link arrow" href="' + esc(t.pumpUrl) + '" target="_blank" rel="noopener noreferrer">View on Pump.fun</a></div>' +
      (!verified ? '<p class="banner" style="margin-bottom:28px"><strong>Fee split changed.</strong> This coin no longer sends 90% of its creator fees to charity.' + (t.feeSharing.reason ? ' ' + esc(t.feeSharing.reason) : '') + '</p>' : '') +
      '<dl class="kv"><dt>Set aside for charity</dt><dd>' + sol(t.charity.accrued) + (t.charity.accrued ? ' SOL' : '') + '</dd></dl>' +
      '<dl class="kv"><dt>In the charity treasury</dt><dd>' + sol(t.charity.collected) + (t.charity.collected ? ' SOL' : '') + '</dd></dl>' +
      '<dl class="kv"><dt>Waiting to be collected</dt><dd>' + sol(t.charity.pending) + (t.charity.pending ? ' SOL' : '') + '</dd></dl>' +
      '<dl class="kv"><dt>Market cap</dt><dd>' + (t.market.marketCapUsd == null ? '—' : '$' + Math.round(t.market.marketCapUsd).toLocaleString('en-US')) + '</dd></dl>' +
      '<dl class="kv"><dt>24h volume</dt><dd>' + (t.market.volume24hUsd == null ? '—' : '$' + Math.round(t.market.volume24hUsd).toLocaleString('en-US')) + '</dd></dl>' +
      '<dl class="kv"><dt>Creator</dt><dd class="mono"><a class="link" href="' + explorerAddr(t.creatorWallet) + '" target="_blank" rel="noopener noreferrer">' + esc(t.creatorWallet) + '</a></dd></dl>' +
      '<dl class="kv"><dt>Coin address</dt><dd class="mono"><a class="link" href="' + explorerAddr(t.mint) + '" target="_blank" rel="noopener noreferrer">' + esc(t.mint) + '</a></dd></dl>' +
      '<dl class="kv"><dt>Fee configuration</dt><dd class="mono"><a class="link" href="' + explorerAddr(t.feeSharing.configAddress) + '" target="_blank" rel="noopener noreferrer">' + esc(t.feeSharing.configAddress) + '</a>' + (t.feeSharing.authorityRevoked ? ' · admin revoked' : ' · admin not revoked') + '</dd></dl>' +
      '<dl class="kv"><dt>Fee recipients</dt><dd>' + (t.feeSharing.shareholders ?? []).map((s) => pct(s.shareBps) + ' <span class="mono">' + esc(short(s.address, 4)) + '</span>').join('<br>') + '</dd></dl>' +
      '<dl class="kv"><dt>Launched</dt><dd>' + date(t.createdAt) + '</dd></dl>' +
      '<p class="asof">Fee split checked ' + esc(new Date(t.feeSharing.checkedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + '.</p>' +
    '</div></div></div></div>';
}

// ---------- launch ---------------------------------------------------------------------------------------------------
const pinned = {
  treasury: (import.meta.env.VITE_TREASURY ?? '').trim(),
  operations: (import.meta.env.VITE_OPERATIONS ?? '').trim(),
  lookupTable: (import.meta.env.VITE_LOOKUP_TABLE ?? '').trim(),
};
const pinnedReady = Boolean(pinned.treasury && pinned.operations && pinned.lookupTable);
let wallet: ConnectedWallet | null = null;

async function launch() {
  main.innerHTML =
    '<div class="page"><div class="page-head"><p class="eyebrow">Launch</p><h1 class="page-title">Launch a coin.</h1>' +
    '<p class="lede">Create a native Pump.fun coin whose creator fees are split and locked at launch: ' + FEE_POLICY.community.charityBps / 100 + '% charity, ' + FEE_POLICY.community.creatorBps / 100 + '% creator, ' + FEE_POLICY.community.operationsBps / 100 + '% WishTree.</p></div>' +
    '<div class="page-body" id="launch-root"><p class="notice">Checking whether launches are open…</p></div></div>';
  const root = document.getElementById('launch-root')!;

  const interrupted = loadInterrupted();
  if (interrupted) { void resume(root, interrupted.launchId, interrupted.name, interrupted.ticker); return; }

  let statusMsg = ''; let open = false;
  try { const s = await api.status(); open = s.open; statusMsg = s.message; }
  catch { statusMsg = 'The launchpad cannot be reached right now.'; }
  renderForm(root, open && pinnedReady, open ? (pinnedReady ? '' : 'Launches are not open right now.') : statusMsg);
}

function renderForm(root: HTMLElement, canLaunch: boolean, closedMsg: string) {
  const detected = detectWallets();
  root.innerHTML =
    '<div class="launch"><form class="form" id="launch-form" novalidate>' +
      (closedMsg ? '<p class="banner" role="status"><strong>' + esc(closedMsg) + '</strong> You can prepare your coin’s details, but nothing can be launched until launches open.</p>' : '') +
      '<div class="drop"><label class="drop-box" for="image" id="drop-box"><span>Image</span><input id="image" name="image" type="file" accept="image/png,image/jpeg,image/webp,image/gif" aria-describedby="image-hint" /></label>' +
        '<div><p>Coin image</p><p class="hint" id="image-hint">PNG, JPG, WebP or GIF. Cropped to a square.</p><p class="err" id="err-image"></p></div></div>' +
      '<div class="row-2">' +
        field('name', 'Name', '<input id="name" name="name" type="text" maxlength="' + LIMITS.name + '" autocomplete="off" required />') +
        field('ticker', 'Ticker', '<input id="ticker" name="ticker" type="text" maxlength="' + LIMITS.ticker + '" autocomplete="off" autocapitalize="characters" spellcheck="false" required />') +
      '</div>' +
      field('description', 'Description', '<textarea id="description" name="description" maxlength="' + LIMITS.description + '" required></textarea>', 'Up to ' + LIMITS.description + ' characters.') +
      '<details><summary class="link" style="cursor:pointer; display:inline">Links (optional)</summary><div style="display:grid; gap:28px; margin-top:24px">' +
        field('website', 'Website', '<input id="website" name="website" type="text" inputmode="url" placeholder="https://" autocomplete="off" />') +
        '<div class="row-2">' + field('x', 'X', '<input id="x" name="x" type="text" placeholder="@handle" autocomplete="off" />') + field('telegram', 'Telegram', '<input id="telegram" name="telegram" type="text" placeholder="@handle" autocomplete="off" />') + '</div>' +
      '</div></details>' +
      '<div id="form-actions" style="display:flex; gap:20px; align-items:center; flex-wrap:wrap"></div>' +
      '<p class="alert" id="form-error" role="alert"></p>' +
    '</form>' +
    '<aside class="aside"><h2>Before you sign</h2>' +
      '<ol class="steps"><li>Connect a Solana wallet. WishTree never asks for a seed phrase or private key.</li><li>WishTree prepares the launch and checks the transaction in your browser against the fee wallets built into this site.</li><li>You review every fee and the ' + FEE_POLICY.community.charityBps / 100 + '/' + FEE_POLICY.community.creatorBps / 100 + '/' + FEE_POLICY.community.operationsBps / 100 + ' recipients before approving anything in your wallet.</li><li>The coin is live only once its locked fee split has been verified on-chain.</li></ol>' +
      '<div id="wallet-box"></div>' +
    '</aside></div>';

  const form = document.getElementById('launch-form') as HTMLFormElement;
  const imgInput = document.getElementById('image') as HTMLInputElement;
  let imageData: string | null = null;
  imgInput.addEventListener('change', async () => {
    const f = imgInput.files?.[0]; const err = document.getElementById('err-image')!; err.textContent = '';
    if (!f) return;
    try { imageData = await imageToPng(f); document.getElementById('drop-box')!.innerHTML = '<img src="' + imageData + '" alt="Selected coin image" />'; document.getElementById('drop-box')!.appendChild(imgInput); }
    catch { imageData = null; err.textContent = 'That image could not be read. Try a PNG or JPG.'; }
  });

  const walletBox = document.getElementById('wallet-box')!;
  const actions = document.getElementById('form-actions')!;
  const drawWallet = () => {
    if (wallet) {
      walletBox.innerHTML = '<div class="review-row"><span class="muted">Wallet</span><span class="mono">' + esc(short(wallet.address, 4)) + '</span></div><button class="link" type="button" id="disconnect" style="background:none;border:0;border-bottom:1px solid var(--line-2);cursor:pointer;padding:0 0 2px">Disconnect</button>';
      document.getElementById('disconnect')!.addEventListener('click', async () => { await wallet?.disconnect(); wallet = null; drawWallet(); });
      actions.innerHTML = '<button class="btn" type="submit"' + (canLaunch ? '' : ' disabled') + '>Review launch</button>';
    } else {
      walletBox.innerHTML = '<p class="eyebrow">Connect a wallet</p><div class="wallets" style="margin-top:12px">' + WALLETS.map((w) => '<button type="button" class="wallet-btn" data-wallet="' + w.id + '"><span>' + w.name + '</span><small>' + (detected.includes(w.id) ? 'Detected' : 'Not installed') + '</small></button>').join('') + '</div><p class="alert" id="wallet-error" role="alert" style="margin-top:10px"></p>';
      walletBox.querySelectorAll<HTMLButtonElement>('[data-wallet]').forEach((b) => b.addEventListener('click', async () => {
        const id = b.dataset.wallet as WalletId; const err = document.getElementById('wallet-error')!; err.textContent = '';
        if (!detectWallets().includes(id)) { err.innerHTML = WALLETS.find((w) => w.id === id)!.name + ' is not installed. <a class="link" target="_blank" rel="noopener noreferrer" href="' + WALLETS.find((w) => w.id === id)!.installUrl + '">Get it</a>'; return; }
        try {
          wallet = await connectWallet(id, { onChange: () => { wallet = null; if (location.pathname === '/launch') void launch(); } });
          drawWallet();
        } catch (e) { err.textContent = (e as Error).message; }
      }));
      actions.innerHTML = '<button class="btn" type="button" disabled>Connect a wallet to continue</button>';
    }
  };
  drawWallet();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!wallet || !canLaunch) return;
    const fd = new FormData(form);
    const input = { name: String(fd.get('name') ?? ''), ticker: String(fd.get('ticker') ?? ''), description: String(fd.get('description') ?? ''), website: String(fd.get('website') ?? ''), x: String(fd.get('x') ?? ''), telegram: String(fd.get('telegram') ?? '') };
    const { token, errors } = sanitizeToken(input);
    if (!imageData) errors.image = 'Add a coin image.';
    showFieldErrors(errors);
    if (Object.keys(errors).length) return;
    const errBox = document.getElementById('form-error')!; errBox.textContent = '';
    const btn = actions.querySelector('button')!; btn.setAttribute('disabled', ''); btn.textContent = 'Preparing…';
    try {
      const session = await startLaunch(api, pinned, wallet.address, token, imageData!);
      const { built, tx } = await buildLaunch(api, pinned, session);
      renderReview(root, session, built, tx, imageData!);
    } catch (e) {
      const we = e as WishTreeError;
      if (we.fields) showFieldErrors(we.fields);
      errBox.textContent = we.message || 'Something went wrong.';
      btn.removeAttribute('disabled'); btn.textContent = 'Review launch';
    }
  });
}

function field(id: string, label: string, control: string, hint = '') {
  return '<div class="field" data-field="' + id + '"><label for="' + id + '"><span>' + label + '</span></label>' + control + (hint ? '<span class="hint">' + hint + '</span>' : '') + '<span class="err" id="err-' + id + '"></span></div>';
}
function showFieldErrors(errors: Record<string, string>) {
  document.querySelectorAll<HTMLElement>('[data-field]').forEach((f) => { f.dataset.invalid = 'false'; const e = f.querySelector('.err'); if (e && f.dataset.field !== 'image') e.textContent = ''; });
  for (const [k, v] of Object.entries(errors)) {
    const e = document.getElementById('err-' + k); if (e) e.textContent = v;
    const f = document.querySelector<HTMLElement>('[data-field="' + k + '"]'); if (f) f.dataset.invalid = 'true';
  }
  if (errors.image) document.getElementById('err-image')!.textContent = errors.image;
}

function shareLabel(address: string, session: LaunchSession): string {
  if (address === pinned.treasury) return 'Charity treasury';
  if (address === pinned.operations) return 'WishTree operations';
  if (address === session.wallet) return 'Creator (your wallet)';
  return 'Recipient';
}

function renderReview(root: HTMLElement, session: LaunchSession, built: BuildResponse, tx: Parameters<typeof signAndSubmit>[3], image: string) {
  root.innerHTML =
    '<div class="launch"><div>' +
      '<p class="eyebrow" style="margin-bottom:14px">Review</p>' +
      '<div style="display:flex; gap:22px; align-items:center; margin-bottom:36px"><img src="' + image + '" alt="" style="width:84px;height:84px;object-fit:cover" /><div><h2 class="h3">' + esc(session.prepared.token.name) + '</h2><p class="muted">$' + esc(session.prepared.token.ticker) + '</p></div></div>' +
      '<h3 class="eyebrow" style="margin-bottom:6px">Fees</h3><div class="review">' +
        built.fees.map((f) => '<div class="review-row"><span>' + esc(f.label) + (f.note ? '<span class="review-note">' + esc(f.note) + '</span>' : '') + '</span><span class="amt">' + sol(f.amount, 6) + ' SOL</span></div>').join('') +
        '<div class="review-row total"><span>Total</span><span class="amt">' + sol(built.total, 6) + ' SOL</span></div>' +
      '</div>' +
      '<h3 class="eyebrow" style="margin:40px 0 6px">Creator fee recipients, locked at launch</h3><div class="shares">' +
        built.shareholders.map((s) => '<div class="share"><b>' + pct(s.shareBps) + '</b><span>' + shareLabel(s.address, session) + '<span class="review-note mono">' + esc(s.address) + '</span></span></div>').join('') +
      '</div>' +
      '<p class="small muted" style="margin-top:22px">Your browser has checked this transaction against the fee wallets built into this site. Your wallet will ask you to approve it.</p>' +
      '<div style="display:flex; gap:20px; align-items:center; flex-wrap:wrap; margin-top:30px"><button class="btn" type="button" id="sign">Approve in wallet</button><button class="btn btn-ghost" type="button" id="cancel">Back</button></div>' +
      '<p class="alert" id="sign-error" role="alert" style="margin-top:16px"></p>' +
    '</div><aside class="aside"><h2>Checked in your browser</h2><p class="muted small">Before your wallet opens, WishTree confirms the transaction creates this coin and writes exactly these fee recipients. If anything differs, nothing is signed.</p></aside></div>';
  document.getElementById('cancel')!.addEventListener('click', () => { clearInterrupted(); void launch(); });
  document.getElementById('sign')!.addEventListener('click', async () => {
    const btn = document.getElementById('sign') as HTMLButtonElement; const err = document.getElementById('sign-error')!;
    if (!wallet) { err.textContent = 'Connect your wallet again.'; return; }
    btn.disabled = true; btn.textContent = 'Waiting for wallet…'; err.textContent = '';
    try {
      await signAndSubmit(api, session, wallet, tx);
      renderProgress(root, session.prepared.token.name, session.prepared.token.ticker);
      const result = await trackLaunch(api, session.prepared.launchId, (p) => updateProgress(p));
      finishProgress(root, result, session);
    } catch (e) {
      err.textContent = (e as Error).message || 'The launch could not be sent.';
      btn.disabled = false; btn.textContent = 'Approve in wallet';
    }
  });
}

const STAGES: [LaunchProgress['state'][], string][] = [
  [['submitted', 'confirmed', 'verified'], 'Sent to Solana'],
  [['confirmed', 'verified'], 'Confirmed on Solana'],
  [['verified'], 'Fee split verified'],
];
function renderProgress(root: HTMLElement, name: string, ticker: string) {
  root.innerHTML = '<div class="launch"><div><p class="eyebrow" style="margin-bottom:14px">Launching</p><h2 class="h2">' + esc(name) + ' <span class="muted" style="font-size:.5em">$' + esc(ticker) + '</span></h2>' +
    '<p class="lede" id="progress-msg" style="margin:22px 0 30px" aria-live="polite">Sending…</p>' +
    '<ul class="progress-list">' + STAGES.map(([, l], i) => '<li data-stage="' + i + '">' + l + '</li>').join('') + '</ul>' +
    '<div id="progress-end" style="margin-top:30px"></div></div><aside class="aside"><h2>Keep this page open</h2><p class="muted small">You can reload safely. This browser remembers the launch and picks it up again.</p></aside></div>';
}
function updateProgress(p: LaunchProgress) {
  const msg = document.getElementById('progress-msg'); if (msg) msg.textContent = p.message;
  STAGES.forEach(([states], i) => {
    const li = document.querySelector<HTMLElement>('[data-stage="' + i + '"]'); if (!li) return;
    const reached = states.includes(p.state);
    li.className = reached ? (i === 2 || p.state === 'verified' ? 'done' : 'done') : '';
  });
}
function finishProgress(root: HTMLElement, p: LaunchProgress, session?: LaunchSession) {
  updateProgress(p);
  const end = document.getElementById('progress-end'); if (!end) return;
  if (p.nextAction === 'done' && p.state === 'verified') {
    clearInterrupted();
    end.innerHTML = '<p class="h3" style="margin-bottom:20px">Launched and verified.</p><div style="display:flex; gap:20px; flex-wrap:wrap">' +
      (p.mint ? '<a class="btn" href="/coin/' + encodeURIComponent(p.mint) + '" data-link>View coin</a>' : '') +
      (p.pumpUrl ? '<a class="btn btn-ghost" href="' + esc(p.pumpUrl) + '" target="_blank" rel="noopener noreferrer">View on Pump.fun</a>' : '') + '</div>';
  } else if (p.nextAction === 'done') {
    end.innerHTML = '<p>' + esc(p.message) + '</p>';
  } else if (p.nextAction === 'build_and_sign' && session) {
    end.innerHTML = '<button class="btn" type="button" id="rebuild">Prepare the transaction again</button>';
    document.getElementById('rebuild')!.addEventListener('click', async () => {
      try { const { built, tx } = await buildLaunch(api, pinned, session); renderReview(root, session, built, tx, session.prepared.imageUrl); }
      catch (e) { end.innerHTML = '<p class="alert">' + esc((e as Error).message) + '</p>'; }
    });
  } else {
    clearInterrupted();
    end.innerHTML = '<button class="btn" type="button" id="again">Start again</button>';
    document.getElementById('again')!.addEventListener('click', () => void launch());
  }
}

async function resume(root: HTMLElement, launchId: string, name: string, ticker: string) {
  renderProgress(root, name, ticker);
  try {
    const result = await trackLaunch(api, launchId, (p) => updateProgress(p));
    if (result.nextAction === 'build_and_sign') {
      clearInterrupted();
      const end = document.getElementById('progress-end')!;
      end.innerHTML = '<p class="muted" style="margin-bottom:18px">This launch was not signed, and nothing was charged. Start it again to continue.</p><button class="btn" type="button" id="again">Start again</button>';
      document.getElementById('again')!.addEventListener('click', () => void launch());
    } else finishProgress(root, result);
  } catch (e) {
    const end = document.getElementById('progress-end'); if (end) end.innerHTML = '<p class="alert">' + esc((e as Error).message) + '</p>';
  }
}

// ---------- transparency ---------------------------------------------------------------------------------------------
async function transparency() {
  main.innerHTML = '<div class="page"><div class="page-head"><p class="eyebrow">Transparency</p><h1 class="page-title">Every step,<br>on the record.</h1></div><div class="page-body" id="tp"><p class="notice">Loading…</p></div></div>';
  const tp = document.getElementById('tp')!;
  let t: TransparencyResponse; let impact: ImpactResponse | null = null; let board: Awaited<ReturnType<typeof api.leaderboard>> | null = null;
  try { [t, impact, board] = await Promise.all([api.transparency(), api.impact().catch(() => null), api.leaderboard(10).catch(() => null)]); }
  catch { tp.innerHTML = '<p class="notice">Transparency data cannot be loaded right now.</p>'; return; }
  const addr = (a: string | null) => (a ? '<a class="link mono" href="' + explorerAddr(a) + '" target="_blank" rel="noopener noreferrer">' + esc(a) + '</a>' : '—');
  const alloc = (k: 'community' | 'official') => { const a = t.allocation[k]; return pct(a.charityBps) + ' charity · ' + (a.creatorBps ? pct(a.creatorBps) + ' creator · ' : '') + pct(a.operationsBps) + ' WishTree'; };
  tp.innerHTML =
    '<div class="cols-2">' +
      '<div class="block"><h2 class="h3">Charity</h2>' +
        (t.charity.name ? '<p class="lede">' + esc(t.charity.name) + (t.charity.officialPartner ? ' · Official partner' : '') + '</p>' : '') +
        '<p class="lede">' + esc(t.charity.disclosure) + '</p></div>' +
      '<div class="block"><h2 class="h3">Wallets</h2>' +
        '<dl class="kv"><dt>Charity treasury</dt><dd>' + addr(t.wallets.treasury) + '</dd></dl>' +
        '<dl class="kv"><dt>WishTree operations</dt><dd>' + addr(t.wallets.operations) + '</dd></dl>' +
        '<dl class="kv"><dt>Network</dt><dd>' + esc(t.network) + '</dd></dl>' +
        '<dl class="kv"><dt>Coins launched here</dt><dd>' + alloc('community') + '</dd></dl>' +
        '<dl class="kv"><dt>$WISH</dt><dd>' + alloc('official') + '</dd></dl>' +
      '</div>' +
    '</div>' +
    (impact ? '<section style="margin-top:clamp(64px,9vw,120px)"><h2 class="h3" style="margin-bottom:28px">The ledger</h2><div class="figures">' + ledgerHtml(impact) + '</div></section>' : '') +
    '<section style="margin-top:clamp(64px,9vw,120px)" class="cols-2"><div class="block"><h2 class="h3">How to verify a coin</h2><p class="lede">' + esc(t.feeSharing.howToVerify) + '</p><p class="small muted">' + esc(t.feeSharing.caveat) + '</p>' +
      '<dl class="kv"><dt>Pump fee program</dt><dd class="mono">' + esc(t.feeSharing.program) + '</dd></dl>' +
      '<dl class="kv"><dt>Verified coins</dt><dd>' + t.feeSharing.verifiedTokens + '</dd></dl>' +
      '<dl class="kv"><dt>Coins whose split changed</dt><dd>' + t.feeSharing.changedTokens + '</dd></dl></div>' +
      '<div class="block"><h2 class="h3">Leading coins</h2><p class="small muted">Ranked by the amount in the charity treasury.</p>' +
      (board && board.entries.length ? '<ol style="list-style:none; padding:0; margin:0">' + board.entries.map((e) => '<li class="review-row"><span><span class="muted" style="margin-right:14px">' + e.rank + '</span><a class="link" href="/coin/' + encodeURIComponent(e.mint) + '" data-link>' + esc(e.name) + '</a> <span class="muted">$' + esc(e.ticker) + '</span></span><span class="amt num">' + sol(e.charityCollected) + ' SOL</span></li>').join('') + '</ol>' : '<p class="notice">' + (t.feeSharing.verifiedTokens > 0 ? 'No coin has charity funds in the treasury yet.' : 'No coins have been launched yet.') + '</p>') +
      '</div></section>' +
    '<section style="margin-top:clamp(64px,9vw,120px)"><h2 class="h3" style="margin-bottom:24px">Sent to charity</h2>' +
      (t.donations.length ? '<div class="scroll-x"><table class="table"><thead><tr><th>Date</th><th>Charity</th><th>Status</th><th class="r">Amount</th><th class="r">Transaction</th></tr></thead><tbody>' +
        t.donations.map((d) => '<tr><td>' + date(d.sentAt) + '</td><td>' + esc(d.charity) + '</td><td>' + (d.status === 'receipt_confirmed' ? 'Confirmed by receipt' + (d.receipt?.url ? ' · <a class="link" href="' + esc(d.receipt.url) + '" target="_blank" rel="noopener noreferrer">receipt</a>' : '') : 'Sent') + '</td><td class="r num">' + sol(d.amount) + ' SOL</td><td class="r"><a class="link" href="' + esc(d.explorerUrl) + '" target="_blank" rel="noopener noreferrer">View</a></td></tr>').join('') +
        '</tbody></table></div>' : '<p class="notice">Nothing has been sent to charity yet.</p>') + '</section>' +
    '<section style="margin-top:clamp(64px,9vw,120px)"><h2 class="h3" style="margin-bottom:24px">Fee collections</h2>' +
      (t.collections.length ? '<div class="scroll-x"><table class="table"><thead><tr><th>Date</th><th class="r">Total</th><th class="r">Charity</th><th class="r">Creator</th><th class="r">WishTree</th><th class="r">Transaction</th></tr></thead><tbody>' +
        t.collections.map((c) => '<tr><td>' + date(c.at) + '</td><td class="r num">' + sol(c.total) + '</td><td class="r num">' + sol(c.charity) + '</td><td class="r num">' + sol(c.creator) + '</td><td class="r num">' + sol(c.operations) + '</td><td class="r"><a class="link" href="' + esc(c.explorerUrl) + '" target="_blank" rel="noopener noreferrer">View</a></td></tr>').join('') +
        '</tbody></table></div>' : '<p class="notice">No fees have been collected yet.</p>') +
      '<dl class="kv" style="margin-top:24px"><dt>Other treasury outflows</dt><dd>' + sol(t.otherOutflows) + (t.otherOutflows ? ' SOL' : '') + '</dd></dl>' +
    '</section>';
}

function notFound() {
  main.innerHTML = '<div class="page"><div class="page-body"><div class="empty"><p>This page does not exist.</p><p><a class="link arrow" href="/" data-link>Back to WishTree</a></p></div></div></div>';
}

// ---------- router ---------------------------------------------------------------------------------------------------
async function route() {
  cleanup?.(); cleanup = null;
  const url = new URL(location.href);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  document.title = 'WishTree · $WISH';
  document.querySelectorAll<HTMLAnchorElement>('.nav a').forEach((a) => { const p = new URL(a.href).pathname; if (p === path || (p === '/coins' && path.startsWith('/coin/'))) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  window.scrollTo(0, 0);
  if (path === '/') await home();
  else if (path === '/coins') await coins(url);
  else if (path.startsWith('/coin/')) await coinDetail(decodeURIComponent(path.slice(6)));
  else if (path === '/launch') await launch();
  else if (path === '/transparency') await transparency();
  else notFound();
  reveals(main);
  onScroll();
}
document.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-link]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  const u = new URL(a.href); if (u.origin !== location.origin) return;
  e.preventDefault();
  if (u.pathname + u.search !== location.pathname + location.search) history.pushState(null, '', u.pathname + u.search);
  void route().then(() => main.focus({ preventScroll: true }));
});
window.addEventListener('popstate', () => void route());
function onScroll() {
  const hero = document.querySelector('.hero');
  top.classList.toggle('solid', !hero || window.scrollY > 40);
}
window.addEventListener('scroll', onScroll, { passive: true });

void renderFooter();
void route();
