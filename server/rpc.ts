// Minimal Solana JSON-RPC client. Server-side, so a keyed RPC URL never reaches the browser.
import type { AccountData } from '../shared/pump.js';

export type Commitment = 'confirmed' | 'finalized';
export interface Account extends AccountData { lamports: number; executable: boolean }
export interface InnerIx { programIdIndex: number; accounts: number[]; data: string /* base58 */ }
export interface ChainTx {
  slot: number; blockTime: number | null; transaction: [string, string];
  meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; innerInstructions?: { index: number; instructions: InnerIx[] }[] | null; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
}
export interface SigStatus { err: unknown; confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null }
export interface SigInfo { signature: string; slot: number; err: unknown; blockTime: number | null }
export interface SimResult { err: unknown; logs: string[]; unitsConsumed: number | null; lamports: (number | null)[] }

export interface Rpc {
  getTransaction(sig: string, c: Commitment): Promise<ChainTx | null>;
  getAccounts(addrs: string[], c?: Commitment): Promise<(Account | null)[]>;
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getBlockHeight(c: Commitment): Promise<number>;
  getSignatureStatus(sig: string): Promise<SigStatus | null>;
  getSignatures(addr: string, o: { before?: string; until?: string; limit: number }): Promise<SigInfo[]>;
  getGenesisHash(): Promise<string>;
  simulate(txB64: string, watch: string[]): Promise<SimResult>;
  send(txB64: string): Promise<string>;
}

export class RpcFailure extends Error {
  /** definite: the node answered and refused. Otherwise (timeout, 5xx, rate limit) the request may have gone through. */
  constructor(message: string, public definite: boolean, public code?: number) { super(message); }
}

export class JsonRpc implements Rpc {
  constructor(private url: string, private timeoutMs = 10_000) {}
  private async call<T>(method: string, params: unknown[]): Promise<T> {
    let r: Response;
    try { r = await fetch(this.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(this.timeoutMs) }); } 
    catch (e) { throw new RpcFailure(`${method}: ${(e as Error).name}`, false); } // never include the URL: it may hold a key
    if (!r.ok) throw new RpcFailure(`${method}: http ${r.status}`, r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429);
    const j = (await r.json().catch(() => null)) as { result?: T; error?: { code: number; message: string } } | null;
    if (!j) throw new RpcFailure(`${method}: unreadable response`, false);
    if (j.error) throw new RpcFailure(`${method}: ${j.error.message}`, j.error.code !== -32005 && j.error.code !== -32603, j.error.code);
    return j.result as T;
  }
  getTransaction(sig: string, commitment: Commitment) { return this.call<ChainTx | null>('getTransaction', [sig, { encoding: 'base64', commitment, maxSupportedTransactionVersion: 0 }]); }
  async getAccounts(addrs: string[], commitment: Commitment = 'confirmed') {
    const out: (Account | null)[] = [];
    for (let i = 0; i < addrs.length; i += 100) {
      const { value } = await this.call<{ value: ({ data: [string, string]; owner: string; lamports: number; executable: boolean } | null)[] }>('getMultipleAccounts', [addrs.slice(i, i + 100), { encoding: 'base64', commitment }]);
      out.push(...value.map((v) => v && { data: new Uint8Array(Buffer.from(v.data[0], 'base64')), owner: v.owner, lamports: v.lamports, executable: v.executable }));
    }
    return out;
  }
  async getLatestBlockhash() { return (await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }])).value; }
  getBlockHeight(commitment: Commitment) { return this.call<number>('getBlockHeight', [{ commitment }]); }
  async getSignatureStatus(sig: string) { return (await this.call<{ value: (SigStatus | null)[] }>('getSignatureStatuses', [[sig], { searchTransactionHistory: true }])).value[0]; }
  getSignatures(addr: string, o: { before?: string; until?: string; limit: number }) { return this.call<SigInfo[]>('getSignaturesForAddress', [addr, { ...o, commitment: 'finalized' }]); }
  getGenesisHash() { return this.call<string>('getGenesisHash', []); }
  async simulate(tx: string, watch: string[]) {
    const { value: v } = await this.call<{ value: { err: unknown; logs: string[] | null; unitsConsumed?: number; accounts?: ({ lamports: number } | null)[] | null } }>('simulateTransaction', [tx, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: watch } }]);
    return { err: v.err, logs: v.logs ?? [], unitsConsumed: v.unitsConsumed ?? null, lamports: watch.map((_, i) => v.accounts?.[i]?.lamports ?? null) };
  }
  send(tx: string) { return this.call<string>('sendTransaction', [tx, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 }]); }
}
