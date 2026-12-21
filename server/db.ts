// Typed access to the wt_* database functions. One transport in production (Supabase REST), another in tests (direct Postgres).
import type { FeeSharingProof } from '../shared/pump.js';
import type { LaunchKind, LaunchState, Shareholder } from '../shared/api-types.js';
import type { Env } from './env.js';

export type Call = (fn: string, args: Record<string, unknown>) => Promise<any>;
export class DbError extends Error { constructor(message: string, public code?: string) { super(message); } }

export interface Launch {
  id: string; launch_hash: string; kind: LaunchKind; network: string; creator_wallet: string; name: string; ticker: string; description: string;
  website: string | null; x: string | null; telegram: string | null; image_url: string; metadata_uri: string; shareholders: Shareholder[];
  state: LaunchState; mint: string | null; message_hash: string | null; last_valid_block_height: number | null; signature: string | null; signed_tx: string | null; fail_reason: string | null;
  expires_at: string; created_at: string; first_submitted_at: string | null; verified_at: string | null; launched_at: string | null;
  fee_status: 'verified' | 'changed' | null; fee_proof: FeeSharingProof | null; fee_checked_at: string | null;
  market: MarketSnapshot | null; market_at: string | null; pending_lamports: string | null; pending_at: string | null;
}
export interface MarketSnapshot { marketCapSol: number | null; marketCapUsd: number | null; volume24hUsd: number | null; bondingProgressPct: number | null; graduated: boolean | null }
export type TokenRow = Launch & { collected_total: string; collected_charity: string; payouts: number };
export interface ScanCursor { newestDone: string | null; window: { top: string; before: string; until: string | null } | null }
export interface PayoutRow { ordinal: number; mint: string; total: string; charity: string; creator: string; operations: string }

export class Db {
  constructor(private call: Call) {}
  rate(key: string, capacity: number, refill: number): Promise<boolean> { return this.call('wt_rate', { p_key: key, p_capacity: capacity, p_refill: refill }); }
  kvGet<T>(key: string): Promise<T | null> { return this.call('wt_kv_get', { p_key: key }); }
  kvSet(key: string, value: unknown): Promise<void> { return this.call('wt_kv_set', { p_key: key, p_value: value }); }
  lease(key: string, seconds: number): Promise<boolean> { return this.call('wt_lease', { p_key: key, p_seconds: seconds }); }
  assetPut(id: string, type: string, body: Uint8Array): Promise<void> { return this.call('wt_asset_put', { p_id: id, p_type: type, p_b64: Buffer.from(body).toString('base64') }); }
  assetGet(id: string): Promise<{ type: string; b64: string } | null> { return this.call('wt_asset_get', { p_id: id }); }
  launchInsert(row: Partial<Launch>): Promise<Launch> { return this.call('wt_launch_insert', { p_row: row }); }
  launchGet(by: 'hash' | 'mint' | 'signature', val: string): Promise<Launch | null> { return this.call('wt_launch_get', { p_by: by, p_val: val }); }
  launchMove(id: string, from: LaunchState[], patch: Partial<Launch>, signature: string | null = null): Promise<Launch | null> { return this.call('wt_launch_move', { p_id: id, p_from: from, p_patch: patch, p_signature: signature }); }
  launchesOpen(limit: number): Promise<Launch[]> { return this.call('wt_launch_open', { p_limit: limit }); }
  tokensDue(what: 'fees' | 'pending', limit: number): Promise<{ mint: string; shareholders: Shareholder[]; fee_status: string; pending_lamports: string | null }[]> { return this.call('wt_tokens_due', { p_what: what, p_limit: limit }); }
  async tokensUpdate(rows: { mint: string; market?: MarketSnapshot; pending?: string; escrow?: { charity: string; escrow: string; donated: string; waiting: string }[]; fee_status?: 'verified' | 'changed'; fee_proof?: FeeSharingProof }[]): Promise<void> { if (rows.length) await this.call('wt_tokens_update', { p_rows: rows }); }
  tokens(o: { mint?: string | null; search?: string | null; sort: string; limit: number; offset: number }): Promise<{ total: number; tokens: TokenRow[] }> { return this.call('wt_tokens', { p_mint: o.mint ?? null, p_search: o.search ?? null, p_sort: o.sort, p_limit: o.limit, p_offset: o.offset }); }
  collectionOpen(mint: string, expected: string): Promise<string | null> { return this.call('wt_collection_open', { p_mint: mint, p_expected: expected }); }
  collectionMove(id: string, from: string, to: string, o: { signature?: string; height?: number; note?: string } = {}): Promise<boolean> { return this.call('wt_collection_move', { p_id: id, p_from: from, p_to: to, p_signature: o.signature ?? null, p_height: o.height ?? null, p_note: o.note ?? null }); }
  collectionsActive(): Promise<{ id: string; mint: string; state: 'open' | 'sent'; signature: string | null; last_valid_block_height: number | null; age_seconds: number }[]> { return this.call('wt_collections_active', {}); }
  queueAdd(rows: { signature: string; slot: number; blockTime: number | null; failed: boolean }[], cursor: ScanCursor): Promise<number> { return this.call('wt_queue_add', { p_rows: rows, p_cursor: cursor }); }
  queueNext(limit: number): Promise<string[]> { return this.call('wt_queue_next', { p_limit: limit }); }
  queueFail(signature: string, note: string): Promise<void> { return this.call('wt_queue_fail', { p_signature: signature, p_note: note }); }
  recordTx(tx: { signature: string; slot: number; blockTime: number | null; delta: string; payouts: PayoutRow[] }): Promise<boolean> { return this.call('wt_record_tx', { p_tx: tx }); }
  donationAdd(signature: string, destination: string, lamports: string, charity: string): Promise<any> { return this.call('wt_donation_add', { p_signature: signature, p_destination: destination, p_lamports: lamports, p_charity: charity }); }
  donationReceipt(signature: string, reference: string, url: string | null, at: string): Promise<any> { return this.call('wt_donation_receipt', { p_signature: signature, p_reference: reference, p_url: url, p_at: at }); }
  impact(): Promise<any> { return this.call('wt_impact', {}); }
  leaderboard(limit: number): Promise<any[]> { return this.call('wt_leaderboard', { p_limit: limit }); }
  payouts(limit: number): Promise<any[]> { return this.call('wt_payouts', { p_limit: limit }); }
  audit(actor: string, action: string, detail: unknown): Promise<void> { return this.call('wt_audit', { p_actor: actor, p_action: action, p_detail: detail }); }
}

export function supabaseCall(env: Pick<Env, 'supabaseUrl' | 'supabaseKey' | 'dbSecret'>): Call {
  return async (fn, args) => {
    const r = await fetch(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers: { apikey: env.supabaseKey!, Authorization: `Bearer ${env.supabaseKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: env.dbSecret, ...args }), signal: AbortSignal.timeout(10_000),
    });
    const t = await r.text();
    if (!r.ok) { let code: string | undefined; let msg = ''; try { const j = JSON.parse(t); code = j.code; msg = j.message; } catch { /* not JSON */ } throw new DbError(`${fn} http ${r.status}: ${String(msg).slice(0, 160)}`, code); }
    return t ? JSON.parse(t) : null;
  };
}
