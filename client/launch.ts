// The complete launch flow for a frontend: prepare, independently check, sign, submit, track, recover.
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { base64ToBytes, bytesEqual, bytesToBase64 } from '../shared/encoding.js';
import { sameShareholders, shareholdersFor, type LaunchKind, type Shareholder } from '../shared/fees.js';
import { checkDevBuyTransaction, checkLaunchTransaction, devBuyLamportsOf, donationShares } from '../shared/pump.js';
import type { BuildResponse, LaunchProgress, PrepareResponse, TokenInput } from '../shared/api-types.js';
import { WishTreeError, type WishTreeApi } from './api.js';
import type { ConnectedWallet } from './wallet.js';

/**
 * Values compiled into the frontend at build time. They are what makes the browser check independent: a
 * compromised API can lie about the treasury, but it cannot change what is already in the page.
 */
export type PinnedConfig = { direct: true; lookupTable: string } | { direct?: false; treasury: string; operations: string; lookupTable: string };
export interface LaunchSession { prepared: PrepareResponse; wallet: string; kind: LaunchKind; mint: Keypair; shareholders: Shareholder[] }
export interface StoredLaunch { launchId: string; mint: string; name: string; ticker: string; savedAt: number }
const KEY = 'wishtree.launch';
const store = (s: StoredLaunch | null) => { try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* private mode */ } };
/** A launch this browser started and did not finish. Holds no keys. Call api.progress(launchId) with it. */
export function loadInterrupted(): StoredLaunch | null { try { const s = JSON.parse(localStorage.getItem(KEY) ?? 'null'); return s && typeof s.launchId === 'string' && Date.now() - s.savedAt < 48 * 3600_000 ? s : null; } catch { return null; } }
export const clearInterrupted = () => store(null);

export async function startLaunch(api: WishTreeApi, pinned: PinnedConfig, wallet: string, token: TokenInput, image: string, kind: LaunchKind = 'community'): Promise<LaunchSession> {
  const mint = Keypair.generate(); // Ephemeral mint signer stays in this tab.
  const shareholders = pinned.direct ? donationShares(mint.publicKey.toBase58()) : shareholdersFor(kind, { treasury: pinned.treasury, operations: pinned.operations, creator: wallet });
  const prepared = await api.prepare({ wallet, token, image, kind, ...(pinned.direct ? { mint: mint.publicKey.toBase58() } : {}) });
  if (!sameShareholders(prepared.shareholders, shareholders)) throw new WishTreeError('transaction_rejected', 'The server returned different fee recipients. Nothing was signed.');
  store({ launchId: prepared.launchId, mint: mint.publicKey.toBase58(), name: prepared.token.name, ticker: prepared.token.ticker, savedAt: Date.now() });
  return { prepared, wallet, kind, mint, shareholders };
}

/** Builds the transaction and proves it is the expected one. Show `fees` and `shareholders` to the user next. */
export async function buildLaunch(api: WishTreeApi, pinned: PinnedConfig, s: LaunchSession, devBuyLamports?: bigint): Promise<{ built: BuildResponse; tx: VersionedTransaction; buyTx?: VersionedTransaction }> {
  const built = await api.build(s.prepared.launchId, s.mint.publicKey.toBase58(), devBuyLamports ? devBuyLamports.toString() : undefined);
  const tx = VersionedTransaction.deserialize(base64ToBytes(built.transaction));
  const refused = checkLaunchTransaction(tx, { direct: pinned.direct, wallet: s.wallet, mint: s.mint.publicKey.toBase58(), name: s.prepared.token.name, ticker: s.prepared.token.ticker, metadataUri: s.prepared.metadataUri, shareholders: s.shareholders, lookupTable: pinned.lookupTable });
  if (refused) throw new WishTreeError('transaction_rejected', `${refused} Nothing was signed.`);
  if (!devBuyLamports) return { built, tx };
  // The dev buy is checked here too: it may only buy this coin, for this wallet, for exactly the amount asked.
  if (!built.devBuy) throw new WishTreeError('transaction_rejected', 'The server did not include the dev buy. Nothing was signed.');
  const buyTx = VersionedTransaction.deserialize(base64ToBytes(built.devBuy.transaction));
  const badBuy = checkDevBuyTransaction(buyTx, { wallet: s.wallet, mint: s.mint.publicKey.toBase58(), lamports: devBuyLamports });
  if (badBuy) throw new WishTreeError('transaction_rejected', `${badBuy} Nothing was signed.`);
  return { built, tx, buyTx };
}

/**
 * Signs the launch and the dev buy in one wallet prompt, submits the launch, and sends the dev buy as soon as the
 * coin is live. The dev buy is never sent if the launch does not land.
 */
export async function signLaunchWithDevBuy(api: WishTreeApi, s: LaunchSession, wallet: ConnectedWallet, tx: VersionedTransaction, buyTx: VersionedTransaction,
  onUpdate: (p: LaunchProgress) => void): Promise<{ launch: LaunchProgress; devBuy: { signature?: string; error?: string } }> {
  if (wallet.address !== s.wallet) throw new WishTreeError('transaction_rejected', 'The connected wallet changed. Start again.');
  if (!wallet.signAllTransactions) throw new WishTreeError('transaction_rejected', 'This wallet cannot approve two transactions at once. Launch without a dev buy, then buy on Pump.fun.');
  const m1 = tx.message.serialize();
  // Signing the launch with the coin key first makes it unchangeable: wallets leave partly signed transactions alone.
  const locked = VersionedTransaction.deserialize(tx.serialize()); locked.sign([s.mint]);
  const [signed, signedBuy] = await wallet.signAllTransactions([locked, VersionedTransaction.deserialize(buyTx.serialize())]);
  if (!bytesEqual(signed.message.serialize(), m1)) throw new WishTreeError('wallet_modified_transaction', 'Your wallet changed the launch transaction, so nothing was sent. Try again.');
  // The wallet may add its own safety checks or fee settings to the dev buy. Re-check it: it must still be only a
  // buy of this coin, for this wallet, for exactly the amount shown.
  const buyLamports = devBuyLamportsOf(buyTx)!;
  const changed = checkDevBuyTransaction(signedBuy, { wallet: s.wallet, mint: s.mint.publicKey.toBase58(), lamports: buyLamports, walletGuards: true });
  if (changed) throw new WishTreeError('wallet_modified_transaction', `Your wallet changed the dev buy (${changed}), so nothing was sent. Try again without a dev buy.`);
  signed.sign([s.mint]);
  let p = await api.submit(s.prepared.launchId, bytesToBase64(signed.serialize()));
  onUpdate(p);
  for (let i = 0; i < 60 && !['confirmed', 'verified'].includes(p.state) && p.nextAction === 'wait'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { p = await api.progress(s.prepared.launchId); onUpdate(p); } catch { /* keep polling */ }
  }
  if (!['confirmed', 'verified'].includes(p.state)) return { launch: p, devBuy: { error: 'The coin did not land, so the dev buy was not sent.' } };
  try { return { launch: p, devBuy: await api.devBuy(s.prepared.launchId, bytesToBase64(signedBuy.serialize())) }; }
  catch (e) { return { launch: p, devBuy: { error: (e as Error).message } }; }
}

export async function signAndSubmit(api: WishTreeApi, s: LaunchSession, wallet: ConnectedWallet, tx: VersionedTransaction): Promise<LaunchProgress> {
  if (wallet.address !== s.wallet) throw new WishTreeError('transaction_rejected', 'The connected wallet changed. Start again.');
  const message = tx.message.serialize();
  let signed = await wallet.signTransaction(VersionedTransaction.deserialize(tx.serialize()));
  if (!bytesEqual(signed.message.serialize(), message)) {
    // Some wallets add their own instructions. Signing with the coin key first makes the message unchangeable.
    const locked = VersionedTransaction.deserialize(tx.serialize()); locked.sign([s.mint]);
    signed = await wallet.signTransaction(locked);
    if (!bytesEqual(signed.message.serialize(), message)) throw new WishTreeError('wallet_modified_transaction', 'Your wallet changed the transaction, so it was not sent. Try another wallet.');
  }
  signed.sign([s.mint]);
  return api.submit(s.prepared.launchId, bytesToBase64(signed.serialize()));
}

/** Polls until the launch is verified, needs another signature, or has to start over. Safe to call after a reload. */
export async function trackLaunch(api: WishTreeApi, launchId: string, onUpdate: (p: LaunchProgress) => void, o: { intervalMs?: number; signal?: AbortSignal } = {}): Promise<LaunchProgress> {
  for (;;) {
    if (o.signal?.aborted) throw new WishTreeError('timeout', 'Tracking stopped.');
    try { const p = await api.progress(launchId); onUpdate(p); if (p.nextAction !== 'wait') { if (p.nextAction === 'done') clearInterrupted(); return p; } } 
    catch (e) { if (!(e instanceof WishTreeError) || !['offline', 'timeout', 'rate_limited', 'chain_unavailable', 'internal'].includes(e.code)) throw e; }
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 3000));
  }
}

/** Browser helper: turns any picked image into the PNG data URL the API expects (square crop, 512 px). */
export async function imageToPng(file: Blob, size = 512): Promise<string> {
  const bmp = await createImageBitmap(file); const side = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas'); c.width = c.height = size;
  c.getContext('2d')!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  return c.toDataURL('image/png');
}
