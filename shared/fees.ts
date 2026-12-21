// The WishTree creator-fee policy. This file is the single source of truth for the split.
// Percentages apply to Pump.fun CREATOR FEE revenue only, never to volume, liquidity or supply.
export const BPS_TOTAL = 10_000;
export type LaunchKind = 'community' | 'official';

export const FEE_POLICY = {
  /** Every third-party token launched through WishTree. */
  community: { charityBps: 10_000, creatorBps: 0, operationsBps: 0 },
  /** WishTree's own $WISH token. */
  official: { charityBps: 10_000, creatorBps: 0, operationsBps: 0 },
} as const satisfies Record<LaunchKind, { charityBps: number; creatorBps: number; operationsBps: number }>;

export interface Shareholder { address: string; shareBps: number }
export interface FeeWallets { treasury: string; operations: string; creator: string }

/** The exact, ordered on-chain shareholder list for a launch. Throws on any wallet overlap. */
export function shareholdersFor(kind: LaunchKind, w: FeeWallets): Shareholder[] {
  const p = FEE_POLICY[kind];
  if (!p) throw new Error('Unknown launch kind.');
  if (new Set([w.treasury, w.creator, w.operations]).size !== 3) throw new Error('Fee recipients must be different wallets.');
  const list: Shareholder[] = [{ address: w.treasury, shareBps: p.charityBps }];
  if (p.creatorBps > 0) list.push({ address: w.creator, shareBps: p.creatorBps });
  if (p.operationsBps > 0) list.push({ address: w.operations, shareBps: p.operationsBps });
  const err = allocationError(list);
  if (err) throw new Error(err);
  return list;
}

/** Lifetime earmarks before donations. Carry an odd lamport until the next collection. */
export function charityAllocation(collected: bigint) {
  if (collected < 0n) throw new RangeError('Negative collections');
  const half = collected / 2n;
  return { marineToysForTots: half, makeAWishAmerica: half, carried: collected % 2n };
}

/** Same rules the Pump fee program enforces, checked before anything is built. */
export function allocationError(list: Shareholder[]): string | null {
  if (!list.length || list.length > 10) return 'Between 1 and 10 fee recipients are required.';
  if (new Set(list.map((s) => s.address)).size !== list.length) return 'Fee recipients must be different wallets.';
  if (list.some((s) => !Number.isInteger(s.shareBps) || s.shareBps <= 0)) return 'Every fee share must be a positive whole number of basis points.';
  if (list.reduce((a, s) => a + s.shareBps, 0) !== BPS_TOTAL) return 'Fee shares must total exactly 100%.';
  return null;
}

/** Charity share of a coin's fees: all of it for the two-escrow split, otherwise the first (treasury) recipient's share. Mirrors wishtree.charity_bps(). */
export function charityBpsOf(list: Shareholder[]): number {
  return list.length === 2 && list[0].shareBps === 5000 && list[1].shareBps === 5000 ? 10_000 : list[0].shareBps;
}
export function sameShareholders(a: Shareholder[], b: Shareholder[]): boolean {
  return a.length === b.length && a.every((s, i) => s.address === b[i].address && s.shareBps === b[i].shareBps);
}

/** Lamports owed to one share of a payout. Rounds down, like the on-chain program. */
export const shareOf = (lamports: bigint, bps: number): bigint => (lamports * BigInt(bps)) / BigInt(BPS_TOTAL);

/** Exact amounts Pump pays per recipient: each share rounds down, and the leftover goes to the largest share (measured on-chain). */
export function splitPayout(lamports: bigint, list: Shareholder[]): bigint[] {
  const parts = list.map((s) => shareOf(lamports, s.shareBps));
  const top = list.reduce((best, s, i) => (s.shareBps > list[best].shareBps ? i : best), 0);
  parts[top] += lamports - parts.reduce((a, b) => a + b, 0n);
  return parts;
}
