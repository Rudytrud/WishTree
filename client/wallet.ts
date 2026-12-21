// Injected wallets (Phantom, Solflare, Backpack). Only ever asks to connect and to sign a transaction the user reviews.
// Never asks for a private key or seed phrase.
import type { VersionedTransaction } from '@solana/web3.js';

export type WalletId = 'phantom' | 'solflare' | 'backpack';
export const WALLETS: { id: WalletId; name: string; installUrl: string }[] = [
  { id: 'phantom', name: 'Phantom', installUrl: 'https://phantom.com/download' },
  { id: 'solflare', name: 'Solflare', installUrl: 'https://solflare.com/download' },
  { id: 'backpack', name: 'Backpack', installUrl: 'https://backpack.app/downloads' },
];
interface Provider {
  publicKey?: { toBase58(): string } | null;
  connect(o?: { onlyIfTrusted?: boolean }): Promise<{ publicKey?: { toBase58(): string } } | void>;
  disconnect(): Promise<void>;
  signTransaction<T>(tx: T): Promise<T>;
  signAllTransactions?<T>(txs: T[]): Promise<T[]>;
  on?(ev: string, cb: (...a: any[]) => void): void;
  off?(ev: string, cb: (...a: any[]) => void): void;
}
export class WalletRejectedError extends Error { constructor() { super('You declined the request in your wallet. Nothing was signed or sent.'); } }
const rejected = (e: unknown) => (e as { code?: number })?.code === 4001 || /reject|declin|cancel|denied/i.test((e as Error)?.message ?? '');

export function getProvider(id: WalletId): Provider | null {
  const w = globalThis as any;
  if (id === 'phantom') { const p = w.phantom?.solana ?? w.solana; return p?.isPhantom ? p : null; }
  if (id === 'solflare') return w.solflare?.isSolflare ? w.solflare : null;
  const b = w.backpack?.solana ?? w.backpack; return b?.isBackpack ? b : null;
}
export const detectWallets = (): WalletId[] => WALLETS.map((w) => w.id).filter((id) => getProvider(id));

export interface ConnectedWallet { id: WalletId; address: string; signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>; signAllTransactions?(txs: VersionedTransaction[]): Promise<VersionedTransaction[]>; disconnect(): Promise<void> }
/** onChange fires with null on disconnect or account switch; drop any launch in progress when it does. */
export async function connectWallet(id: WalletId, o: { silent?: boolean; onChange?: (address: string | null) => void } = {}): Promise<ConnectedWallet> {
  const p = getProvider(id);
  if (!p) throw new Error(`${WALLETS.find((w) => w.id === id)!.name} is not installed in this browser.`);
  let address: string | undefined;
  try { const r = await p.connect(o.silent ? { onlyIfTrusted: true } : undefined); address = (r && r.publicKey?.toBase58()) || p.publicKey?.toBase58(); } catch (e) { if (rejected(e)) throw new WalletRejectedError(); throw e; }
  if (!address) throw new Error('The wallet did not share an address.');
  const gone = () => o.onChange?.(null); const changed = (k: { toBase58?(): string } | null) => { if (k?.toBase58?.() !== address) o.onChange?.(k?.toBase58?.() ?? null); };
  p.on?.('disconnect', gone); p.on?.('accountChanged', changed);
  return {
    id, address,
    async signTransaction(tx) {
      if (p.publicKey && p.publicKey.toBase58() !== address) throw new Error('The wallet switched accounts. Connect again.');
      try { return await p.signTransaction(tx); } catch (e) { if (rejected(e)) throw new WalletRejectedError(); throw e; }
    },
    ...(p.signAllTransactions ? { async signAllTransactions(txs: VersionedTransaction[]) {
      if (p.publicKey && p.publicKey.toBase58() !== address) throw new Error('The wallet switched accounts. Connect again.');
      try { return await p.signAllTransactions!(txs); } catch (e) { if (rejected(e)) throw new WalletRejectedError(); throw e; }
    } } : {}),
    async disconnect() { p.off?.('disconnect', gone); p.off?.('accountChanged', changed); await p.disconnect().catch(() => undefined); },
  };
}
