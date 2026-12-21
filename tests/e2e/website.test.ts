// The real WishTree website (website/public, built to dist/) driven in headless Chrome against a forked chain, the
// real API and database. A scripted Phantom signs in Node. Proves the "Connect wallet" and "Create coin" buttons
// launch a coin whose fees are locked 50/50 to the two charities, and that the charity meters read the new route.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { base58Encode } from '../../shared/encoding';
import { DONATIONS, DONATION_NAMES, decodeSharingConfig, donationShares, sharingConfigAddress } from '../../shared/pump';
import { JsonRpc } from '../../server/rpc';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { startChain, serve, type TestChain } from '../chain';
import { startPg, type TestPg } from '../pg';
import { png, testEnv } from '../fixtures';

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
let c: TestChain; let db: TestPg; let env: Env; let deps: Deps; let api: Server; let front: Server; let donate: Server; let browser: Browser; let page: Page; let site: string;
const alice = Keypair.generate(); const keeper = Keypair.generate();
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png' };

function startDonate(): Promise<string> {
  const byHex = new Map(DONATIONS.map((d, j) => [Buffer.from(new PublicKey(d.config).toBytes()).toString('hex'), j]));
  donate = createServer((req, res) => {
    const m = /^\/api\/v2\/configs\/0x([0-9a-f]{64})\/beneficiaries$/.exec(req.url ?? ''); const j = m ? byHex.get(m[1]) : undefined;
    res.setHeader('content-type', 'application/json');
    if (j === undefined) { res.statusCode = 404; return res.end('{}'); } // coin stats: donate.gg has no records for test coins
    res.end(JSON.stringify({ items: [{ type: 'charity', id: DONATIONS[j].id, name: DONATION_NAMES[j], weight: '100', available: true }], nextCursor: null }));
  });
  return new Promise((r) => donate.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(donate.address() as AddressInfo).port}`)));
}
/** Same layout as Vercel: files from dist/, everything under /api/ to the API. */
function startFront(apiUrl: string): Promise<string> {
  const target = new URL(apiUrl);
  front = createServer((req, res) => {
    if (req.url!.startsWith('/api/')) {
      const p = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (u) => { res.writeHead(u.statusCode!, u.headers); u.pipe(res); });
      return void req.pipe(p);
    }
    const rel = normalize(new URL(req.url!, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = join('dist', rel); const use = existsSync(file) && !rel.includes('..') ? file : 'dist/index.html';
    res.setHeader('content-type', TYPES[extname(use)] ?? 'application/octet-stream'); res.end(readFileSync(use));
  });
  return new Promise((r) => front.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(front.address() as AddressInfo).port}`)));
}

beforeAll(async () => {
  let donateApi: string;
  [c, db, donateApi] = await Promise.all([startChain(), startPg(), startDonate()]);
  c.fund(alice.publicKey, 2); c.fund(keeper.publicKey, 0.2);
  const lookupTable = await c.makeTable();
  execFileSync('node', ['website/scripts/vercel-build.mjs'], { env: { ...process.env, VITE_LOOKUP_TABLE: lookupTable }, stdio: 'pipe' });
  env = testEnv({ rpcUrl: c.url, treasury: null, operations: null, treasuryApproved: null, lookupTable, donateApi, collectionEnabled: true, collectorSecret: base58Encode(keeper.secretKey) });
  deps = { env, db: db.db, rpc: new JsonRpc(c.url, 30_000) };
  const s = await serve(() => deps, () => env); api = s.server;
  site = await startFront(s.url); env.allowedOrigins = [site];
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // Scripted Phantom: the page hands over the unsigned transaction, Node signs it with Alice's key.
  await page.exposeFunction('__sign', (b64: string) => { const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64')); tx.sign([alice]); return Buffer.from(tx.serialize()).toString('base64'); });
  await page.addInitScript((address: string) => {
    const pk = { toString: () => address, toBase58: () => address };
    (window as any).phantom = { solana: { isPhantom: true, publicKey: pk, on() {}, off() {}, connect: async () => ({ publicKey: pk }), disconnect: async () => undefined,
      signTransaction: async (tx: any) => { const b = btoa(String.fromCharCode(...tx.serialize())); const out = await (window as any).__sign(b); return tx.constructor.deserialize(Uint8Array.from(atob(out), (ch) => ch.charCodeAt(0))); },
      signAllTransactions: async (txs: any[]) => Promise.all(txs.map(async (tx) => { const b = btoa(String.fromCharCode(...tx.serialize())); const out = await (window as any).__sign(b); return tx.constructor.deserialize(Uint8Array.from(atob(out), (ch) => ch.charCodeAt(0))); })) } };
  }, alice.publicKey.toBase58());
}, 180_000);
afterAll(async () => { await browser?.close(); front?.close(); api?.close(); donate?.close(); c?.stop(); await db?.stop(); });

describe.sequential('the WishTree website launches through the launchpad', () => {
  let mint = '';
  it('loads the original design with the launchpad open on the test network', async () => {
    await page.goto(site);
    await page.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await expect.poll(() => page.textContent('#network')).toContain('Launches open for testing');
    expect(await page.textContent('h2')).toContain('Launch a coin.');
    await expect.poll(() => page.locator('.fee-caption span').first().textContent()).toBe('Pre-launch');
  });

  it('connects Phantom from the header button', async () => {
    await page.click('.actions .btn:last-child');
    await page.click('#content [data-w=phantom]');
    const a = alice.publicKey.toBase58();
    await expect.poll(() => page.textContent('.actions .btn:last-child')).toBe(a.slice(0, 4) + '…' + a.slice(-4));
    await page.waitForFunction(() => !(document.querySelector('#modal') as HTMLDialogElement).open);
  });

  it('creates a coin from "Create coin" with both charities at 50%, checked before signing', async () => {
    const before = await c.conn.getBalance(alice.publicKey);
    await page.click('.actions .btn.primary');
    await page.fill('#editor [name=name]', 'Sleigh Bells'); await page.fill('#editor [name=ticker]', 'sleigh'); await page.fill('#editor [name=description]', 'Ring ring');
    await page.setInputFiles('#artwork', { name: 'coin.png', mimeType: 'image/png', buffer: png(256, 256) });
    await page.click('#editor button.primary');
    await page.waitForSelector('#sign', { timeout: 60_000 });
    const review = await page.textContent('#content');
    expect(review).toContain('Sleigh Bells · $SLEIGH');
    expect(review).toContain('Marine Toys for Tots Foundation50%');
    expect(review).toContain('Make-A-Wish America50%');
    await page.screenshot({ path: 'test-results/website-review.png' });
    await page.click('#sign');
    await page.waitForSelector('text=Your coin is live', { timeout: 90_000 });
    mint = (await page.locator('#content .row b span').first().textContent())!.trim();
    await page.screenshot({ path: 'test-results/website-live.png' });
    const cfg = decodeSharingConfig((await c.conn.getAccountInfo(new PublicKey(sharingConfigAddress(mint))))!.data)!;
    expect(cfg.shareholders).toEqual(donationShares(mint)); expect(cfg.adminRevoked).toBe(true);
    console.log(`website launch: ${mint}, cost ${(before - (await c.conn.getBalance(alice.publicKey))) / 1e9} SOL`);
  }, 180_000);

  it('lists the new coin and reads the charity meters from /api/charity-transfers', async () => {
    await page.click('#close');
    await page.reload(); await page.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await page.waitForSelector('#cards .card', { timeout: 30_000 });
    expect(await page.textContent('#cards')).toContain('Sleigh Bells');
    const r = await (await fetch(site + '/api/charity-transfers')).json();
    expect(r).toMatchObject({ status: 'waiting', marineToysForTots: '0', makeAWishAmerica: '0', coins: 1 });
    await expect.poll(() => page.locator('.fee-caption span').first().textContent(), { timeout: 40_000 }).toBe('Awaiting records');
    await page.screenshot({ path: 'test-results/website-home.png', fullPage: false });
  }, 90_000);

  it('on a phone without the wallet in the page, tapping Phantom reopens WishTree inside the Phantom app', async () => {
    const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', viewport: { width: 390, height: 844 } });
    const phone = await ctx.newPage(); let opened = '';
    await phone.route('https://phantom.app/**', (r) => { opened = r.request().url(); return r.fulfill({ status: 200, body: 'phantom' }); });
    await phone.goto(site); await phone.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await phone.click('.actions .btn:last-child');
    expect(await phone.textContent('#content [data-w=phantom]')).toContain('Not installed');
    await phone.click('#content [data-w=phantom]');
    await expect.poll(() => opened).toBe('https://phantom.app/ul/browse/' + encodeURIComponent(site + '/') + '?ref=' + encodeURIComponent(site));
    await ctx.close();
  }, 60_000);

  it('explains a wallet without enough SOL, then lets the creator go back without getting stuck', async () => {
    const poor = Keypair.generate(); c.fund(poor.publicKey, 0.001);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const p = await ctx.newPage();
    await p.addInitScript((address: string) => { const pk = { toString: () => address, toBase58: () => address };
      (window as any).phantom = { solana: { isPhantom: true, publicKey: pk, on() {}, off() {}, connect: async () => ({ publicKey: pk }), disconnect: async () => undefined, signTransaction: async () => { throw new Error('should not sign'); } } }; }, poor.publicKey.toBase58());
    await p.goto(site); await p.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await p.click('.actions .btn:last-child'); await p.click('#content [data-w=phantom]');
    await p.waitForFunction(() => !(document.querySelector('#modal') as HTMLDialogElement).open);
    await p.click('.actions .btn.primary');
    await p.fill('#editor [name=name]', 'Broke Coin'); await p.fill('#editor [name=ticker]', 'BROKE'); await p.fill('#editor [name=description]', 'Not enough SOL');
    await p.setInputFiles('#artwork', { name: 'c.png', mimeType: 'image/png', buffer: png(128, 128) });
    await p.click('#editor button.primary');
    await p.waitForSelector('text=Nothing was signed or charged', { timeout: 60_000 });
    expect(await p.textContent('#content')).toContain('0.02 SOL');
    await p.click('text=Back to your coin');
    expect(await p.inputValue('#editor [name=name]')).toBe('Broke Coin');
    expect(await p.textContent('#content')).toContain('Keeping your chosen image');
    // A launch that was prepared but never signed, left over from an earlier visit, no longer traps the page.
    const mint = Keypair.generate().publicKey.toBase58();
    const prepared = await (await fetch(site + '/api/launch/prepare', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '10.9.9.9' }, body: JSON.stringify({ mint, wallet: alice.publicKey.toBase58(), token: { name: 'Toys', ticker: 'TOYS', description: 'x' }, image: 'data:image/png;base64,' + png(64, 64).toString('base64') }) })).json();
    expect(prepared.launchId).toBeTruthy();
    await p.evaluate((x) => localStorage.setItem('wishtree.launch', JSON.stringify({ launchId: x.id, mint: x.mint, name: 'Toys', ticker: 'TOYS', savedAt: Date.now() })), { id: prepared.launchId, mint });
    await p.click('#close'); await p.click('.actions .btn.primary');
    await p.waitForSelector('#editor', { timeout: 30_000 });
    expect(await p.textContent('#content')).toContain('never signed, so nothing was charged');
    expect(await p.evaluate(() => localStorage.getItem('wishtree.launch'))).toBeNull();
    await ctx.close();
  }, 120_000);

  it('launches with a dev buy: one approval, buy sent the moment the coin lands', async () => {
    const before = await c.conn.getBalance(alice.publicKey);
    await page.goto(site); await page.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await page.click('.actions .btn:last-child'); await page.click('#content [data-w=phantom]');
    await page.waitForFunction(() => !(document.querySelector('#modal') as HTMLDialogElement).open);
    await page.click('.actions .btn.primary');
    await page.fill('#editor [name=name]', 'Dev Buy Coin'); await page.fill('#editor [name=ticker]', 'DEVBUY'); await page.fill('#editor [name=description]', 'With a dev buy');
    await page.fill('#editor [name=devbuy]', '0.5');
    await page.setInputFiles('#artwork', { name: 'c.png', mimeType: 'image/png', buffer: png(128, 128) });
    await page.click('#editor button.primary');
    await page.waitForSelector('#sign', { timeout: 60_000 });
    const review = await page.textContent('#content');
    expect(review).toContain('Dev buy'); expect(review).toContain('You spend0.5 SOL');
    await page.click('#sign');
    await page.waitForSelector('text=Your coin is live', { timeout: 120_000 });
    expect(await page.textContent('#content')).toContain('Dev buySent');
    const mint = (await page.locator('#content .row b span').first().textContent())!.trim();
    const ataAddr = (await import('@solana/spl-token')).getAssociatedTokenAddressSync(new PublicKey(mint), alice.publicKey, false, (await import('@solana/spl-token')).TOKEN_2022_PROGRAM_ID);
    let bal = 0n; for (let i = 0; i < 30 && !bal; i++) { bal = BigInt((await c.conn.getTokenAccountBalance(ataAddr).catch(() => null))?.value.amount ?? '0'); if (!bal) await new Promise((r) => setTimeout(r, 500)); }
    expect(bal).toBeGreaterThan(0n);
    const spent = before - (await c.conn.getBalance(alice.publicKey));
    console.log(`dev buy: ${Number(bal) / 1e6} tokens, wallet spent ${spent / 1e9} SOL in total`);
    expect(spent).toBeGreaterThan(500_000_000); expect(spent).toBeLessThan(525_000_000);
    const cfg = decodeSharingConfig((await c.conn.getAccountInfo(new PublicKey(sharingConfigAddress(mint))))!.data)!;
    expect(cfg.shareholders).toEqual(donationShares(mint));
  }, 180_000);

  it('accepts a wallet that adds its own fee settings and guards to the dev buy, but never lets it touch the launch', async () => {
    const { ComputeBudgetProgram: CB, TransactionMessage } = await import('@solana/web3.js');
    const bob = Keypair.generate(); c.fund(bob.publicKey, 2);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const p = await ctx.newPage();
    let touched = 0;
    // Like Phantom: rewrites any transaction nobody has signed yet (adds a priority fee), signs the rest as they are.
    await p.exposeFunction('__signLikePhantom', (b64: string) => {
      let tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
      if (tx.signatures.every((s) => s.every((b) => b === 0)) && !tx.message.addressTableLookups.length) {
        const m = TransactionMessage.decompile(tx.message);
        m.instructions = m.instructions.filter((i) => !(i.programId.equals(CB.programId) && i.data[0] === 3)); m.instructions.unshift(CB.setComputeUnitPrice({ microLamports: 8_000_000 }));
        tx = new VersionedTransaction(m.compileToV0Message()); touched++;
      }
      tx.sign([bob]); return Buffer.from(tx.serialize()).toString('base64');
    });
    await p.addInitScript((address: string) => { const pk = { toString: () => address, toBase58: () => address };
      const one = async (tx: any) => { const out = await (window as any).__signLikePhantom(btoa(String.fromCharCode(...tx.serialize()))); return tx.constructor.deserialize(Uint8Array.from(atob(out), (ch) => ch.charCodeAt(0))); };
      (window as any).phantom = { solana: { isPhantom: true, publicKey: pk, on() {}, off() {}, connect: async () => ({ publicKey: pk }), disconnect: async () => undefined, signTransaction: one, signAllTransactions: (txs: any[]) => Promise.all(txs.map(one)) } }; }, bob.publicKey.toBase58());
    await p.goto(site); await p.waitForFunction(() => (window as any).WishTreeLaunchpad?.ready === true);
    await p.click('.actions .btn:last-child'); await p.click('#content [data-w=phantom]');
    await p.waitForFunction(() => !(document.querySelector('#modal') as HTMLDialogElement).open);
    await p.click('.actions .btn.primary');
    await p.fill('#editor [name=name]', 'Guarded'); await p.fill('#editor [name=ticker]', 'GUARD'); await p.fill('#editor [name=description]', 'x'); await p.fill('#editor [name=devbuy]', '0.2');
    await p.setInputFiles('#artwork', { name: 'c.png', mimeType: 'image/png', buffer: png(128, 128) });
    await p.click('#editor button.primary'); await p.waitForSelector('#sign', { timeout: 60_000 }); await p.click('#sign');
    await p.waitForSelector('text=Your coin is live', { timeout: 120_000 });
    expect(await p.textContent('#content')).toContain('Dev buySent');
    expect(touched).toBe(1); // only the dev buy was rewritable; the launch was locked by the coin key before the wallet saw it
    await ctx.close();
  }, 180_000);
});
