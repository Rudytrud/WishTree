// Local fork of Solana devnet (Surfpool): the real deployed Pump, Pump fee and PumpSwap programs, free test SOL.
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AddressLookupTableProgram, Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount, type TransactionInstruction } from '@solana/web3.js';
import { LAUNCH_TABLE_ADDRESSES } from '../shared/pump';
import { createHandler, type MakeDeps } from '../server/router';
import type { Env } from '../server/env';
const require = createRequire(import.meta.url);
const { Surfnet } = require('@solana/surfpool');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startChain() {
  const net = Surfnet.startWithConfig({ remoteRpcUrl: process.env.FORK_RPC_URL ?? 'https://api.devnet.solana.com', offline: false, blockProductionMode: 'clock', slotTimeMs: 200 });
  const conn = new Connection(net.rpcUrl, 'confirmed');
  const fund = (k: PublicKey | string, sol: number) => net.fundSol(typeof k === 'string' ? k : k.toBase58(), Math.round(sol * 1e9));
  async function send(ixs: TransactionInstruction[], signers: Keypair[], tables: AddressLookupTableAccount[] = []): Promise<string> {
    const { blockhash } = await conn.getLatestBlockhash();
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(tables)); tx.sign(signers);
    const sig = await conn.sendTransaction(tx); await finalized(sig); return sig;
  }
  async function finalized(sig: string) { for (let i = 0; i < 200; i++) { const s = (await conn.getSignatureStatuses([sig])).value[0]; if (s?.err) throw new Error(JSON.stringify(s.err)); if (s?.confirmationStatus === 'finalized') return; await sleep(150); } throw new Error('not finalized'); }
  const payer = Keypair.generate(); fund(payer.publicKey, 100); await sleep(1500);
  async function makeTable(addresses: readonly string[] = LAUNCH_TABLE_ADDRESSES, freeze = true): Promise<string> {
    const hashes = (await conn.getAccountInfo(new PublicKey('SysvarS1otHashes111111111111111111111111111')))!.data;
    for (const slot of [Number(hashes.readBigUInt64LE(8)), Number(hashes.readBigUInt64LE(8)) + 1, Number(hashes.readBigUInt64LE(48))]) {
      const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
      const ixs = [create, AddressLookupTableProgram.extendLookupTable({ payer: payer.publicKey, authority: payer.publicKey, lookupTable: table, addresses: addresses.map((a) => new PublicKey(a)) })];
      try { await send(ixs, [payer]); } catch (e) { if (/recent slot/.test(String((e as any).transactionLogs ?? e))) continue; throw e; }
      if (freeze) await send([AddressLookupTableProgram.freezeLookupTable({ lookupTable: table, authority: payer.publicKey })], [payer]);
      return table.toBase58();
    }
    throw new Error('no usable slot');
  }
  /**
   * Live clusters now use a lower rent minimum than this local copy enforces, so accounts copied from them (for
   * example donate.gg's relay accounts) can look under-funded here. Tops such accounts up to the local minimum.
   */
  async function matchLocalRent(addresses: PublicKey[]) {
    for (const a of addresses) {
      const i = await conn.getAccountInfo(a); if (!i) continue;
      const need = await conn.getMinimumBalanceForRentExemption(i.data.length);
      if (i.lamports < need) await fetch(net.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'surfnet_setAccount', params: [a.toBase58(), { lamports: need }] }) }).then((r) => r.json()).then((j: any) => { if (j.error) throw new Error('surfnet_setAccount: ' + JSON.stringify(j.error)); });
    }
    await sleep(300);
  }
  return { net, url: net.rpcUrl as string, conn, fund, send, finalized, makeTable, matchLocalRent, payer, stop: () => net.stop() };
}
export type TestChain = Awaited<ReturnType<typeof startChain>>;

/** Serves the production handler over real HTTP, shaped the way Vercel shapes requests. */
export async function serve(makeDeps: MakeDeps, env: () => Env): Promise<{ url: string; server: Server }> {
  const handler = createHandler(makeDeps, env);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const u = new URL(req.url!, 'http://x'); const raw = Buffer.concat(chunks).toString('utf8');
      Object.assign(req, { query: Object.fromEntries(u.searchParams) });
      Object.defineProperty(req, 'body', { configurable: true, get() { if (!raw) return undefined; try { return JSON.parse(raw); } catch { throw new Error('Invalid JSON'); } } });
      Object.assign(res, { status(n: number) { res.statusCode = n; return res; } });
      void handler(req as never, res as never);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
