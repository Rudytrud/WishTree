// The launch state machine against a misbehaving network: real database, scripted RPC.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { createApi, type WishTreeApi } from '../../client/api';
import { buildLaunch, startLaunch, type PinnedConfig } from '../../client/launch';
import { base58Encode, bytesToBase64 } from '../../shared/encoding';
import { RpcFailure, type Rpc, type SigStatus } from '../../server/rpc';
import { scanTreasury } from '../../server/fees';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { clearReadinessCache } from '../../server/readiness';
import * as ready from '../../server/readiness';
import { serve } from '../chain';
import { startPg, type TestPg } from '../pg';
import { TOKEN, key, pngUrl, testEnv } from '../fixtures';

let t: TestPg; let server: Server; let base: string; let api: WishTreeApi; let env: Env; let pin: PinnedConfig; let chain: ReturnType<typeof fakeChain>; let n = 0;
const wallet = Keypair.generate(); const acct = (lamports: number) => ({ lamports, owner: '11111111111111111111111111111111', data: new Uint8Array(), executable: false });
function fakeChain() {
  const s = { height: 100, status: null as SigStatus | null, minted: new Set<string>(), sends: [] as string[], sendError: null as Error | null, sigs: [] as any[], cost: 12_000_000 };
  const rpc: Rpc = {
    getTransaction: async () => null, getGenesisHash: async () => 'local', getBlockHeight: async () => s.height, getSignatureStatus: async () => s.status, getSignatures: async () => s.sigs,
    getAccounts: async (a) => a.map((x) => (x === wallet.publicKey.toBase58() ? acct(1e9) : s.minted.has(x) ? acct(1) : null)), getLatestBlockhash: async () => ({ blockhash: key(), lastValidBlockHeight: s.height + 150 }),
    simulate: async (_t, w) => ({ err: null, logs: [], unitsConsumed: 1, lamports: w.map(() => 1e9 - s.cost) }), send: async (x) => { s.sends.push(x); if (s.sendError) throw s.sendError; return 'sig'; },
  };
  return { s, rpc };
}
beforeAll(async () => {
  vi.spyOn(ready, 'readiness').mockResolvedValue({ reasons: [], details: [] });
  t = await startPg(); env = testEnv(); pin = { treasury: env.treasury!, operations: env.operations!, lookupTable: env.lookupTable! };
  ({ server, url: base } = await serve(() => ({ env, db: t.db, rpc: chain.rpc }) as Deps, () => env));
});
beforeEach(async () => { await t.reset(); chain = fakeChain(); clearReadinessCache(); n++; api = createApi(base, (u, i) => fetch(u, { ...i, headers: { ...(i?.headers as object), 'x-real-ip': `10.1.0.${n}` } })); });
afterAll(async () => { server.close(); await t.stop(); });
async function signed() { const s = await startLaunch(api, pin, wallet.publicKey.toBase58(), TOKEN, pngUrl()); const { tx } = await buildLaunch(api, pin, s); tx.sign([wallet, s.mint]); return { s, id: s.prepared.launchId, tx, b64: bytesToBase64(tx.serialize()), sig: base58Encode(tx.signatures[0]), mint: s.mint.publicKey.toBase58() }; }

describe('network failures', () => {
  it('keeps a launch bound after a timeout, resends identical bytes, and never offers a second transaction', async () => {
    const x = await signed(); chain.s.sendError = new RpcFailure('sendTransaction: TimeoutError', false);
    expect(await api.submit(x.id, x.b64)).toMatchObject({ state: 'submitted', nextAction: 'wait', signature: x.sig }); chain.s.sendError = null;
    await api.progress(x.id); expect(new Set(chain.s.sends).size).toBe(1); expect(chain.s.sends.length).toBeGreaterThan(1);
    await expect(api.build(x.id, key())).rejects.toMatchObject({ code: 'already_submitted' });
  });
  it('allows a rebuild only after finalized block height passes expiry and the coin does not exist', async () => {
    const x = await signed(); await api.submit(x.id, x.b64); chain.s.height = 250; expect((await api.progress(x.id)).state).toBe('submitted'); chain.s.height = 270; expect((await api.progress(x.id)).state).toBe('submitted');
    chain.s.height = 271; chain.s.minted.add(x.mint); expect((await api.progress(x.id)).state).toBe('submitted'); // coin exists: the node just has not indexed it
    chain.s.minted.clear(); expect(await api.progress(x.id)).toMatchObject({ state: 'expired', nextAction: 'build_and_sign' }); expect((await api.build(x.id, key())).transaction).toBeTruthy();
  });
  it('notices an "expired" launch that landed after all', async () => {
    const x = await signed(); await api.submit(x.id, x.b64); chain.s.height = 400; expect((await api.progress(x.id)).state).toBe('expired');
    chain.s.minted.add(x.mint); chain.s.sigs = [{ signature: 'later', err: null }, { signature: x.sig, err: null }]; chain.s.status = { err: null, confirmationStatus: 'confirmed' };
    await expect(api.build(x.id, key())).rejects.toMatchObject({ code: 'already_submitted' }); expect(await api.progress(x.id)).toMatchObject({ state: 'confirmed', signature: x.sig });
  });
  it('releases the launch after a definite refusal but locks the coin address', async () => {
    const x = await signed(); chain.s.sendError = new RpcFailure('sendTransaction: custom program error: 0x1', true, -32002); await expect(api.submit(x.id, x.b64)).rejects.toMatchObject({ code: 'insufficient_funds' });
    expect(await api.progress(x.id)).toMatchObject({ state: 'built', mintLocked: true }); await expect(api.build(x.id, key())).rejects.toMatchObject({ code: 'mint_locked' }); expect((await api.build(x.id, x.mint)).mint).toBe(x.mint);
    chain.s.height = 1000; expect((await api.progress(x.id)).state).toBe('expired'); expect((await api.build(x.id, key())).transaction).toBeTruthy(); // lost key: freed once provably dead
  });
  it('treats an on-chain failure as nothing created', async () => { const x = await signed(); chain.s.status = { err: { x: 1 }, confirmationStatus: 'confirmed' }; expect((await api.submit(x.id, x.b64)).state).toBe('submitted'); chain.s.status = { err: { x: 1 }, confirmationStatus: 'finalized' }; expect(await api.progress(x.id)).toMatchObject({ state: 'expired', nextAction: 'build_and_sign' }); });
  it('never calls a launch verified while the proof is unavailable', async () => { const x = await signed(); chain.s.status = { err: null, confirmationStatus: 'finalized' }; expect((await api.submit(x.id, x.b64)).state).toBe('submitted'); expect((await api.tokens()).total).toBe(0); expect((await api.impact()).verifiedLaunches).toBe(0); });
  it('refuses a late signature before sending it', async () => { const x = await signed(); chain.s.height = 251; await expect(api.submit(x.id, x.b64)).rejects.toMatchObject({ code: 'launch_expired' }); expect(chain.s.sends).toHaveLength(0); });
  it('stops launches that would cost too much', async () => { chain.s.cost = 60_000_000; await expect(signed()).rejects.toMatchObject({ code: 'cost_too_high' }); });
  it('reports an unreachable network without changing anything', async () => { const x = await signed(); chain.rpc.getSignatureStatus = async () => { throw new RpcFailure('timeout', false); }; await expect(api.submit(x.id, x.b64)).rejects.toMatchObject({ code: 'chain_unavailable' }); expect(await t.db.launchGet('signature', x.sig)).toMatchObject({ state: 'submitted' }); });
});

describe('hostile clients', () => {
  it('rejects forged, partial, swapped and foreign transactions without binding them', async () => {
    const x = await signed(); const y = await signed(); const edit = (f: (tx: VersionedTransaction) => void) => { const c = VersionedTransaction.deserialize(x.tx.serialize()); f(c); return bytesToBase64(c.serialize()); };
    const no = (b64: string, code: string) => expect(api.submit(x.id, b64)).rejects.toMatchObject({ code });
    await no(edit((c) => { c.signatures[0] = new Uint8Array(64).fill(9); }), 'bad_signature'); await no(edit((c) => { c.signatures[1] = new Uint8Array(64); }), 'bad_signature'); await no(y.b64, 'transaction_rejected'); await no('AAAA', 'transaction_rejected');
    await no(edit((c) => { c.message.compiledInstructions[0].data[1] ^= 1; c.sign([wallet, x.s.mint]); }), 'wallet_modified_transaction');
    await no(edit((c) => { const d = c.message.compiledInstructions.at(-1)!.data; d[44] ^= 1; c.sign([wallet, x.s.mint]); }), 'transaction_rejected'); // edited split, genuinely signed
    expect(chain.s.sends).toHaveLength(0); expect(await t.db.launchGet('mint', x.mint)).toMatchObject({ state: 'built', signature: null });
  }, 30_000);
  it('ignores client attempts to choose recipients, percentages or state', async () => {
    const r = await api.prepare({ wallet: wallet.publicKey.toBase58(), token: TOKEN, image: pngUrl(), shareholders: [{ address: wallet.publicKey.toBase58(), shareBps: 10000 }], treasury: wallet.publicKey.toBase58(), state: 'verified' } as any);
    expect(r.shareholders.map((s) => [s.address, s.shareBps])).toEqual([[env.treasury, 10000]]);
  });
  it('refuses the treasury or operations wallet as creator', async () => { for (const w of [env.treasury!, env.operations!]) await expect(api.prepare({ wallet: w, token: TOKEN, image: pngUrl() })).rejects.toMatchObject({ code: 'invalid_input', fields: { wallet: expect.any(String) } }); });
  it('cannot take another launch\'s coin address or guess its id', async () => { const x = await signed(); const s = await startLaunch(api, pin, wallet.publicKey.toBase58(), TOKEN, pngUrl()); await expect(api.build(s.prepared.launchId, x.mint)).rejects.toMatchObject({ code: 'mint_taken' }); await expect(api.progress('A'.repeat(32))).rejects.toMatchObject({ code: 'not_found' }); await expect(api.recover(key())).rejects.toMatchObject({ code: 'not_found' }); });
  it('never reveals the launch id', async () => { const x = await signed(); const l = (await t.admin.query('select to_jsonb(l) j from wishtree.launches l')).rows[0].j; expect(JSON.stringify(l)).not.toContain(x.id); expect(x.s.prepared.metadataUri).not.toContain(x.id); expect(JSON.stringify(await api.recover(x.mint))).not.toContain(x.id); });
  it('lets the browser catch a server that lies about the treasury', async () => {
    const lying = { ...pin, treasury: key() }; await expect(startLaunch(api, lying, wallet.publicKey.toBase58(), TOKEN, pngUrl())).rejects.toThrow(/different fee recipients/);
    const s = await startLaunch(api, pin, wallet.publicKey.toBase58(), TOKEN, pngUrl()); await expect(buildLaunch(api, { ...pin, lookupTable: key() }, s)).rejects.toThrow(/lookup table/i); s.shareholders = [{ ...s.shareholders[0], address: key() }, ...s.shareholders.slice(1)]; await expect(buildLaunch(api, pin, s)).rejects.toThrow(/fee split/);
  });
});

describe('http surface', () => {
  const post = (path: string, body: string, h: Record<string, string> = {}) => fetch(`${base}/api/${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-real-ip': `10.2.0.${n}`, ...h } });
  it('refuses wrong methods, origins, types, sizes and bodies', async () => {
    expect((await fetch(`${base}/api/launch/build`)).status).toBe(405); expect((await fetch(`${base}/api/nope`)).status).toBe(404); expect((await post('launch/recover', '{}', { origin: 'https://evil.example' })).status).toBe(403); expect((await post('launch/recover', '{}', { 'content-type': 'text/plain;application/json' })).status).toBe(415);
    expect((await post('launch/recover', '{bad')).status).toBe(400); expect((await post('launch/recover', '[]')).status).toBe(400); expect((await post('launch/recover', JSON.stringify({ a: 'x'.repeat(9000) }))).status).toBe(413);
  });
  it('protects admin and cron, and refuses both when no token is configured', async () => {
    for (const p of ['admin/pause', 'admin/donations', 'admin/donations/receipt']) expect((await post(p, '{}')).status, p).toBe(401); expect((await fetch(`${base}/api/admin/health`)).status).toBe(401); expect((await fetch(`${base}/api/cron/run`, { headers: { authorization: 'Bearer ' } })).status).toBe(401);
    const saved = env.adminToken; env.adminToken = null; expect((await post('admin/pause', '{"paused":true}', { authorization: 'Bearer null' })).status).toBe(401); env.adminToken = saved;
  });
  it('rate limits one visitor without affecting another', async () => { const codes = await Promise.all(Array.from({ length: 16 }, () => post('launch/build', '{}').then((r) => r.status))); expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(5); expect((await post('launch/build', '{}', { 'x-real-ip': '10.3.0.1' })).status).toBe(400); });
  it('returns honest zeros and nulls when there is no data', async () => { expect(await api.impact()).toMatchObject({ charityAccrued: { lamports: '0' }, charityAllocation: { marineToysForTots: { lamports: '0' }, makeAWishAmerica: { lamports: '0' }, carried: { lamports: '0' } }, donated: { lamports: '0' }, treasuryBalance: null, donations: [], verifiedLaunches: 0 }); expect((await api.leaderboard()).entries).toEqual([]); const tr = await api.transparency(); expect(tr.beneficiaries.map(x => x.shareBps)).toEqual([5000, 5000]); expect(tr.charity).toMatchObject({ name: null, officialPartner: false }); expect(tr.charity.disclosure).toMatch(/not affiliated/); });
  it('does not leak internal errors', async () => { chain.rpc.getSignatureStatus = async () => { throw new Error('https://rpc.example/?api-key=SECRET'); }; const x = await signed(); const r = await post('launch/submit', JSON.stringify({ launchId: x.id, transaction: x.b64 })); const b = await r.text(); expect(r.status).toBe(500); expect(b).not.toContain('SECRET'); });
});

describe('treasury scan', () => {
  it('resumes a long history in pages without gaps, even when new transactions arrive midway', async () => {
    const all = Array.from({ length: 25 }, (_, i) => ({ signature: `s${String(i).padStart(3, '0')}`, slot: i, err: null, blockTime: 1 }));
    chain.rpc.getSignatures = async (_a, o) => { const d = [...all].reverse(); const from = o.before ? d.findIndex((x) => x.signature === o.before) + 1 : 0; const to = o.until ? d.findIndex((x) => x.signature === o.until) : d.length; return d.slice(from, to).slice(0, o.limit); };
    const d = { env, db: t.db, rpc: chain.rpc } as Deps; const run = () => scanTreasury(d, { pageSize: 4, pages: 2, batch: 1 }); const count = async () => Number((await t.admin.query('select count(*) c from wishtree.chain_queue')).rows[0].c);
    await run(); expect(await count()).toBe(8); all.push({ signature: 's025', slot: 25, err: null, blockTime: 1 }, { signature: 's026', slot: 26, err: null, blockTime: 1 }); for (let i = 0; i < 5; i++) await run(); expect(await count()).toBe(27); await run(); expect(await count()).toBe(27);
  });
  it('refuses to mix ledgers when the treasury changes', async () => { const d = { env, db: t.db, rpc: chain.rpc } as Deps; await scanTreasury(d); await expect(scanTreasury({ ...d, env: { ...env, treasury: key() } })).rejects.toThrow(/treasury address changed/); });
});
