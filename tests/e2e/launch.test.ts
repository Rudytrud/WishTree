import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import BN from 'bn.js';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { createApi, type WishTreeApi } from '../../client/api';
import { buildLaunch, signAndSubmit, startLaunch, trackLaunch, type PinnedConfig } from '../../client/launch';
import { connectWallet } from '../../client/wallet';
import { bytesToBase64, base58Encode } from '../../shared/encoding';
import { sharingConfigAddress, creatorVaultAddress, decodeSharingConfig } from '../../shared/pump';
import { JsonRpc } from '../../server/rpc';
import { chainProblems } from '../../server/readiness';
import { collectDue, readFeeStates, recheckFeeSharing, scanTreasury, settleCollections } from '../../server/fees';
import { runCron } from '../../server/router';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { startChain, serve, sleep, type TestChain } from '../chain';
import { startPg, type TestPg } from '../pg';
import { TOKEN, pngUrl, testEnv } from '../fixtures';

const require = createRequire(import.meta.url);
const pump = require('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');
const amm = require('@pump-fun/pump-swap-sdk') as typeof import('@pump-fun/pump-swap-sdk');
let c: TestChain; let db: TestPg; let env: Env; let deps: Deps; let api: WishTreeApi; let base: string; let server: Server; let pinned: PinnedConfig;
const treasury = Keypair.generate(); const ops = Keypair.generate(); const gas = Keypair.generate(); const alice = Keypair.generate(); const trader = Keypair.generate();
const lam = async (k: PublicKey) => BigInt(await c.conn.getBalance(k, 'confirmed'));

/** Installs a fake Phantom for `kp`, connected through the real wallet adapter code. */
async function wallet(kp: Keypair, mutate?: (tx: VersionedTransaction) => VersionedTransaction) {
  (globalThis as any).phantom = { solana: { isPhantom: true, publicKey: kp.publicKey, connect: async () => ({ publicKey: kp.publicKey }), disconnect: async () => undefined,
    signTransaction: async (tx: VersionedTransaction) => { const t = mutate ? mutate(tx) : tx; t.sign([kp]); return t; } } };
  return connectWallet('phantom');
}
async function launch(kp: Keypair, token = TOKEN, onProgress: (s: string) => void = () => undefined) {
  const s = await startLaunch(api, pinned, kp.publicKey.toBase58(), token, pngUrl());
  const { built, tx } = await buildLaunch(api, pinned, s);
  const before = await lam(kp.publicKey);
  await signAndSubmit(api, s, await wallet(kp), tx);
  const done = await trackLaunch(api, s.prepared.launchId, (p) => onProgress(p.state), { intervalMs: 300 });
  return { s, built, done, mint: s.mint.publicKey, cost: before - (await lam(kp.publicKey)) };
}
async function buy(mint: PublicKey, sol: number, v3 = false) {
  const online = new pump.OnlinePumpSdk(c.conn); const global = await online.fetchGlobal(); const feeConfig = await online.fetchFeeConfig();
  const st = await online.fetchBuyState(mint, trader.publicKey, TOKEN_2022_PROGRAM_ID); const quote = new BN(Math.round(sol * 1e9));
  const amount = pump.getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: quote } as never);
  const args = { global, ...st, mint, user: trader.publicKey, amount, quoteAmount: quote, slippage: 5, tokenProgram: TOKEN_2022_PROGRAM_ID } as never;
  return c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...(v3 ? await pump.PUMP_SDK.buyV3Instructions(args) : await pump.PUMP_SDK.buyV2Instructions(args))], [trader]);
}

beforeAll(async () => {
  [c, db] = await Promise.all([startChain(), startPg()]);
  for (const [k, n] of [[treasury, 0.01], [ops, 0.01], [gas, 0.2], [alice, 2], [trader, 500]] as const) c.fund(k.publicKey, n);
  env = testEnv({ rpcUrl: c.url, treasury: treasury.publicKey.toBase58(), operations: ops.publicKey.toBase58(), lookupTable: await c.makeTable(), collectionEnabled: true, collectorSecret: base58Encode(gas.secretKey) });
  deps = { env, db: db.db, rpc: new JsonRpc(c.url, 30_000) };
  ({ url: base, server } = await serve(() => deps, () => env));
  api = createApi(base, fromIp); pinned = { treasury: env.treasury!, operations: env.operations!, lookupTable: env.lookupTable! };
}, 120_000);
let ip = 0; beforeEach(() => { ip++; }); // each test is a different visitor, so the rate limiter stays on
const fromIp: typeof fetch = (u, i) => fetch(u, { ...i, headers: { ...(i?.headers as object), 'x-real-ip': `10.0.0.${ip}` } });
afterAll(async () => { server?.close(); c?.stop(); await db?.stop(); });

describe.sequential('launch to donation on a fork of devnet', () => {
  let coin: PublicKey; let first: Awaited<ReturnType<typeof launch>>;

  it('opens only when the chain checks pass', async () => { expect(await chainProblems(env, deps.rpc)).toEqual([]); expect(await api.status()).toMatchObject({ open: true, reasons: [] }); });
  it('refuses unfrozen or altered lookup tables', async () => {
    expect(await chainProblems({ ...env, lookupTable: await c.makeTable(undefined, false) }, deps.rpc)).toEqual(['Lookup table is not frozen.']);
    const { LAUNCH_TABLE_ADDRESSES } = await import('../../shared/pump'); const evil = [...LAUNCH_TABLE_ADDRESSES]; evil[4] = trader.publicKey.toBase58();
    expect(await chainProblems({ ...env, lookupTable: await c.makeTable(evil) }, deps.rpc)).toEqual(['Lookup table contents are wrong.']);
  }, 60_000);

  it('creates the coin and the locked 90/5/5 split in one approval', async () => {
    const states: string[] = []; first = await launch(alice, TOKEN, (s) => states.push(s)); coin = first.mint;
    expect(first.done).toMatchObject({ state: 'verified', nextAction: 'done', pumpUrl: `https://pump.fun/coin/${coin.toBase58()}` });
    expect(first.done.feeSharing).toMatchObject({ status: 'verified', authorityRevoked: true, shareholders: [{ address: env.treasury, shareBps: 9000 }, { address: alice.publicKey.toBase58(), shareBps: 500 }, { address: env.operations, shareBps: 500 }] });
    // cross-check our own decoder with the official SDK
    const acct = (await c.conn.getAccountInfo(new PublicKey(sharingConfigAddress(coin.toBase58()))))!; const sdk = pump.PUMP_SDK.decodeSharingConfig(acct);
    expect(decodeSharingConfig(acct.data)!.shareholders).toEqual(sdk.shareholders.map((h) => ({ address: h.address.toBase58(), shareBps: h.shareBps }))); expect(sdk.adminRevoked).toBe(true); expect(pump.isSharingConfigEditable({ sharingConfig: sdk })).toBe(false);
    expect(first.cost.toString()).toBe(first.built.total.lamports); // the wallet paid exactly what was disclosed
    console.log(`launch cost ${first.built.total.sol} SOL; states ${[...new Set(states)].join(' > ')}`);
  }, 90_000);

  it('serves the metadata exactly as committed on-chain', async () => {
    const uri = new URL(first.s.prepared.metadataUri); const meta = await (await fetch(base + uri.pathname)).json() as any;
    expect(meta).toMatchObject({ name: TOKEN.name, symbol: TOKEN.ticker }); const img = await fetch(base + new URL(meta.image).pathname); expect(img.headers.get('content-type')).toBe('image/png');
  });

  it('makes the split impossible to change afterwards', async () => {
    const ix = await pump.PUMP_SDK.updateFeeShares({ authority: alice.publicKey, mint: coin, currentShareholders: [treasury.publicKey, alice.publicKey, ops.publicKey], newShareholders: [{ address: alice.publicKey, shareBps: 10_000 }], bondingCurveComplete: false });
    await expect(c.send([ix], [alice])).rejects.toThrow(/6009|0x1779|revoked/);
  });

  it('is idempotent when the same signed launch is submitted again, in parallel', async () => {
    const s = await startLaunch(api, pinned, alice.publicKey.toBase58(), { ...TOKEN, ticker: 'TWICE' }, pngUrl()); const { tx } = await buildLaunch(api, pinned, s); tx.sign([alice, s.mint]); const b64 = bytesToBase64(tx.serialize());
    const r = await Promise.all([1, 2, 3].map(() => api.submit(s.prepared.launchId, b64))); expect(new Set(r.map((x) => x.signature)).size).toBe(1);
    expect((await trackLaunch(api, s.prepared.launchId, () => undefined, { intervalMs: 300 })).state).toBe('verified');
    await expect(api.build(s.prepared.launchId, Keypair.generate().publicKey.toBase58())).rejects.toMatchObject({ code: 'already_submitted' });
    expect((await c.conn.getSignaturesForAddress(s.mint.publicKey)).filter((x) => !x.err)).toHaveLength(1);
  }, 60_000);

  it('recovers a launch the wallet broadcast itself', async () => {
    const s = await startLaunch(api, pinned, alice.publicKey.toBase58(), { ...TOKEN, ticker: 'SELF' }, pngUrl()); const { tx } = await buildLaunch(api, pinned, s); tx.sign([alice, s.mint]);
    await c.finalized(await c.conn.sendTransaction(tx)); // bypasses WishTree entirely
    for (let i = 0; i < 20 && (await api.recover(s.mint.publicKey.toBase58())).state !== 'verified'; i++) await sleep(400);
    expect(await api.recover(s.mint.publicKey.toBase58())).toMatchObject({ state: 'verified', nextAction: 'done' });
  }, 60_000);

  it('survives a wallet that edits the transaction', async () => {
    const s = await startLaunch(api, pinned, alice.publicKey.toBase58(), { ...TOKEN, ticker: 'EDIT' }, pngUrl()); const { tx } = await buildLaunch(api, pinned, s);
    const w = await wallet(alice, (t) => { if (t.signatures.every((x) => x.every((b) => b === 0))) t.message.compiledInstructions[0].data[1] ^= 1; return t; }); // edits only while unsigned, like Phantom
    await signAndSubmit(api, s, w, tx); expect((await trackLaunch(api, s.prepared.launchId, () => undefined, { intervalMs: 300 })).state).toBe('verified');
  }, 60_000);

  it('collects bonding-curve fees 90/5/5 and books them once', async () => {
    await buy(coin, 0.5); await buy(coin, 0.3, true); // old-style and v3 trades keep fees in different places
    const [st] = await readFeeStates(deps.rpc, [coin.toBase58()]); expect(st.pending).toBeGreaterThan(0n); expect(st.curve!.unsweptCreatorFee).toBeGreaterThan(0n);
    deps.env.minCollectLamports = st.pending + 1n; expect((await collectDue(deps)).sent).toHaveLength(0); // too small to be worth it
    c.fund(new PublicKey(creatorVaultAddress(sharingConfigAddress(coin.toBase58()))), 0.2); // stand-in for more volume
    deps.env.minCollectLamports = 10_000_000n;
    const [t0, a0, o0] = await Promise.all([lam(treasury.publicKey), lam(alice.publicKey), lam(ops.publicKey)]);
    const rep = await collectDue(deps); expect(rep.errors).toEqual([]); expect(rep.sent.map((x) => x.mint)).toEqual([coin.toBase58()]);
    expect((await collectDue(deps)).sent).toHaveLength(0); // one in flight per coin
    await c.finalized(rep.sent[0].signature); expect(await settleCollections(deps)).toBe(1);
    const [t1, a1, o1] = await Promise.all([lam(treasury.publicKey), lam(alice.publicKey), lam(ops.publicKey)]); const [t, a, o] = [t1 - t0, a1 - a0, o1 - o0];
    expect(Number(t) / Number(t + a + o)).toBeCloseTo(0.9, 6); expect(a).toBe(o);
    const scan = await scanTreasury(deps, { pageSize: 3, pages: 20 }); expect(scan.failed).toBe(0); expect(scan.booked).toBeGreaterThan(0);
    expect(await scanTreasury(deps)).toMatchObject({ booked: 0, failed: 0 }); // replay books nothing
    const [p] = await db.db.payouts(5); expect(p).toMatchObject({ signature: rep.sent[0].signature, mint: coin.toBase58(), charity: t.toString(), creator: a.toString(), operations: o.toString() });
    const imp = await api.impact(); expect(imp.charityCollected.lamports).toBe(t.toString()); expect(imp.donated.lamports).toBe('0'); expect(imp.treasuryBalance!.lamports).toBe(t1.toString());
  }, 120_000);

  it('counts a payout triggered by a stranger through the public endpoint', async () => {
    await buy(coin, 0.2); c.fund(new PublicKey(creatorVaultAddress(sharingConfigAddress(coin.toBase58()))), 0.1);
    const before = BigInt((await api.impact()).charityCollected.lamports); const b = await api.buildCollection(coin.toBase58(), trader.publicKey.toBase58());
    const tx = VersionedTransaction.deserialize(Buffer.from(b.transaction, 'base64')); tx.sign([trader]); const t0 = await lam(treasury.publicKey); const sig = await c.conn.sendTransaction(tx); await c.finalized(sig);
    await scanTreasury(deps); expect(BigInt((await api.impact()).charityCollected.lamports) - before).toBe((await lam(treasury.publicKey)) - t0);
    await expect(api.buildCollection(coin.toBase58(), trader.publicKey.toBase58())).rejects.toMatchObject({ code: 'nothing_to_collect' });
  }, 60_000);

  it('keeps collecting after graduation to PumpSwap', async () => {
    const curve = async () => pump.PUMP_SDK.decodeBondingCurve((await c.conn.getAccountInfo(pump.bondingCurvePda(coin)))!);
    for (let i = 0; i < 20 && !(await curve()).complete; i++) await buy(coin, 8);
    expect((await curve()).complete).toBe(true);
    const global = await new pump.OnlinePumpSdk(c.conn).fetchGlobal();
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), await pump.PUMP_SDK.migrateV2Instruction({ withdrawAuthority: global.withdrawAuthority, mint: coin, user: trader.publicKey, tokenProgram: TOKEN_2022_PROGRAM_ID } as never)], [trader]);
    const pool = pump.canonicalPumpPoolPda(coin); const online = new amm.OnlinePumpAmmSdk(c.conn); const st = await online.swapSolanaState(pool, trader.publicKey);
    expect(st.pool.coinCreator.toBase58()).toBe(sharingConfigAddress(coin.toBase58())); // the pool inherits the locked split
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, st.userBaseTokenAccount, trader.publicKey, coin, TOKEN_2022_PROGRAM_ID), ...(await amm.PUMP_AMM_SDK.buyQuoteInput(st, new BN(3e9), 10))], [trader]);
    const [s] = await readFeeStates(deps.rpc, [coin.toBase58()]); expect(s.graduated).toBe(true); expect(s.pending).toBeGreaterThan(0n); console.log(`post-graduation creator fees waiting: ${s.pending} lamports`);
    deps.env.minCollectLamports = 1_000_000n; const t0 = await lam(treasury.publicKey); const rep = await collectDue(deps); expect(rep.errors).toEqual([]); expect(rep.sent.map((x) => x.mint)).toContain(coin.toBase58());
    await c.finalized(rep.sent.find((x) => x.mint === coin.toBase58())!.signature); await settleCollections(deps); await scanTreasury(deps);
    const gain = (await lam(treasury.publicKey)) - t0; expect(gain).toBeGreaterThan(0n); expect((await db.db.payouts(1))[0].charity).toBe(gain.toString());
    const tok = await api.token(coin.toBase58()); expect(tok.feeSharing.status).toBe('verified');
  }, 180_000);

  it('records a donation from the chain, then its receipt', async () => {
    const charity = Keypair.generate().publicKey; const sig = await c.send([SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: charity, lamports: 50_000_000 })], [treasury]);
    await scanTreasury(deps); expect((await api.transparency()).otherOutflows.lamports).toBe('50005000'); // visible before anyone labels it
    const admin = (path: string, body: unknown, token = env.adminToken) => fetch(`${base}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const d = { signature: sig, destination: charity.toBase58(), charity: 'Test Charity' };
    expect((await admin('admin/donations', d, 'x'.repeat(40))).status).toBe(401); expect((await admin('admin/donations', { ...d, destination: trader.publicKey.toBase58() })).status).toBe(400);
    expect((await admin('admin/donations', d)).status).toBe(201); expect((await admin('admin/donations', d)).status).toBe(409);
    expect(await api.impact()).toMatchObject({ donated: { lamports: '50000000' }, donationsConfirmed: { lamports: '0' } });
    expect((await admin('admin/donations/receipt', { signature: sig, reference: 'RCPT-1', receivedAt: new Date().toISOString() })).status).toBe(200);
    const i = await api.impact(); expect(i.donationsConfirmed.lamports).toBe('50000000'); expect(i.donations[0]).toMatchObject({ status: 'receipt_confirmed', receipt: { reference: 'RCPT-1' } });
    expect((await api.transparency()).otherOutflows.lamports).toBe('0');
  }, 60_000);

  it('ranks by collected charity and lists every verified coin', async () => {
    const l = await api.leaderboard(); expect(l.entries[0]).toMatchObject({ rank: 1, mint: coin.toBase58() }); expect(l.entries.every((e) => BigInt(e.charityCollected.lamports) > 0n)).toBe(true);
    const list = await api.tokens({ sort: 'charity' }); expect(list.total).toBe(4); expect(list.tokens[0]).toMatchObject({ mint: coin.toBase58(), market: { graduated: true, bondingProgressPct: 100, volume24hUsd: null } });
    const other = list.tokens.find((x) => x.ticker === 'TWICE')!; expect(other.market.marketCapSol).toBeGreaterThan(0); expect(other.charity.collected.lamports).toBe('0');
    expect((await api.tokens({ search: 'twice' })).tokens).toHaveLength(1); const t = await api.transparency(); expect(t.feeSharing).toMatchObject({ verifiedTokens: 4, changedTokens: 0 }); expect(t.collections.length).toBe(3);
  });

  it('flags a coin whose on-chain split changes', async () => {
    const cfg = sharingConfigAddress(coin.toBase58()); const acct = (await c.conn.getAccountInfo(new PublicKey(cfg)))!; const evil = Buffer.from(acct.data); alice.publicKey.toBuffer().copy(evil, 80); // as a Pump.fun takeover would
    c.net.setAccount(cfg, acct.lamports, evil, acct.owner.toBase58()); await sleep(1500); await recheckFeeSharing(deps);
    expect((await api.token(coin.toBase58())).feeSharing).toMatchObject({ status: 'changed' }); expect((await api.impact()).verifiedLaunches).toBe(3); expect((await api.leaderboard()).entries.some((e) => e.mint === coin.toBase58())).toBe(false);
    await expect(api.buildCollection(coin.toBase58(), trader.publicKey.toBase58())).rejects.toMatchObject({ code: 'conflict' });
    c.net.setAccount(cfg, acct.lamports, acct.data, acct.owner.toBase58()); await sleep(1500); await recheckFeeSharing(deps); expect((await api.token(coin.toBase58())).feeSharing.status).toBe('verified');
  }, 60_000);

  it('works with a multisig vault (a program-derived address) as treasury, and launches the official 90/10 token for admins only', async () => {
    const vault = PublicKey.findProgramAddressSync([Buffer.from('vault')], SystemProgram.programId)[0]; c.fund(vault, 0.01);
    const e2 = { ...env, treasury: vault.toBase58(), treasuryApproved: vault.toBase58() }; const s2 = await serve(() => ({ ...deps, env: e2 }), () => e2);
    try {
      const body = { wallet: alice.publicKey.toBase58(), token: { name: 'WishTree', ticker: 'WISH', description: 'Official' }, image: pngUrl(), kind: 'official' as const };
      await expect(createApi(s2.url, fromIp).prepare(body)).rejects.toMatchObject({ code: 'unauthorized' });
      const authed = createApi(s2.url, (u, i) => fromIp(u, { ...i, headers: { ...(i?.headers as object), authorization: `Bearer ${env.adminToken}` } })); const pin = { ...pinned, treasury: e2.treasury };
      const s = await startLaunch(authed, pin, body.wallet, body.token, body.image, 'official'); const { tx } = await buildLaunch(authed, pin, s); await signAndSubmit(authed, s, await wallet(alice), tx);
      const p = await trackLaunch(authed, s.prepared.launchId, () => undefined, { intervalMs: 300 }); expect(p.feeSharing!.shareholders).toEqual([{ address: vault.toBase58(), shareBps: 9000 }, { address: env.operations, shareBps: 1000 }]);
    } finally { s2.server.close(); }
  }, 90_000);

  it('runs the whole scheduled job cleanly', async () => {
    const r = await fetch(`${base}/api/cron/run`, { headers: { authorization: `Bearer ${env.cronSecret}` } }); expect(r.status).toBe(200); const j = await r.json() as any; expect(JSON.stringify(j)).not.toContain('"error"'); expect(j.collect.status).toBe('ok');
    expect((await fetch(`${base}/api/cron/run`)).status).toBe(401); expect(await runCron(deps)).toEqual({ skipped: 'another run is in progress' });
  }, 60_000);

  it('stops new launches at once when paused, but not recovery', async () => {
    const post = (b: unknown) => fetch(`${base}/api/admin/pause`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.adminToken}` }, body: JSON.stringify(b) });
    await post({ paused: true }); expect(await api.status()).toMatchObject({ open: false, reasons: ['launch_paused'] });
    await expect(api.build('x'.repeat(32), coin.toBase58())).rejects.toMatchObject({ code: 'launches_closed' }); expect((await api.recover(coin.toBase58())).state).toBe('verified'); await post({ paused: false });
  });
});
