// One function serves every /api route. Each route declares its method, rate limit, body size and who may call it.
import { timingSafeEqual, createHash } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isPubkey } from '../shared/input.js';
import type { TokenSort } from '../shared/api-types.js';
import { Db, supabaseCall } from './db.js';
import { addDonation, addReceipt } from './donations.js';
import { readEnv, type Env } from './env.js';
import { ApiError } from './errors.js';
import { buildPublicPayout, collectDue, recheckFeeSharing, scanTreasury, settleCollections } from './fees.js';
import { donateDue } from './donate.js';
import { charityTransfers } from './transfers.js';
import { sendDevBuy } from './launch.js';
import { advance, build, findLaunch, prepare, progressOf, recover, submit, type Deps } from './launch.js';
import { refreshMarkets } from './market.js';
import { readiness, statusBody } from './readiness.js';
import { JsonRpc, RpcFailure } from './rpc.js';
import { impactView, leaderboardView, tokenView, transparencyView } from './views.js';

interface Bucket { name: string; capacity: number; refill: number }
const B = {
  read: { name: 'read', capacity: 90, refill: 1.5 }, launch: { name: 'launch', capacity: 10, refill: 0.1 }, progress: { name: 'progress', capacity: 40, refill: 0.5 },
  collect: { name: 'collect', capacity: 6, refill: 0.05 }, admin: { name: 'admin', capacity: 20, refill: 0.2 },
} satisfies Record<string, Bucket>;

interface Ctx { req: VercelRequest; env: Env; deps: Deps; body: any; query: Record<string, string>; param: string; admin: boolean }
interface Reply { status?: number; body: unknown; cache?: string; raw?: { type: string; data: Buffer } }
interface Route { method: 'GET' | 'POST'; path: RegExp; bucket: Bucket | null; auth?: 'admin' | 'cron'; maxBody?: number; needs?: 'db' | 'chain'; run(c: Ctx): Promise<Reply> }

const tokenMatches = (req: VercelRequest, want: string | null): boolean => {
  const got = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
  if (!want || !got) return false;
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(got), h(want));
};
async function requireOpen(c: Ctx) {
  const { reasons } = await readiness(c.env, c.deps.db, c.deps.rpc);
  if (reasons.length) throw new ApiError(503, 'launches_closed', 'Launches are not open right now.', { reasons });
}
const clamp = (v: string | undefined, d: number, min: number, max: number) => { const n = Number.parseInt(v ?? '', 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d; };

export const ROUTES: Route[] = [
  // ---- launchpad
  { method: 'GET', path: /^launch\/status$/, bucket: B.read, async run(c) { const { reasons } = await readiness(c.env, c.env.dbSecret ? c.deps.db : null, c.env.rpcUrl ? c.deps.rpc : null); return { body: statusBody(c.env, reasons), cache: 'public, s-maxage=10' }; } },
  { method: 'POST', path: /^launch\/prepare$/, bucket: B.launch, maxBody: 1_500_000, needs: 'chain', async run(c) { await requireOpen(c); return { body: await prepare(c.deps, c.body, c.admin) }; } },
  { method: 'POST', path: /^launch\/build$/, bucket: B.launch, needs: 'chain', async run(c) { await requireOpen(c); return { body: await build(c.deps, c.body.launchId, c.body.mint, c.body.devBuyLamports) }; } },
  { method: 'POST', path: /^launch\/devbuy$/, bucket: B.launch, needs: 'chain', async run(c) { return { body: await sendDevBuy(c.deps, c.body.launchId, c.body.transaction) }; } },
  { method: 'POST', path: /^launch\/submit$/, bucket: B.launch, needs: 'chain', async run(c) { await requireOpen(c); return { body: await submit(c.deps, c.body.launchId, c.body.transaction) }; } },
  // Progress and recovery keep working while launches are paused, so nobody is stranded mid-launch.
  { method: 'POST', path: /^launch\/progress$/, bucket: B.progress, needs: 'chain', async run(c) { return { body: progressOf(await advance(c.deps, await findLaunch(c.deps, c.body.launchId))) }; } },
  { method: 'POST', path: /^launch\/recover$/, bucket: B.progress, needs: 'chain', async run(c) { return { body: await recover(c.deps, c.body.mint) }; } },
  // ---- public data
  { method: 'GET', path: /^tokens$/, bucket: B.read, needs: 'db', async run(c) {
    const limit = clamp(c.query.limit, 24, 1, 100); const offset = clamp(c.query.offset, 0, 0, 100_000);
    const sort: TokenSort = (['newest', 'charity', 'market_cap', 'volume'] as const).find((s) => s === c.query.sort) ?? 'newest';
    const r = await c.deps.db.tokens({ search: c.query.search?.slice(0, 64), sort, limit, offset });
    await refreshMarkets(c.deps, r.tokens).catch((e) => console.error('[market]', (e as Error).message));
    return { body: { tokens: r.tokens.map(tokenView), total: r.total, limit, offset, updatedAt: new Date().toISOString() }, cache: 'public, s-maxage=15, stale-while-revalidate=60' };
  } },
  { method: 'GET', path: /^tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, bucket: B.read, needs: 'db', async run(c) {
    if (!isPubkey(c.param)) throw new ApiError(400, 'bad_request', 'Invalid coin address.');
    const r = await c.deps.db.tokens({ mint: c.param, sort: 'newest', limit: 1, offset: 0 });
    if (!r.tokens[0]) throw new ApiError(404, 'not_found', 'That coin is not a verified WishTree launch.');
    await refreshMarkets(c.deps, r.tokens).catch((e) => console.error('[market]', (e as Error).message));
    return { body: tokenView(r.tokens[0]), cache: 'public, s-maxage=15, stale-while-revalidate=60' };
  } },
  { method: 'GET', path: /^charity-transfers$/, bucket: B.read, needs: 'db', async run(c) { return { body: await charityTransfers(c.deps), cache: 'public, s-maxage=15, stale-while-revalidate=60' }; } },
  { method: 'GET', path: /^impact$/, bucket: B.read, needs: 'db', async run(c) { return { body: await impactView(c.deps.db, c.env), cache: 'public, s-maxage=30, stale-while-revalidate=120' }; } },
  { method: 'GET', path: /^leaderboard$/, bucket: B.read, needs: 'db', async run(c) { return { body: await leaderboardView(c.deps.db, clamp(c.query.limit, 50, 1, 100)), cache: 'public, s-maxage=30, stale-while-revalidate=120' }; } },
  { method: 'GET', path: /^transparency$/, bucket: B.read, needs: 'db', async run(c) { return { body: await transparencyView(c.deps.db, c.env), cache: 'public, s-maxage=30, stale-while-revalidate=120' }; } },
  { method: 'GET', path: /^asset\/([A-Za-z0-9_-]{16,40}\.(?:png|json))$/, bucket: null, needs: 'db', async run(c) {
    const a = await c.deps.db.assetGet(c.param);
    if (!a) throw new ApiError(404, 'not_found', 'Not found.');
    return { body: null, raw: { type: a.type, data: Buffer.from(a.b64, 'base64') }, cache: 'public, max-age=31536000, s-maxage=31536000, immutable' };
  } },
  { method: 'POST', path: /^collect\/build$/, bucket: B.collect, needs: 'chain', async run(c) { return { body: await buildPublicPayout(c.deps, c.body.mint, c.body.payer) }; } },
  // ---- administration
  { method: 'POST', path: /^admin\/pause$/, bucket: B.admin, auth: 'admin', needs: 'db', async run(c) {
    if (typeof c.body.paused !== 'boolean') throw new ApiError(400, 'bad_request', 'Send { "paused": true } or { "paused": false }.');
    await c.deps.db.kvSet('launch_paused', c.body.paused); await c.deps.db.audit('admin', 'launch:pause', { paused: c.body.paused });
    return { body: { paused: c.body.paused } };
  } },
  { method: 'GET', path: /^admin\/health$/, bucket: B.admin, auth: 'admin', needs: 'chain', async run(c) { const r = await readiness(c.env, c.deps.db, c.deps.rpc); const i = await c.deps.db.impact(); return { body: { ...r, ledger: { pending: i.queue_pending, stuck: i.queue_error, otherOutflows: i.other_out }, changedTokens: i.changed, lastCron: await c.deps.db.kvGet('last_cron') } }; } },
  { method: 'POST', path: /^admin\/donations$/, bucket: B.admin, auth: 'admin', needs: 'chain', async run(c) { return { status: 201, body: await addDonation(c.deps, c.body) }; } },
  { method: 'POST', path: /^admin\/donations\/receipt$/, bucket: B.admin, auth: 'admin', needs: 'db', async run(c) { return { body: await addReceipt(c.deps, c.body) }; } },
  // ---- scheduled work
  { method: 'GET', path: /^cron\/run$/, bucket: null, auth: 'cron', needs: 'chain', run: async (c) => ({ body: await runCron(c.deps) }) },
];

/** Every step is independent and safe to repeat; one failing does not stop the others. */
export async function runCron(d: Deps): Promise<Record<string, unknown>> {
  if (!(await d.db.lease('cron', 90))) return { skipped: 'another run is in progress' };
  const deadline = (d.now ?? Date.now)() + 45_000; const out: Record<string, unknown> = { startedAt: new Date().toISOString() };
  const step = async (name: string, f: () => Promise<unknown>) => { if ((d.now ?? Date.now)() > deadline) { out[name] = 'skipped: out of time'; return; } try { out[name] = await f(); } catch (e) { out[name] = { error: (e as Error).message.slice(0, 200) }; console.error(`[cron:${name}]`, (e as Error).message); } };
  await step('launches', async () => { let n = 0; for (const l of await d.db.launchesOpen(25)) { const a = await advance(d, l).catch(() => null); if (a && a.state !== l.state) n++; } return { moved: n }; });
  await step('settle', () => settleCollections(d));
  await step('feeSharing', () => recheckFeeSharing(d));
  if (d.env.direct) await step('donate', () => donateDue(d, { deadline }));
  else if (d.env.treasury) {
    await step('collect', () => collectDue(d));
    await step('ledger', () => scanTreasury(d, { deadline }));
  }
  await d.db.kvSet('last_cron', out);
  return out;
}

function checkOrigin(req: VercelRequest, env: Env) {
  const origin = req.headers.origin;
  if (req.method === 'GET' || !origin) return;
  let host = ''; try { host = new URL(origin).host; } catch { /* opaque origin */ }
  if (host !== (req.headers['x-forwarded-host'] ?? req.headers.host) && !env.allowedOrigins.includes(origin)) throw new ApiError(403, 'origin', 'Cross-origin request refused.');
}
const clientIp = (req: VercelRequest) => (String(req.headers['x-real-ip'] ?? '').trim() || String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || 'unknown').slice(0, 64);

const memory = new Map<string, { tokens: number; at: number }>();
export function takeMemory(key: string, b: Bucket, now = Date.now()): boolean {
  const cur = memory.get(key) ?? { tokens: b.capacity, at: now };
  const tokens = Math.min(b.capacity, cur.tokens + ((now - cur.at) / 1000) * b.refill);
  if (memory.size > 20_000) memory.clear();
  memory.set(key, { tokens: tokens < 1 ? tokens : tokens - 1, at: now });
  return tokens >= 1;
}
async function limit(db: Db | null, key: string, b: Bucket): Promise<boolean> {
  if (!takeMemory(key, { ...b, capacity: b.capacity * 2 })) return false; // cheap local guard in front of the shared one
  if (!db) return true;
  try { return await db.rate(key, b.capacity, b.refill); } catch { return takeMemory(`fallback:${key}`, b); }
}

export type MakeDeps = (env: Env) => Deps;
const liveDeps: MakeDeps = (env) => ({ env, db: new Db(supabaseCall(env)), rpc: new JsonRpc(env.rpcUrl ?? '') });

export function createHandler(makeDeps: MakeDeps = liveDeps, getEnv: () => Env = () => readEnv()) {
  return async (req: VercelRequest, res: VercelResponse): Promise<void> => {
    const send = (status: number, body: unknown, cache = 'no-store') => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', cache); res.status(status).end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const inner = req.query?.__path;
      const path = (url.pathname.replace(/^\/api\/?/, '').replace(/^index$/, '') || (Array.isArray(inner) ? inner.join('/') : inner ?? '')).replace(/\/+$/, '');
      const hits = ROUTES.filter((r) => r.path.test(path));
      const route = hits.find((r) => r.method === (req.method === 'HEAD' ? 'GET' : req.method));
      if (!hits.length) throw new ApiError(404, 'not_found', 'Unknown endpoint.');
      if (!route) { res.setHeader('Allow', hits.map((r) => r.method).join(', ')); throw new ApiError(405, 'method', 'Method not allowed.'); }
      const env = getEnv(); const deps = makeDeps(env); const hasDb = !!(env.supabaseUrl && env.supabaseKey && env.dbSecret);
      checkOrigin(req, env);
      if (route.bucket && !(await limit(hasDb ? deps.db : null, `${route.bucket.name}:${clientIp(req)}`, route.bucket))) { res.setHeader('Retry-After', '10'); throw new ApiError(429, 'rate_limited', 'Too many requests. Wait a few seconds and try again.'); }
      const admin = tokenMatches(req, env.adminToken);
      if (route.auth === 'admin' && !admin) throw new ApiError(401, 'unauthorized', 'Not allowed.');
      if (route.auth === 'cron' && !tokenMatches(req, env.cronSecret)) throw new ApiError(401, 'unauthorized', 'Not allowed.');
      if (route.needs && !hasDb) throw new ApiError(503, 'not_configured', 'The database is not configured yet.');
      if (route.needs === 'chain' && !env.rpcUrl) throw new ApiError(503, 'not_configured', 'The Solana connection is not configured yet.');
      let body: any;
      if (route.method === 'POST') {
        // Exact media type: "text/plain;application/json" would skip the browser's cross-origin preflight.
        if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? '').trim())) throw new ApiError(415, 'content_type', 'Send JSON.');
        let given: unknown; try { given = req.body; } catch { throw new ApiError(400, 'bad_json', 'Request body must be a JSON object.'); }
        const size = Math.max(Number(req.headers['content-length'] ?? 0), typeof given === 'string' ? given.length : JSON.stringify(given ?? null).length);
        if (size > (route.maxBody ?? 8_000)) throw new ApiError(413, 'too_large', 'Request body too large.');
        try { body = typeof given === 'string' ? JSON.parse(given) : given; } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad_json', 'Request body must be a JSON object.');
      }
      const query = Object.fromEntries(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(Array.isArray(v) ? v[0] : v ?? '')]));
      const r = await route.run({ req, env, deps, body, query, param: route.path.exec(path)?.[1] ?? '', admin });
      if (r.raw) { res.setHeader('Content-Type', r.raw.type); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Content-Security-Policy', "default-src 'none'"); res.setHeader('Cache-Control', r.cache!); res.status(200).end(req.method === 'HEAD' ? undefined : r.raw.data); return; }
      send(r.status ?? 200, r.body, r.cache);
    } catch (e) {
      if (e instanceof ApiError) return send(e.status, { error: e.code, message: e.message, ...e.extra });
      if (e instanceof RpcFailure) { console.error('[rpc]', e.message); return send(503, { error: 'chain_unavailable', message: 'Solana is not answering right now. Nothing was lost; try again in a moment.' }); }
      console.error('[api]', e instanceof Error ? e.message : e);
      send(500, { error: 'internal', message: 'Something went wrong on the server. Try again.' });
    }
  };
}
