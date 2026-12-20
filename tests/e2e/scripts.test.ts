import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { startChain, type TestChain } from '../chain';
import { key } from '../fixtures';
let c: TestChain; beforeAll(async () => { c = await startChain(); }, 60_000); afterAll(() => c?.stop());
const run = (script: string, env: Record<string, string>) => new Promise<{ code: number; out: string }>((r) => execFile('npx', ['tsx', `scripts/${script}.ts`], { env: { ...process.env, ...env } }, (e, a, b) => r({ code: e ? Number(e.code) : 0, out: a + b })));
it('creates a frozen lookup table and passes preflight with a full dry run', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'wt-')), 'k.json'); writeFileSync(file, JSON.stringify([...c.payer.secretKey]));
  if ((await c.conn.getGenesisHash()) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d') { const g = await run('lookup-table', { SOLANA_RPC_URL: c.url, PAYER_KEYPAIR: file, CONFIRM_MAINNET: '' }); expect(g.code).not.toBe(0); expect(g.out).toContain('spends real SOL'); }
  const t = await run('lookup-table', { SOLANA_RPC_URL: c.url, PAYER_KEYPAIR: file, CONFIRM_MAINNET: 'yes' }); // c.url is always the local fork const table = /LAUNCH_LOOKUP_TABLE=(\w+)/.exec(t.out)?.[1]; expect(table, t.out).toBeTruthy();
  const treasury = key(); const ops = Keypair.generate().publicKey.toBase58(); c.fund(treasury, 0.01); c.fund(ops, 0.01); const common = { SOLANA_NETWORK: 'localnet', VERCEL: '', SOLANA_RPC_URL: c.url, SITE_URL: 'https://wishtree.fun', SUPABASE_URL: 'https://x', SUPABASE_PUBLISHABLE_KEY: 'x', DB_SECRET: 'x'.repeat(32), OPERATIONS_WALLET_ADDRESS: ops, LAUNCH_LOOKUP_TABLE: table!, SIMULATE_WALLET: c.payer.publicKey.toBase58(), CHARITY_TREASURY_ADDRESS: treasury };
  const ok = await run('preflight', { ...common, TREASURY_APPROVED_ADDRESS: treasury }); expect(ok.out).toContain('Preflight passed'); expect(ok.out).toContain('dry run OK'); expect(ok.code).toBe(0); console.log(ok.out);
  const bad = await run('preflight', { ...common, TREASURY_APPROVED_ADDRESS: '' }); expect(bad.code).toBe(1); expect(bad.out).toContain('treasury_not_approved');
}, 60_000);
