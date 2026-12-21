import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { base58Decode, base58Encode, concat } from '../../shared/encoding';
import { FEE_POLICY, charityAllocation, allocationError, shareholdersFor, splitPayout } from '../../shared/fees';
import { cleanText, cleanUrl, isWallet, sanitizeToken } from '../../shared/input';
import * as P from '../../shared/pump';
import { collectorKey, payoutProblem, readTreasuryTx } from '../../server/fees';
import { configProblems, readEnv } from '../../server/env';
import { recipientProblem } from '../../server/readiness';
import { launchInstructions } from '../../server/pump';
import { cleanPng } from '../../server/png';
import { key, png, pngUrl, testEnv } from '../fixtures';
const sdk = createRequire(import.meta.url)('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');

describe('fee policy', () => {
  it('routes all fees to charity for both launch kinds', () => { expect(FEE_POLICY).toEqual({ community: { charityBps: 10_000, creatorBps: 0, operationsBps: 0 }, official: { charityBps: 10_000, creatorBps: 0, operationsBps: 0 } }); });
  it('rejects invalid allocations', () => {
    const a = key(); const b = key(); const s = (...x: [string, number][]) => allocationError(x.map(([address, shareBps]) => ({ address, shareBps })));
    expect(s([a, 9000], [b, 1000])).toBeNull(); expect(s()).toMatch(/Between/); expect(s([a, 9000], [b, 999])).toMatch(/100%/); expect(s([a, 10000], [b, 0])).toMatch(/positive/); expect(s([a, 5000], [a, 5000])).toMatch(/different/); expect(s([a, 10500], [b, -500])).toMatch(/positive/); expect(s([a, 9000.5], [b, 999.5])).toMatch(/whole/);
  });
  it('splits payouts to the lamport as the program does', () => {
    const list = shareholdersFor('community', { treasury: key(), operations: key(), creator: key() });
    expect(splitPayout(100_240_657n, list)).toEqual([100_240_657n]);
    for (const n of [0n, 1n, 19n, 20n, 999_999_937n]) { const p = splitPayout(n, list); expect(p.reduce((x, y) => x + y, 0n)).toBe(n); expect(p).toEqual([n]); }
  });
});

describe('our Pump encoding agrees with the official SDK', () => {
  it('addresses', () => {
    const m = new PublicKey(key()); const s = m.toBase58(); const cfg = sdk.feeSharingConfigPda(m);
    expect(P.bondingCurveAddress(s)).toBe(sdk.bondingCurvePda(m).toBase58()); expect(P.sharingConfigAddress(s)).toBe(cfg.toBase58()); expect(P.canonicalPoolAddress(s)).toBe(sdk.canonicalPumpPoolPda(m).toBase58());
    expect(P.creatorVaultAddress(cfg.toBase58())).toBe(sdk.creatorVaultPda(cfg).toBase58()); expect(P.ammCreatorVaultAuthority(cfg.toBase58())).toBe(sdk.ammCreatorVaultPda(cfg).toBase58()); expect(P.PUMP_EVENT_AUTHORITY).toBe(sdk.PUMP_EVENT_AUTHORITY_PDA.toBase58());
  });
  it('instructions, for both allocations', async () => {
    for (const kind of ['community', 'official'] as const) {
      const wallet = key(); const spec = { wallet, mint: key(), name: 'Ünï 🎄', ticker: 'ABC', metadataUri: 'https://wishtree.fun/x', shareholders: shareholdersFor(kind, { treasury: key(), operations: key(), creator: wallet }), lookupTable: key() };
      const want = P.expectedLaunchInstructions(spec); const got = await launchInstructions(spec);
      got.forEach((ix, i) => { expect(ix.programId.toBase58()).toBe(want[i].program); expect(ix.keys.map((k) => k.pubkey.toBase58())).toEqual(want[i].accounts); expect(Buffer.from(ix.data).toString('hex')).toBe(Buffer.from(want[i].data).toString('hex')); });
    }
  });
});

describe('fee-sharing proof', () => {
  const mint = key(); const list = shareholdersFor('community', { treasury: key(), operations: key(), creator: key() });
  const config = (o: { revoked?: boolean; status?: number; mint?: string; shares?: typeof list } = {}) => { const sh = o.shares ?? list; const d = Buffer.alloc(1024); Buffer.from(P.DISC.sharingConfig).copy(d); d[9] = 2; d[10] = o.status ?? 1; Buffer.from(base58Decode(o.mint ?? mint)!).copy(d, 11); d[75] = o.revoked === false ? 0 : 1; d.writeUInt32LE(sh.length, 76); sh.forEach((s, i) => { Buffer.from(base58Decode(s.address)!).copy(d, 80 + i * 34); d.writeUInt16LE(s.shareBps, 112 + i * 34); }); return { data: new Uint8Array(d), owner: P.PUMP_FEE_PROGRAM_ID }; };
  const curve = (creator = P.sharingConfigAddress(mint)) => { const d = Buffer.alloc(151); Buffer.from(P.DISC.bondingCurve).copy(d); Buffer.from(base58Decode(creator)!).copy(d, 49); return { data: new Uint8Array(d), owner: P.PUMP_PROGRAM_ID }; };
  it('passes only when every part is right', () => {
    expect(P.checkFeeSharing(mint, list, config(), curve())).toMatchObject({ ok: true, authorityRevoked: true });
    const no = (why: RegExp, c: any, b: any = curve()) => { const r = P.checkFeeSharing(mint, list, c, b); expect(r.ok).toBe(false); expect(r.reason).toMatch(why); };
    no(/no fee-sharing/, null); no(/not owned/, { ...config(), owner: key() }); no(/decoded/, { ...config(), data: new Uint8Array(1024) }); no(/can still be changed/, config({ revoked: false })); no(/not active/, config({ status: 0 })); no(/different coin/, config({ mint: key() }));
    no(/do not match/, config({ shares: [{ ...list[0], address: key() }] }));
    no(/do not match/, config({ shares: [{ ...list[0], shareBps: 9999 }, { address: key(), shareBps: 1 }] }));
    no(/not routed/, config(), curve(key())); no(/bonding curve/, config(), null); no(/bonding curve/, config(), { ...curve(), owner: key() });
  });
});

describe('treasury accounting', () => {
  const treasury = key(); const creator = key(); const ops = key(); const mint = key(); const payer = Keypair.generate();
  const event = (o: { distributed?: bigint; mint?: string; config?: string; quote?: string; list?: [string, number][] } = {}) => { const list = o.list ?? [[treasury, 9000], [creator, 500], [ops, 500]]; const n = Buffer.alloc(4); n.writeUInt32LE(list.length); const amt = Buffer.alloc(8); amt.writeBigUInt64LE(o.distributed ?? 1000n); const pk = (s: string) => base58Decode(s)!; return base58Encode(concat(P.DISC.eventCpi, P.DISC.distributeEvent, new Uint8Array(8), pk(o.mint ?? mint), pk(key()), pk(o.config ?? P.sharingConfigAddress(o.mint ?? mint)), pk(key()), n, ...list.map(([a, b]) => { const x = Buffer.alloc(34); Buffer.from(pk(a)).copy(x); x.writeUInt16LE(b, 32); return x; }), amt, pk(o.quote ?? P.SYSTEM_PROGRAM_ID))); };
  const chainTx = (delta: number, inner: { program?: string; authority?: string; data: string }[], err: unknown = null) => {
    const keys = [treasury, P.PUMP_EVENT_AUTHORITY, P.PUMP_PROGRAM_ID, ...inner.flatMap((x) => [x.program, x.authority].filter(Boolean) as string[])];
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: key(), instructions: [new TransactionInstruction({ programId: SystemProgram.programId, keys: keys.map((k) => ({ pubkey: new PublicKey(k), isSigner: false, isWritable: k === treasury })), data: Buffer.alloc(0) })] }).compileToV0Message()); tx.sign([payer]);
    const all = tx.message.staticAccountKeys.map((k) => k.toBase58()); const pre = all.map(() => 1_000_000); const post = all.map((k) => (k === treasury ? 1_000_000 + delta : 1_000_000));
    return { sig: base58Encode(tx.signatures[0]), r: { slot: 1, blockTime: 1, transaction: [Buffer.from(tx.serialize()).toString('base64'), 'base64'] as [string, string], meta: { err, fee: 5000, preBalances: pre, postBalances: post, innerInstructions: [{ index: 0, instructions: inner.map((x) => ({ programIdIndex: all.indexOf(x.program ?? P.PUMP_PROGRAM_ID), accounts: [all.indexOf(x.authority ?? P.PUMP_EVENT_AUTHORITY)], data: x.data })) }] } } };
  };
  const read = (x: ReturnType<typeof chainTx>) => readTreasuryTx(x.sig, x.r, treasury);
  it('books a treasury-only payout', () => expect(read(chainTx(1000, [{ data: event({list: [[treasury, 10000]]}) }]))).toMatchObject({ payouts: [{ charity: '1000', creator: '0', operations: '0' }] }));
  it('allocates cumulative fees equally without losing a lamport', () => {
    for (const n of [0n, 1n, 2n, 1000000000n, 10000000000000000001n]) {
      expect(charityAllocation(n)).toEqual({ marineToysForTots: n / 2n, makeAWishAmerica: n / 2n, carried: n % 2n });
    }
  });
  it('books a historical payout', () => expect(read(chainTx(900, [{ data: event() }]))).toMatchObject({ delta: '900', payouts: [{ mint, total: '1000', charity: '900', creator: '50', operations: '50' }] }));
  it('books several coins in one transaction', () => expect(read(chainTx(1800, [{ data: event() }, { data: event({ mint: key() }) }])).payouts.map((p) => p.ordinal)).toEqual([0, 1]));
  it('ignores forged events: wrong program, wrong authority, wrong configuration or a token payout', () => {
    for (const x of [{ program: key(), data: event() }, { authority: key(), data: event() }, { data: event({ config: key() }) }, { data: event({ quote: key() }) }, { data: event({ list: [[key(), 10000]] }) }]) expect(read(chainTx(5, [x])).payouts).toEqual([]);
  });
  it('refuses to book more than the treasury really received', () => { expect(() => read(chainTx(899, [{ data: event() }]))).toThrow(/treasury gained 899/); expect(() => read(chainTx(0, [{ data: event() }]))).toThrow(); });
  it('refuses failed or mislabelled transactions', () => { expect(() => read(chainTx(900, [{ data: event() }], { x: 1 }))).toThrow(/failed/); const a = chainTx(900, [{ data: event() }]); expect(() => readTreasuryTx(chainTx(1, []).sig, a.r, treasury)).toThrow(/mismatch/); });
  it('lets the collector sign nothing but Pump payouts', async () => {
    const me = payer.publicKey; const good = await sdk.PUMP_SDK.distributeCreatorFees({ mint: new PublicKey(mint), sharingConfig: { shareholders: [{ address: new PublicKey(treasury), shareBps: 10000 }] } as never, sharingConfigAddress: sdk.feeSharingConfigPda(new PublicKey(mint)) });
    expect(payoutProblem([good], me.toBase58())).toBeNull(); expect(payoutProblem([], me.toBase58())).not.toBeNull();
    expect(payoutProblem([SystemProgram.transfer({ fromPubkey: me, toPubkey: new PublicKey(ops), lamports: 1 }), good], me.toBase58())).toMatch(/instruction/);
    expect(payoutProblem([new TransactionInstruction({ ...good, data: Buffer.concat([good.data, Buffer.from([1])]) })], me.toBase58())).toMatch(/instruction/);
    expect(payoutProblem([new TransactionInstruction({ ...good, keys: [...good.keys, { pubkey: new PublicKey(ops), isSigner: true, isWritable: true }] })], me.toBase58())).toMatch(/signer/);
  });
  it('reads a collector key in either common format', () => { const k = Keypair.generate(); expect(collectorKey(base58Encode(k.secretKey))!.publicKey.equals(k.publicKey)).toBe(true); expect(collectorKey(JSON.stringify([...k.secretKey]))!.publicKey.equals(k.publicKey)).toBe(true); for (const bad of [null, '', 'abc', '[1,2]', '[']) expect(collectorKey(bad)).toBeNull(); });
});

describe('input', () => {
  const base = { name: 'Good Coin', ticker: 'GOOD', description: 'x' };
  it('cleans text and never splits characters', () => { expect(cleanText('a\u202eb\u200bc\u0000<script>', 32)).toBe('a b c script'); expect(cleanText('😀'.repeat(40), 5)).toBe('😀'.repeat(5)); expect(cleanText('x\ud800y', 9)).toBe('xy'); expect(cleanText(5, 9)).toBe(''); });
  it('limits names by bytes, as the program does', () => expect(sanitizeToken({ ...base, name: '😀'.repeat(9) }).errors.name).toMatch(/too long/));
  it('accepts only plain https links', () => { expect(cleanUrl('example.com')).toBe('https://example.com/'); for (const u of ['http://a.com', 'javascript:alert(1)', 'data:text/html,x', 'https://u:p@a.com', 'https://localhost', `https://a.com/${'x'.repeat(200)}`]) expect(cleanUrl(u), u).toBeNull(); });
  it('protects the official ticker and charity marks, including disguised spellings', () => {
    for (const name of ['WishTree', 'Wish Tree 2', 'Toys for Tots', 'TOYS-FOR-TOTS', 'ＵＳＭＣ coin', 'Marine Corps Coin']) expect(sanitizeToken({ ...base, name }).errors.name, name).toMatch(/reserved/);
    expect(sanitizeToken({ ...base, ticker: 'wish' }).errors.ticker).toMatch(/reserved/); expect(sanitizeToken({ ...base, name: 'WishTree', ticker: 'WISH' }, { official: true }).errors).toEqual({}); expect(sanitizeToken(base).errors).toEqual({});
  });
  it('tells wallets from program addresses', () => { expect(isWallet(key())).toBe(true); expect(isWallet(P.PUMP_GLOBAL)).toBe(false); expect(isWallet('x')).toBe(false); });
  it('accepts real PNGs, strips hidden data, refuses everything else', () => {
    expect(cleanPng(pngUrl())).not.toBeNull(); const dirty = png(64, 64, [['tEXt', Buffer.from('Comment\0secret')], ['eXIf', Buffer.from('gps')]]); const clean = Buffer.from(cleanPng(pngUrl(Buffer.concat([dirty, Buffer.from('<script>')])))!); expect(clean.equals(png(64, 64))).toBe(true);
    const bad = png(); bad[40] ^= 1; for (const b of [bad, png(32, 32), png(4096, 64), png().subarray(0, 60), Buffer.from('GIF89a')]) expect(cleanPng(pngUrl(b))).toBeNull(); expect(cleanPng('data:image/svg+xml;base64,AAAA')).toBeNull(); expect(cleanPng(null)).toBeNull();
  });
});

describe('configuration', () => {
  it('is closed by default', () => expect(configProblems(readEnv({}))).toEqual(['launch_disabled', 'no_database', 'no_rpc', 'no_site_url', 'no_lookup_table']));
  it('routes to the charity escrows unless a legacy treasury is set, and always on mainnet', () => { expect(readEnv({}).direct).toBe(true); expect(readEnv({ CHARITY_TREASURY_ADDRESS: key() }).direct).toBe(false); expect(readEnv({ SOLANA_NETWORK: 'mainnet-beta', CHARITY_TREASURY_ADDRESS: key() }).direct).toBe(true); expect(configProblems(readEnv({ SOLANA_NETWORK: 'mainnet-beta', CHARITY_TREASURY_ADDRESS: key() }))).toContain('legacy_fee_config'); });
  it('needs the treasury address approved by repeating it', () => { const e = testEnv(); expect(configProblems(e)).toEqual([]); expect(configProblems({ ...e, treasury: key() })).toEqual(['treasury_not_approved']); expect(configProblems({ ...e, operations: e.treasury })).toContain('wallets_overlap'); });
  it('ignores weak secrets and malformed values', () => { const e = readEnv({ ADMIN_API_TOKEN: 'short', CRON_SECRET: '', DB_SECRET: 'x', CHARITY_TREASURY_ADDRESS: 'nope', LAUNCH_ENABLED: 'TRUE', SOLANA_NETWORK: 'localnet', VERCEL: '1', SITE_URL: 'http://a.com', PRIORITY_FEE_MICROLAMPORTS: '1e99' }); expect(e).toMatchObject({ adminToken: null, cronSecret: null, dbSecret: null, treasury: null, launchEnabled: false, network: 'devnet', siteUrl: null, priorityMicroLamports: 5_000_000 }); });
  it('refuses a multisig settings account or an unfunded address as a recipient', () => { const ok = { owner: P.SYSTEM_PROGRAM_ID, lamports: 1e6, data: new Uint8Array(), executable: false }; expect(recipientProblem('T', ok)).toBeNull(); expect(recipientProblem('T', null)).toMatch(/hold/); expect(recipientProblem('T', { ...ok, lamports: 5 })).toMatch(/hold/); expect(recipientProblem('T', { ...ok, owner: 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf', data: new Uint8Array(200) })).toMatch(/not a wallet/); });
});
