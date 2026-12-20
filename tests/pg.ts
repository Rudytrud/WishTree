// A throwaway real Postgres with the real migration. Calls run as the API's "anon" role, as in production.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { Db, DbError, type Call } from '../server/db';

export const SECRET = 'test-secret-test-secret-test-secret-1234';
export async function startPg() {
  const root = '/usr/lib/postgresql'; const bin = process.env.PG_BIN ?? (existsSync(root) ? join(root, readdirSync(root).sort().at(-1)!, 'bin') : '');
  const dir = mkdtempSync(join(tmpdir(), 'wt-pg-')); const port = 20_000 + Math.floor(Math.random() * 20_000);
  const asRoot = process.getuid?.() === 0; if (asRoot) { execFileSync('chown', ['postgres', dir]); chmodSync(dir, 0o700); }
  const run = (cmd: string, args: string[]) => (asRoot ? execFileSync('runuser', ['-u', 'postgres', '--', join(bin, cmd), ...args], { stdio: 'ignore', cwd: '/' }) : execFileSync(join(bin, cmd), args, { stdio: 'ignore' }));
  run('initdb', ['-D', join(dir, 'd'), '-U', 'postgres', '-A', 'trust', '--no-sync']);
  run('pg_ctl', ['-D', join(dir, 'd'), '-w', '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off`, '-l', join(dir, 'log'), 'start']);
  const admin = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
  await admin.query('create role anon login; create role authenticated nologin');
  for (const f of readdirSync('supabase/migrations').sort()) await admin.query(readFileSync(`supabase/migrations/${f}`, 'utf8'));
  await admin.query("insert into wishtree.secrets values ('server', $1)", [createHash('sha256').update(SECRET).digest('hex')]);
  const anon = new pg.Pool({ host: '127.0.0.1', port, user: 'anon', database: 'postgres' });
  const call: Call = async (fn, args) => {
    const all = { p_secret: SECRET, ...args }; const names = Object.keys(all); const jsonb = new Set(['p_row', 'p_rows', 'p_patch', 'p_value', 'p_cursor', 'p_tx', 'p_detail']);
    try {
      const r = await anon.query(`select to_jsonb(public.${fn}(${names.map((n, i) => `${n} => $${i + 1}${jsonb.has(n) ? '::jsonb' : ''}`).join(', ')})) r`, names.map((n) => (jsonb.has(n) ? JSON.stringify((all as any)[n]) : (all as any)[n])));
      return r.rows[0].r;
    } catch (e) { throw new DbError((e as Error).message, (e as { code?: string }).code); }
  };
  return {
    admin, anon, db: new Db(call), call,
    async reset() { await admin.query("do $$ declare t text; begin for t in select tablename from pg_tables where schemaname='wishtree' and tablename <> 'secrets' loop execute format('truncate wishtree.%I cascade', t); end loop; end $$"); },
    async stop() { await anon.end(); await admin.end(); run('pg_ctl', ['-D', join(dir, 'd'), '-m', 'immediate', 'stop']); rmSync(dir, { recursive: true, force: true }); },
  };
}
export type TestPg = Awaited<ReturnType<typeof startPg>>;
