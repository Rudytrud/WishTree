// Public read models. Accrued, collected, donated and receipt-confirmed money are never mixed.
import { FEE_POLICY, charityAllocation, shareOf } from '../shared/fees.js';
import { PUMP_FEE_PROGRAM_ID } from '../shared/pump.js';
import type { CollectionView, DonationView, ImpactResponse, LeaderboardResponse, Network, TokenView, TransparencyResponse } from '../shared/api-types.js';
import { amount, explorerTx } from './format.js';
import type { Db, TokenRow } from './db.js';
import type { Env } from './env.js';
import { feeSharingView, pumpUrl } from './launch.js';

export function tokenView(t: TokenRow): TokenView {
  const ok = t.fee_status === 'verified' && t.pending_lamports !== null; // a changed coin's waiting fees are not charity's
  const pending = ok ? shareOf(BigInt(t.pending_lamports!), t.shareholders[0].shareBps) : null;
  return {
    mint: t.mint!, kind: t.kind, name: t.name, ticker: t.ticker, description: t.description, imageUrl: t.image_url, website: t.website, x: t.x, telegram: t.telegram,
    creatorWallet: t.creator_wallet, createdAt: t.launched_at!, launchSignature: t.signature!, pumpUrl: pumpUrl(t.mint!),
    market: { ...(t.market ?? { marketCapSol: null, marketCapUsd: null, volume24hUsd: null, bondingProgressPct: null, graduated: null }), updatedAt: t.market_at },
    charity: { accrued: pending === null ? null : amount(BigInt(t.collected_charity) + pending), collected: amount(t.collected_charity), pending: pending === null ? null : amount(pending) },
    feeSharing: feeSharingView(t)!,
  };
}
export const donationView = (x: any, n: Network): DonationView => ({
  signature: x.signature, amount: amount(x.lamports), destination: x.destination, charity: x.charity, sentAt: x.sent_at, status: x.receipt_reference ? 'receipt_confirmed' : 'sent',
  receipt: x.receipt_reference ? { reference: x.receipt_reference, url: x.receipt_url, receivedAt: x.receipt_at } : null, explorerUrl: explorerTx(x.signature, n),
});
const collectionView = (x: any, n: Network): CollectionView => ({ signature: x.signature, mint: x.mint, total: amount(x.total), charity: amount(x.charity), creator: amount(x.creator), operations: amount(x.operations), at: x.at, explorerUrl: explorerTx(x.signature, n) });

export async function impactView(db: Db, env: Env): Promise<ImpactResponse> {
  const i = await db.impact();
  const shares = charityAllocation(BigInt(i.collected_charity));
  return {
    charityAllocation: {
      marineToysForTots: amount(shares.marineToysForTots),
      makeAWishAmerica: amount(shares.makeAWishAmerica),
      carried: amount(shares.carried),
    },
    creatorFeesAccrued: amount(BigInt(i.collected_total) + BigInt(i.pending_total)), charityAccrued: amount(BigInt(i.collected_charity) + BigInt(i.pending_charity)), charityCollected: amount(i.collected_charity),
    donated: amount(i.donated), donationsConfirmed: amount(i.receipted), treasuryBalance: i.treasury ? amount(i.treasury.value.lamports) : null, verifiedLaunches: i.verified,
    donations: i.donations.map((x: any) => donationView(x, env.network)), updatedAt: new Date().toISOString(), pendingFeesAsOf: i.pending_as_of,
  };
}
export async function leaderboardView(db: Db, limit: number): Promise<LeaderboardResponse> {
  const rows = await db.leaderboard(limit);
  return { rankedBy: 'charity_collected', entries: rows.map((r, i) => ({ rank: i + 1, mint: r.mint, name: r.name, ticker: r.ticker, imageUrl: r.image_url, charityCollected: amount(r.charity_lamports), payouts: r.payouts, pumpUrl: pumpUrl(r.mint) })), updatedAt: new Date().toISOString() };
}
export async function transparencyView(db: Db, env: Env): Promise<TransparencyResponse> {
  const [i, payouts] = await Promise.all([db.impact(), db.payouts(200)]);
  return {
    network: env.network, wallets: { treasury: env.treasury, operations: env.operations },
    beneficiaries: [{ name: "Marine Toys for Tots", shareBps: 5000 }, { name: "Make-A-Wish America", shareBps: 5000 }],
    charity: { name: env.charityName, officialPartner: env.officialPartner, disclosure: env.officialPartner ? 'WishTree is authorised to raise funds for this charity.' : 'WishTree is independent. It is not affiliated with, sponsored by or endorsed by any charity.' },
    allocation: { community: { ...FEE_POLICY.community }, official: { ...FEE_POLICY.official } },
    feeSharing: {
      program: PUMP_FEE_PROGRAM_ID, verifiedTokens: i.verified, changedTokens: i.changed,
      howToVerify: env.network === 'mainnet-beta'
        ? 'Verify the Pump fee configuration lists the two mint-specific donation escrows at 5,000 basis points each and has revoked admin authority.'
        : "Open a coin's fee configuration address on a Solana explorer. It must be owned by the Pump fee program, list the treasury as the sole recipient at 100%, and show that its admin is revoked.",
      caveat: 'The split is locked against the creator and WishTree. Pump.fun can still reassign a coin through its own community-takeover process, so WishTree re-checks every coin and flags any change.',
    },
    collections: payouts.map((p) => collectionView(p, env.network)), donations: i.donations.map((x: any) => donationView(x, env.network)), otherOutflows: amount(i.other_out), updatedAt: new Date().toISOString(),
  };
}
