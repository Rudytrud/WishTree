// Bridge between the WishTree website (website/public/index.html, plain scripts) and the launchpad client in client/.
// Bundled to website/public/launchpad.js at build time and exposed as window.WishTreeLaunchpad.
import { Buffer } from 'buffer';
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

import {
  createApi, connectWallet, detectWallets, WALLETS, startLaunch, buildLaunch, signAndSubmit, trackLaunch,
  loadInterrupted, clearInterrupted, imageToPng, sanitizeToken, LIMITS, DONATION_NAMES, donationShares,
  type ConnectedWallet, type LaunchSession, type LaunchProgress, type BuildResponse, type TokenInput, type WalletId,
} from '../../client/index.js';
import type { VersionedTransaction } from '@solana/web3.js';

// The two charity recipients are compiled into the client library. Only the lookup table comes from the build.
const pinned = { direct: true as const, lookupTable: __LOOKUP_TABLE__ };
const api = createApi();
let wallet: ConnectedWallet | null = null;

export const WishTreeLaunchpad = {
  ready: Boolean(pinned.lookupTable),
  wallets: WALLETS,
  installed: () => detectWallets(),
  connected: () => wallet?.address ?? null,
  async connect(id: WalletId, onChange?: (address: string | null) => void) {
    wallet = await connectWallet(id, { onChange: (a) => { if (!a) wallet = null; onChange?.(a); } });
    return wallet.address;
  },
  async disconnect() { await wallet?.disconnect().catch(() => undefined); wallet = null; },
  status: () => api.status(),
  limits: LIMITS,
  check: (t: TokenInput) => sanitizeToken(t),
  imageToPng,
  /** Prepares the launch and builds the transaction, already checked in this browser against the two charities. */
  async prepare(token: TokenInput, image: string): Promise<{ session: LaunchSession; built: BuildResponse; tx: VersionedTransaction; recipients: { name: string; shareBps: number; address: string }[] }> {
    if (!wallet) throw new Error('Connect a wallet first.');
    const session = await startLaunch(api, pinned, wallet.address, token, image);
    const { built, tx } = await buildLaunch(api, pinned, session);
    const mine = donationShares(session.mint.publicKey.toBase58());
    const recipients = built.shareholders.map((s) => ({ name: DONATION_NAMES[mine.findIndex((m) => m.address === s.address)] ?? 'Unknown recipient', shareBps: s.shareBps, address: s.address }));
    return { session, built, tx, recipients };
  },
  async rebuild(session: LaunchSession) { const { built, tx } = await buildLaunch(api, pinned, session); return { built, tx }; },
  async sign(session: LaunchSession, tx: VersionedTransaction) { if (!wallet) throw new Error('Connect a wallet first.'); return signAndSubmit(api, session, wallet, tx); },
  track: (launchId: string, onUpdate: (p: LaunchProgress) => void) => trackLaunch(api, launchId, onUpdate),
  interrupted: loadInterrupted,
  forget: clearInterrupted,
};
(window as unknown as { WishTreeLaunchpad: typeof WishTreeLaunchpad }).WishTreeLaunchpad = WishTreeLaunchpad;
window.dispatchEvent(new Event('wishtree-launchpad'));
