// /api/charity-transfers: settled SOL donations per charity, as recorded by donate.gg, for every verified WishTree coin.
//
// Ported from the website's original worker (website/worker/index.js), which tracked one owner-chosen coin. Here the
// set of coins is every verified WishTree launch, so nobody has to register a coin by hand. The response shape and
// status values are unchanged, so website/public/fees.js works as before.
//
// donate.gg's anonymous API allows about 20 requests a minute per IP, and every visitor polls this route, so the
// donate.gg reads are shared: one refresh at a time (database lease), at most a few coins per refresh, and the result
// cached in the database for everyone else.
import type { Deps } from './launch.js';

const TOYS = '1756826b-8b9b-5f09-a95c-98ff34592a89';
const WISH = '9b4dae4e-d8c1-4322-a594-35a4858296b2';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const KEY = 'charity_transfers';
const FRESH_MS = 30_000;
const COINS_PER_REFRESH = 4;
const MAX_PAGES = 10;

/** `read` is set once a coin has been read successfully; a later failure keeps those last good totals and sets `error`. */
interface CoinScan { count: number; toys: string; wish: string; matched: boolean; at: number; read: boolean; error?: string }
interface Cache { at: number; coins: Record<string, CoinScan> }
export interface TransfersBody { status: 'prelaunch' | 'waiting' | 'syncing' | 'confirmed' | 'paused' | 'unmatched'; marineToysForTots?: string; makeAWishAmerica?: string; asOf?: number; coins?: number }

type Fetcher = typeof fetch;
async function readSource(f: Fetcher, base: string, mint: string, path: string): Promise<any> {
  const res = await f(`${base}/api/v2/coins/101/${mint}/${path}`, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5500) });
  if (res.status === 404 && path === 'stats') return null;
  if (!res.ok) throw new Error(`donate.gg HTTP ${res.status}`);
  return res.json();
}

/** Re-reads one coin's settled donations from donate.gg. Same validation as the original worker. */
export async function scanCoin(f: Fetcher, base: string, mint: string, prior: CoinScan | undefined, now: number): Promise<CoinScan> {
  const info = await readSource(f, base, mint, 'stats');
  const target = info === null ? 0 : info?.stats?.settledCount;
  if (!Number.isSafeInteger(target) || target < 0) throw new Error('Invalid stats');
  if (prior?.read && !prior.error && prior.count === target) return { ...prior, at: now };
  const scan: CoinScan = { count: 0, toys: '0', wish: '0', matched: false, at: now, read: true };
  let cursor: string | null = null; const seen = new Set<string>();
  for (let page = 0; target > 0 && page < MAX_PAGES; page++) {
    const p: any = await readSource(f, base, mint, 'donations?status=settled&limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    if (!Array.isArray(p?.items) || !(p.nextCursor === null || typeof p.nextCursor === 'string')) throw new Error('Invalid donation page');
    for (const gift of p.items) {
      if (gift.status !== 'settled' || gift.coin?.address !== mint || gift.coin.chainId !== 101 || !gift.id || !gift.transactionHash) throw new Error('Unexpected donation');
      if (seen.has(gift.id)) continue;
      seen.add(gift.id); scan.count++;
      if (gift.token?.address !== SOL_MINT || gift.token.chainId !== 101 || gift.token.decimals !== 9) continue;
      for (const share of gift.beneficiaries ?? []) {
        if (share.type !== 'charity' || ![TOYS, WISH].includes(share.id)) continue;
        if (!/^[0-9]{1,30}$/.test(share.amountAtomic)) throw new Error('Invalid amount');
        if (share.id === TOYS) scan.toys = String(BigInt(scan.toys) + BigInt(share.amountAtomic));
        else scan.wish = String(BigInt(scan.wish) + BigInt(share.amountAtomic));
        scan.matched = true;
      }
    }
    cursor = p.nextCursor;
    if (!cursor) break;
  }
  if (scan.count !== target) throw new Error('History changed while reading');
  return scan;
}

async function verifiedMints(d: Deps): Promise<string[]> {
  const out: string[] = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const r = await d.db.tokens({ sort: 'newest', limit: 100, offset });
    out.push(...r.tokens.map((t) => t.mint!).filter(Boolean));
    if (r.tokens.length < 100) break;
  }
  return out;
}

export function summarize(mints: string[], cache: Cache): TransfersBody {
  if (!mints.length) return { status: 'prelaunch' };
  const scans = mints.map((m) => cache.coins[m]);
  const good = scans.filter((s): s is CoinScan => !!s?.read);
  if (!good.length) return { status: scans.some((s) => s?.error) ? 'paused' : 'syncing' };
  const toys = good.reduce((a, s) => a + BigInt(s.toys), 0n), wish = good.reduce((a, s) => a + BigInt(s.wish), 0n);
  const asOf = Math.min(...good.map((s) => s.at));
  const base = { marineToysForTots: toys.toString(), makeAWishAmerica: wish.toString(), asOf, coins: mints.length };
  if (good.length < mints.length || good.some((s) => s.error)) return { status: scans.some((s) => s?.error) ? 'paused' : 'syncing', ...base };
  const settled = good.reduce((a, s) => a + s.count, 0);
  if (!settled) return { status: 'waiting', ...base };
  if (!good.some((s) => s.matched)) return { status: 'unmatched', ...base };
  return { status: 'confirmed', ...base };
}

export async function charityTransfers(d: Deps, f: Fetcher = fetch): Promise<TransfersBody> {
  const now = (d.now ?? Date.now)();
  const mints = await verifiedMints(d);
  if (!mints.length) return { status: 'prelaunch' };
  const cache: Cache = (await d.db.kvGet<Cache>(KEY)) ?? { at: 0, coins: {} };
  const stale = mints.some((m) => !cache.coins[m] || now - cache.coins[m].at > FRESH_MS);
  if (stale && now - cache.at > 5_000 && (await d.db.lease(KEY, 25))) {
    // Coins never read come first, then the oldest readings.
    const due = [...mints].sort((a, b) => (cache.coins[a]?.at ?? -1) - (cache.coins[b]?.at ?? -1)).slice(0, COINS_PER_REFRESH);
    for (const mint of due) {
      try { cache.coins[mint] = await scanCoin(f, d.env.donateApi, mint, cache.coins[mint], now); }
      catch (e) { cache.coins[mint] = { ...(cache.coins[mint] ?? { count: 0, toys: '0', wish: '0', matched: false, read: false }), at: now, error: (e as Error).message.slice(0, 120) }; }
    }
    cache.at = now;
    await d.db.kvSet(KEY, cache);
  }
  return summarize(mints, cache);
}
