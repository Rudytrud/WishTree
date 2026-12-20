import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { startPg, type TestPg } from '../pg';
import { key } from '../fixtures';
let t: TestPg;
beforeAll(async () => { t = await startPg(); }); afterAll(() => t?.stop()); beforeEach(() => t.reset());
const hex = () => randomBytes(32).toString('hex');
const row = (o = {}) => ({ launch_hash: hex(), kind: 'community', network: 'localnet', creator_wallet: key(), name: 'Coin', ticker: 'COIN', description: 'd', image_url: 'https://x/a.png', metadata_uri: `https://x/${hex()}.json`, shareholders: [{ address: key(), shareBps: 9000 }, { address: key(), shareBps: 500 }, { address: key(), shareBps: 500 }], expires_at: new Date(Date.now() + 1e6).toISOString(), ...o }) as any;
const proof = { ok: true } as any; const now = () => new Date().toISOString();
async function verified(o = {}) { const l = await t.db.launchInsert(row(o)); const mint = key(); const signature = hex(); await t.db.launchMove(l.id, ['prepared'], { state: 'built', mint }); await t.db.launchMove(l.id, ['built'], { state: 'submitted', signature }); return (await t.db.launchMove(l.id, ['submitted'], { state: 'verified', verified_at: now(), launched_at: now(), fee_status: 'verified', fee_proof: proof, fee_checked_at: now() }))!; }

describe('access control', () => {
  it('hides every table from API roles and has row-level security on all of them', async () => {
    const tables = (await t.admin.query("select c.relname, c.relrowsecurity rls from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='wishtree' and c.relkind='r'")).rows;
    expect(tables.length).toBeGreaterThan(10);
    for (const x of tables) { expect(x.rls, x.relname).toBe(true); await expect(t.anon.query(`select * from wishtree.${x.relname}`)).rejects.toThrow(/permission denied/); }
  });
  it('refuses every function without the exact secret', async () => {
    const fns = (await t.admin.query("select p.proname, pg_get_function_identity_arguments(p.oid) args, p.prosecdef, p.proconfig from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname like 'wt\\_%'")).rows;
    expect(fns.length).toBeGreaterThan(20);
    for (const f of fns) {
      expect(f.prosecdef).toBe(true); expect(f.proconfig).toContain('search_path=""');
      const n = f.args.split(',').length;
      for (const secret of ["'wrong'", 'null']) await expect(t.anon.query(`select public.${f.proname}(${[secret, ...Array(n - 1).fill('null')].join(',')})`), f.proname).rejects.toThrow(/forbidden/);
    }
  });
  it('does not expose internal helpers', async () => { await expect(t.anon.query("select wishtree.auth('x')")).rejects.toThrow(/permission denied/); });
});

describe('launch state', () => {
  it('lets only one of many simultaneous submissions win', async () => {
    const l = await t.db.launchInsert(row()); await t.db.launchMove(l.id, ['prepared'], { state: 'built', mint: key() });
    const r = await Promise.all(Array.from({ length: 12 }, () => t.db.launchMove(l.id, ['built'], { state: 'submitted', signature: hex() })));
    expect(r.filter(Boolean)).toHaveLength(1);
  });
  it('never lets two launches share a coin address or signature', async () => {
    const a = await t.db.launchInsert(row()); const b = await t.db.launchInsert(row()); const mint = key();
    await t.db.launchMove(a.id, ['prepared'], { state: 'built', mint });
    await expect(t.db.launchMove(b.id, ['prepared'], { state: 'built', mint })).rejects.toMatchObject({ code: '23505' });
  });
  it('freezes token details always, and everything once verified, even for the database owner', async () => {
    const l = await verified();
    for (const set of ["name='X'", "creator_wallet='X'", "shareholders='[]'", "metadata_uri='https://evil'", "kind='official'"]) await expect(t.admin.query(`update wishtree.launches set ${set} where id=$1`, [l.id])).rejects.toThrow(/immutable/);
    for (const set of ["state='failed'", "mint='X'", "signature='X'"]) await expect(t.admin.query(`update wishtree.launches set ${set} where id=$1`, [l.id])).rejects.toThrow(/immutable/);
  });
  it('cannot be verified without a signature and proof', async () => { const l = await t.db.launchInsert(row()); await expect(t.db.launchMove(l.id, ['prepared'], { state: 'verified' })).rejects.toThrow(/check constraint/); });
  it('allows one verified official token', async () => { await verified({ kind: 'official', ticker: 'WISH' }); await expect(verified({ kind: 'official', ticker: 'WISH' })).rejects.toMatchObject({ code: '23505' }); });
});

describe('ledger', () => {
  const tx = (o: any = {}) => ({ signature: hex(), slot: 5, blockTime: 1_797_000_000, delta: '900', payouts: [{ ordinal: 0, mint: key(), total: '1000', charity: '900', creator: '50', operations: '50' }], ...o });
  it('books a transaction once however often it is replayed, and keeps it append-only', async () => {
    const l = await verified(); const x = tx({ payouts: [{ ordinal: 0, mint: l.mint, total: '1000', charity: '900', creator: '50', operations: '50' }] });
    const r = await Promise.all(Array.from({ length: 8 }, () => t.db.recordTx(x)));
    expect(r.filter(Boolean)).toHaveLength(1);
    expect((await t.db.impact()).collected_charity).toBe('900');
    for (const q of ['update wishtree.payouts set charity_lamports=1', 'delete from wishtree.payouts', 'delete from wishtree.treasury_moves', 'delete from wishtree.audit']) await expect(t.admin.query(q)).rejects.toThrow(/append-only/);
  });
  it('counts only verified WishTree coins', async () => { await t.db.recordTx(tx()); expect(await t.db.impact()).toMatchObject({ collected_charity: '0', verified: 0 }); expect(await t.db.leaderboard(10)).toEqual([]); expect(await t.db.payouts(10)).toEqual([]); });
  it('keeps accrued, collected, donated and receipted money separate', async () => {
    const l = await verified(); await t.db.tokensUpdate([{ mint: l.mint!, pending: '2001' }]);
    await t.db.recordTx(tx({ payouts: [{ ordinal: 0, mint: l.mint, total: '1000', charity: '900', creator: '50', operations: '50' }] }));
    const out = tx({ delta: '-500', payouts: [] }); const other = tx({ delta: '-70', payouts: [] }); await t.db.recordTx(out); await t.db.recordTx(other);
    await expect(t.db.donationAdd(out.signature, key(), '501', 'C')).rejects.toThrow(/outflow/);
    await expect(t.db.donationAdd(hex(), key(), '1', 'C')).rejects.toThrow(/outflow/);
    expect((await t.db.impact()).donated).toBe('0');
    await t.db.donationAdd(out.signature, key(), '500', 'Charity');
    expect(await t.db.donationAdd(out.signature, key(), '500', 'Charity')).toBeNull();
    expect(await t.db.impact()).toMatchObject({ collected_total: '1000', collected_charity: '900', pending_total: '2001', pending_charity: '1800', donated: '500', receipted: '0', other_out: '70' });
    await t.db.donationReceipt(out.signature, 'R-1', null, now()); expect(await t.db.donationReceipt(out.signature, 'R-2', null, now())).toBeNull();
    expect((await t.db.impact()).receipted).toBe('500');
    await expect(t.admin.query('delete from wishtree.donations')).rejects.toThrow(/cannot be deleted/);
    await expect(t.admin.query('update wishtree.donations set lamports = 1')).rejects.toThrow(/immutable/);
  });
  it('stops counting waiting fees for a coin whose split was changed', async () => {
    const l = await verified(); await t.db.tokensUpdate([{ mint: l.mint!, pending: '1000', fee_status: 'changed', fee_proof: { ok: false } as any }]);
    expect(await t.db.impact()).toMatchObject({ verified: 0, changed: 1, pending_charity: '0' });
  });
});

describe('infrastructure', () => {
  it('rate limits atomically across parallel requests', async () => { const r = await Promise.all(Array.from({ length: 30 }, () => t.db.rate('k', 5, 0.001))); expect(r.filter((x) => x === true)).toHaveLength(5); });
  it('gives a cron lease to one holder and frees it after expiry', async () => { const r = await Promise.all([1, 2, 3, 4].map(() => t.db.lease('x', 1))); expect(r.filter(Boolean)).toHaveLength(1); await new Promise((f) => setTimeout(f, 1200)); expect(await t.db.lease('x', 1)).toBe(true); });
  it('allows one open collection per coin', async () => { const m = key(); const r = await Promise.all([1, 2, 3, 4, 5].map(() => t.db.collectionOpen(m, '5'))); const id = r.find(Boolean)!; expect(r.filter(Boolean)).toHaveLength(1); await t.db.collectionMove(id, 'open', 'failed'); expect(await t.db.collectionOpen(m, '5')).toBeTruthy(); });
  it('stores assets immutably', async () => { const id = 'abcdefghijklmnop.json'; await t.db.assetPut(id, 'application/json', Buffer.from('{"a":1}')); expect(Buffer.from((await t.db.assetGet(id))!.b64, 'base64').toString()).toBe('{"a":1}'); await expect(t.db.assetPut(id, 'application/json', Buffer.from('x'))).rejects.toThrow(); await expect(t.admin.query("update wishtree.assets set body='x'")).rejects.toThrow(/append-only/); });
  it('treats search wildcards literally and sorts by charity', async () => {
    const a = await verified({ name: 'Alpha' }); const b = await verified({ name: 'Beta_x' });
    await t.db.recordTx({ signature: hex(), slot: 1, blockTime: null, delta: '900', payouts: [{ ordinal: 0, mint: a.mint!, total: '1000', charity: '900', creator: '50', operations: '50' }] });
    expect((await t.db.tokens({ search: '%', sort: 'newest', limit: 10, offset: 0 })).total).toBe(0);
    expect((await t.db.tokens({ search: 'a_x', sort: 'newest', limit: 10, offset: 0 })).tokens.map((x) => x.mint)).toEqual([b.mint]);
    expect((await t.db.tokens({ sort: 'charity', limit: 10, offset: 0 })).tokens.map((x) => x.mint)).toEqual([a.mint, b.mint]);
    const tok = (await t.db.tokens({ mint: a.mint, sort: 'newest', limit: 1, offset: 0 })).tokens[0] as any; expect(tok).toMatchObject({ collected_charity: '900', payouts: 1 }); expect(tok.launch_hash).toBeUndefined(); expect(tok.signed_tx).toBeUndefined();
  });
});
