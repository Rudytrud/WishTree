// Direct charity routing, end to end on a fork: the real Pump, Pump fee, PumpSwap and donate.gg relay programs,
// the real API over HTTP, the real database, the browser client with its independent transaction check.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import BN from 'bn.js';
import { ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { createApi, type WishTreeApi } from '../../client/api';
import { buildLaunch, signAndSubmit, startLaunch, trackLaunch, type PinnedConfig } from '../../client/launch';
import { connectWallet } from '../../client/wallet';
import { base58Encode } from '../../shared/encoding';
import { DONATIONS, DONATION_NAMES, DONATION_RELAY_PROGRAM_ID, decodeDonationEscrow, decodeSharingConfig, donationShares, sharingConfigAddress, creatorVaultAddress } from '../../shared/pump';
import { JsonRpc } from '../../server/rpc';
import { chainProblems } from '../../server/readiness';
import { readFeeStates } from '../../server/fees';
import { donateDue, readEscrows } from '../../server/donate';
import { runCron } from '../../server/router';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { startChain, serve, type TestChain } from '../chain';
import { startPg, type TestPg } from '../pg';
import { TOKEN, pngUrl, testEnv } from '../fixtures';

const require = createRequire(import.meta.url);
const pump = require('@pump-fun/pump-sdk') as any;
const amm = require('@pump-fun/pump-swap-sdk') as any;
let c: TestChain; let db: TestPg; let env: Env; let deps: Deps; let api: WishTreeApi; let base: string; let server: Server; let donate: Server; let pinned: PinnedConfig;
const keeper = Keypair.generate(); const alice = Keypair.generate(); const trader = Keypair.generate(); const stranger = Keypair.generate();
const lam = async (k: PublicKey | string) => BigInt(await c.conn.getBalance(new PublicKey(k), 'confirmed'));

// donate.gg stand-in: answers exactly like api.donate.gg does for the two pinned configs (checked live on 2026-12-21).
let donateAnswer: 'real' | 'wrong' = 'real';
function startDonate(): Promise<string> {
  const byHex = new Map(DONATIONS.map((d) => [Buffer.from(new PublicKey(d.config).toBytes()).toString('hex'), d]));
  donate = createServer((req, res) => {
    const m = /^\/api\/v2\/configs\/0x([0-9a-f]{64})\/beneficiaries$/.exec(req.url ?? ''); const d = m && byHex.get(m[1]);
    if (!d) { res.statusCode = 404; return res.end('{}'); }
    const name = DONATION_NAMES[DONATIONS.indexOf(d)];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ items: [{ type: 'charity', id: donateAnswer === 'real' ? d.id : DONATIONS[1 - DONATIONS.indexOf(d)].id, name, weight: '100', available: true }], nextCursor: null }));
  });
  return new Promise((r) => donate.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(donate.address() as AddressInfo).port}`)));
}

async function wallet(kp: Keypair) {
  (globalThis as any).phantom = { solana: { isPhantom: true, publicKey: kp.publicKey, connect: async () => ({ publicKey: kp.publicKey }), disconnect: async () => undefined,
    signTransaction: async (tx: VersionedTransaction) => { tx.sign([kp]); return tx; } } };
  return connectWallet('phantom');
}
async function launch(kp: Keypair, token = TOKEN) {
  const s = await startLaunch(api, pinned, kp.publicKey.toBase58(), token, pngUrl());
  const { built, tx } = await buildLaunch(api, pinned, s);
  const before = await lam(kp.publicKey);
  await signAndSubmit(api, s, await wallet(kp), tx);
  const done = await trackLaunch(api, s.prepared.launchId, () => undefined, { intervalMs: 300 });
  return { s, built, tx, done, mint: s.mint.publicKey, cost: before - (await lam(kp.publicKey)) };
}
async function buy(mint: PublicKey, sol: number, v3 = false) {
  const online = new pump.OnlinePumpSdk(c.conn); const global = await online.fetchGlobal(); const feeConfig = await online.fetchFeeConfig();
  const st = await online.fetchBuyState(mint, trader.publicKey, TOKEN_2022_PROGRAM_ID); const quote = new BN(Math.round(sol * 1e9));
  const amount = pump.getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: quote });
  const args = { global, ...st, mint, user: trader.publicKey, amount, quoteAmount: quote, slippage: 5, tokenProgram: TOKEN_2022_PROGRAM_ID };
  return c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...(v3 ? await pump.PUMP_SDK.buyV3Instructions(args) : await pump.PUMP_SDK.buyV2Instructions(args))], [trader]);
}
const escrowsOf = async (mint: PublicKey) => (await readEscrows(deps.rpc, [mint.toBase58()]))[0];
const debouncerWsol = async (config: string) => {
  const debouncer = pump.donationRelayDebouncerPda(new PublicKey(config), NATIVE_MINT, new PublicKey(DONATION_RELAY_PROGRAM_ID));
  return BigInt((await c.conn.getTokenAccountBalance(getAssociatedTokenAddressSync(NATIVE_MINT, debouncer, true)).catch(() => null))?.value.amount ?? '0');
};

beforeAll(async () => {
  let donateApi: string;
  [c, db, donateApi] = await Promise.all([startChain(), startPg(), startDonate()]);
  for (const [k, n] of [[keeper, 0.2], [alice, 2], [trader, 500], [stranger, 1]] as const) c.fund(k.publicKey, n);
  const R = new PublicKey(DONATION_RELAY_PROGRAM_ID);
  await c.matchLocalRent(DONATIONS.flatMap((d) => { const deb = pump.donationRelayDebouncerPda(new PublicKey(d.config), NATIVE_MINT, R); return [pump.donationRelayEpochTrackerPda(new PublicKey(d.config), NATIVE_MINT, R), deb, getAssociatedTokenAddressSync(NATIVE_MINT, deb, true)]; }));
  env = testEnv({ rpcUrl: c.url, treasury: null, operations: null, treasuryApproved: null, lookupTable: await c.makeTable(), collectionEnabled: true, collectorSecret: base58Encode(keeper.secretKey), donateApi, minCollectLamports: 1_000_000n });
  deps = { env, db: db.db, rpc: new JsonRpc(c.url, 30_000) };
  ({ url: base, server } = await serve(() => deps, () => env));
  api = createApi(base, fromIp); pinned = { direct: true, lookupTable: env.lookupTable! };
}, 120_000);
let ip = 0; beforeEach(() => { ip++; });
const fromIp: typeof fetch = (u, i) => fetch(u, { ...i, headers: { ...(i?.headers as object), 'x-real-ip': `10.1.0.${ip}` } });
afterAll(async () => { server?.close(); donate?.close(); c?.stop(); await db?.stop(); });

describe.sequential('every launch pays 50/50 to Marine Toys for Tots and Make-A-Wish America', () => {
  let coin: PublicKey;

  it('opens only when donate.gg confirms both pinned charity configurations', async () => {
    expect(env.direct).toBe(true);
    expect(await chainProblems(env, deps.rpc)).toEqual([]);
    donateAnswer = 'wrong'; expect((await chainProblems(env, deps.rpc))[0]).toMatch(/donate\.gg did not confirm/); donateAnswer = 'real';
    expect(await api.status()).toMatchObject({ open: true, reasons: [] });
  });

  it('creates the coin, both charity escrows and the locked 50/50 split in one approval', async () => {
    const r = await launch(alice); coin = r.mint;
    expect(r.done.state).toBe('verified');
    console.log(`direct launch: ${r.tx.serialize().length} bytes, cost ${Number(r.cost) / 1e9} SOL`);
    expect(r.cost).toBeLessThan(30_000_000n);
    const cfg = decodeSharingConfig((await c.conn.getAccountInfo(new PublicKey(sharingConfigAddress(coin.toBase58()))))!.data)!;
    expect(cfg.adminRevoked).toBe(true);
    expect(cfg.shareholders).toEqual(donationShares(coin.toBase58()));
    for (const [j, e] of (await escrowsOf(coin)).entries()) {
      const d = decodeDonationEscrow((await c.conn.getAccountInfo(new PublicKey(e.escrow)))!.data)!;
      expect(d).toMatchObject({ config: DONATIONS[j].config, mint: coin.toBase58(), totalDonated: 0n });
    }
    // Nothing goes to the launcher, now or later.
    expect(cfg.shareholders.map((s) => s.address)).not.toContain(alice.publicKey.toBase58());
  }, 120_000);

  it('pays the fees into both escrows and forwards them to donate.gg in one scheduled run', async () => {
    await buy(coin, 0.3); await buy(coin, 0.2, true);
    const [st] = await readFeeStates(deps.rpc, [coin.toBase58()]); expect(st.pending).toBeGreaterThan(0n);
    c.fund(new PublicKey(creatorVaultAddress(sharingConfigAddress(coin.toBase58()))), 0.1); // stand-in for more volume
    const relayBefore = await Promise.all(DONATIONS.map((d) => debouncerWsol(d.config)));
    const keeperBefore = await lam(keeper.publicKey);
    const out = await runCron(deps) as any;
    expect(out.donate.errors).toEqual([]);
    expect(out.donate.payouts.map((p: any) => p.mint)).toEqual([coin.toBase58()]);
    expect(out.donate.forwards.map((p: any) => p.charities)).toEqual([[...DONATION_NAMES]]);
    await c.finalized(out.donate.forwards[0].signature);
    const esc = await escrowsOf(coin);
    expect(esc.map((e) => e.waiting)).toEqual([0n, 0n]);
    expect(esc[0].donated).toBeGreaterThan(40_000_000n);
    expect(esc[0].donated - esc[1].donated).toBeGreaterThanOrEqual(-1n); expect(esc[0].donated - esc[1].donated).toBeLessThanOrEqual(1n);
    const relayAfter = await Promise.all(DONATIONS.map((d) => debouncerWsol(d.config)));
    expect(relayAfter.map((a, j) => a - relayBefore[j])).toEqual(esc.map((e) => e.donated)); // arrived at donate.gg's relay, per charity
    const keeperCost = keeperBefore - (await lam(keeper.publicKey)); console.log(`keeper paid ${keeperCost} lamports for payout + 2 forwards`);
    expect(keeperCost).toBeLessThan(12_000_000n);
  }, 120_000);

  it('reports per-charity amounts from the chain on the public pages', async () => {
    await donateDue(deps); // refresh the stored readings after the forward landed
    const esc = await escrowsOf(coin); const imp = await api.impact();
    expect(imp.byCharity).toEqual(DONATION_NAMES.map((name, j) => ({ name, forwarded: expect.objectContaining({ lamports: esc[j].donated.toString() }), waiting: expect.objectContaining({ lamports: '0' }) })));
    expect(imp.donated.lamports).toBe((esc[0].donated + esc[1].donated).toString());
    expect(imp.charityCollected.lamports).toBe((esc[0].donated + esc[1].donated).toString());
    expect(imp.charityAllocation).toMatchObject({ marineToysForTots: { lamports: esc[0].donated.toString() }, makeAWishAmerica: { lamports: esc[1].donated.toString() }, carried: { lamports: '0' } });
    const lb = await api.leaderboard(); expect(lb.entries[0]).toMatchObject({ mint: coin.toBase58(), charityCollected: { lamports: (esc[0].donated + esc[1].donated).toString() } });
    const tok = await api.token(coin.toBase58()); expect(tok.feeSharing.status).toBe('verified'); expect(tok.charity.collected.lamports).toBe((esc[0].donated + esc[1].donated).toString());
    expect((await api.transparency()).beneficiaries.map((b) => b.shareBps)).toEqual([5000, 5000]);
  }, 60_000);

  it('forwards fees that a stranger paid out, and moves nothing when there is nothing to move', async () => {
    await buy(coin, 0.2); c.fund(new PublicKey(creatorVaultAddress(sharingConfigAddress(coin.toBase58()))), 0.01);
    const { instructions } = await new pump.OnlinePumpSdk(c.conn).buildDistributeCreatorFeesInstructions(coin, { payer: stranger.publicKey });
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ...instructions], [stranger]);
    const waiting = (await escrowsOf(coin)).map((e) => e.waiting); expect(waiting[0]).toBeGreaterThan(0n);
    const before = (await escrowsOf(coin)).map((e) => e.donated);
    const rep = await donateDue(deps); expect(rep.errors).toEqual([]); expect(rep.payouts).toEqual([]); expect(rep.forwards).toHaveLength(1);
    await c.finalized(rep.forwards[0].signature);
    expect((await escrowsOf(coin)).map((e, j) => e.donated - before[j])).toEqual(waiting);
    const again = await donateDue(deps); expect(again.payouts).toEqual([]); expect(again.forwards).toEqual([]);
  }, 90_000);

  it('keeps delivering after graduation to PumpSwap', async () => {
    const curve = async () => pump.PUMP_SDK.decodeBondingCurve((await c.conn.getAccountInfo(pump.bondingCurvePda(coin)))!);
    for (let i = 0; i < 20 && !(await curve()).complete; i++) await buy(coin, 8);
    expect((await curve()).complete).toBe(true);
    const global = await new pump.OnlinePumpSdk(c.conn).fetchGlobal();
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), await pump.PUMP_SDK.migrateV2Instruction({ withdrawAuthority: global.withdrawAuthority, mint: coin, user: trader.publicKey, tokenProgram: TOKEN_2022_PROGRAM_ID })], [trader]);
    // Pump's own graduation may pay out on the way; deliver whatever is there first.
    const pre = await donateDue(deps); for (const f of pre.forwards) await c.finalized(f.signature);
    const pool = pump.canonicalPumpPoolPda(coin); const online = new amm.OnlinePumpAmmSdk(c.conn); const st = await online.swapSolanaState(pool, trader.publicKey);
    expect(st.pool.coinCreator.toBase58()).toBe(sharingConfigAddress(coin.toBase58()));
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, st.userBaseTokenAccount, trader.publicKey, coin, TOKEN_2022_PROGRAM_ID), ...(await amm.PUMP_AMM_SDK.buyQuoteInput(st, new BN(3e9), 10))], [trader]);
    const [s] = await readFeeStates(deps.rpc, [coin.toBase58()]); expect(s.graduated).toBe(true); expect(s.pending).toBeGreaterThan(0n);
    console.log(`post-graduation creator fees waiting: ${s.pending} lamports`);
    const before = (await escrowsOf(coin)).map((e) => e.donated);
    const rep = await donateDue(deps); expect(rep.errors).toEqual([]); expect(rep.payouts).toHaveLength(1); expect(rep.forwards).toHaveLength(1);
    await c.finalized(rep.forwards[0].signature);
    const gained = (await escrowsOf(coin)).map((e, j) => e.donated - before[j]);
    expect(gained[0]).toBeGreaterThan(0n); expect(gained[0] - gained[1]).toBeGreaterThanOrEqual(-1n); expect(gained[0] - gained[1]).toBeLessThanOrEqual(1n);
    expect(gained[0] + gained[1]).toBeGreaterThanOrEqual(s.pending - 2n);
  }, 240_000);

  it('refuses to run with a keeper wallet that holds real money, and only refreshes numbers when switched off', async () => {
    c.fund(keeper.publicKey, 1); expect((await donateDue(deps)).status).toBe('too_much_balance');
    deps.env.collectionEnabled = false; const r = await donateDue(deps); expect(r.status).toBe('disabled'); expect(r.refreshed).toBe(1);
    deps.env.collectionEnabled = true;
  }, 60_000);
});
