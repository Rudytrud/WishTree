// Typed contract between the WishTree backend and any frontend. Documented in docs/API_CONTRACT.md.
import type { FieldErrors, TokenInput } from './input.js';
import type { LaunchKind, Shareholder } from './fees.js';
export type { FieldErrors, TokenInput, LaunchKind, Shareholder };

/** Money is always both exact (lamports, as a decimal string) and convenient (SOL, as a number). */
export interface Amount { lamports: string; sol: number }
export type Network = 'devnet' | 'mainnet-beta' | 'localnet';

export type ErrorCode =
  | 'bad_request' | 'bad_json' | 'content_type' | 'too_large' | 'invalid_input' | 'unauthorized' | 'origin' | 'not_found' | 'method'
  | 'rate_limited' | 'launches_closed' | 'launch_expired' | 'already_submitted' | 'mint_taken' | 'mint_locked' | 'transaction_rejected'
  | 'wallet_modified_transaction' | 'bad_signature' | 'insufficient_funds' | 'network_rejected' | 'cost_too_high' | 'nothing_to_collect'
  | 'chain_unavailable' | 'not_configured' | 'conflict' | 'internal';
export interface ApiErrorBody { error: ErrorCode; message: string; fields?: FieldErrors; reasons?: BlockedReason[] }

export type BlockedReason =
  | 'legacy_fee_config' | 'launch_disabled' | 'launch_paused' | 'no_database' | 'no_rpc' | 'no_site_url' | 'no_treasury' | 'no_operations_wallet' | 'wallets_overlap'
  | 'no_lookup_table' | 'treasury_not_approved' | 'chain_check_failed';

// ---- launchpad ------------------------------------------------------------------------------------------
export interface LaunchStatusResponse {
  open: boolean; network: Network; reasons: BlockedReason[]; message: string;
  /** Pin these in the frontend build too; see "Independent wallet check" in the contract. */
  feeWallets: { treasury: string | null; operations: string | null };
  lookupTable: string | null;
  allocation: { charityBps: number; creatorBps: number; operationsBps: number };
}
export interface PrepareRequest { mint?: string; wallet: string; token: TokenInput; image: string /* data:image/png;base64,... */; kind?: LaunchKind }
export interface PrepareResponse { launchId: string /* secret: keep in this browser only */; token: TokenInput; metadataUri: string; imageUrl: string; expiresAt: string; shareholders: Shareholder[] }
export interface BuildRequest { launchId: string; mint: string; devBuyLamports?: string }
export interface FeeLine { label: string; amount: Amount; note: string }
export interface BuildResponse {
  transaction: string /* base64, unsigned v0 */; mint: string; lookupTable: string; shareholders: Shareholder[];
  fees: FeeLine[]; total: Amount; lastValidBlockHeight: number;
  /** Optional dev buy: a second transaction for the creator to sign together with the launch, sent once the coin lands. */
  devBuy?: { transaction: string; amount: Amount; minTokens: string } | null;
}
export interface SubmitRequest { launchId: string; transaction: string /* base64, fully signed */ }
export interface ProgressRequest { launchId: string }
export interface RecoverRequest { mint: string }

export type LaunchState = 'prepared' | 'built' | 'submitted' | 'confirmed' | 'verified' | 'expired' | 'failed';
/** What the UI should do next. */
export type NextAction = 'build_and_sign' | 'wait' | 'done' | 'start_over';
export interface LaunchProgress {
  state: LaunchState; nextAction: NextAction; message: string; mint: string | null; signature: string | null;
  /** When true a rebuild must reuse the same coin address. */
  mintLocked: boolean;
  feeSharing: FeeSharingView | null; pumpUrl: string | null; verifiedAt: string | null;
}

// ---- tokens ----------------------------------------------------------------------------------------------
export type FeeSharingStatus = 'verified' | 'changed';
export interface FeeSharingView {
  status: FeeSharingStatus; configAddress: string; authorityRevoked: boolean; shareholders: Shareholder[]; checkedAt: string; reason: string | null;
}
export interface TokenView {
  mint: string; kind: LaunchKind; name: string; ticker: string; description: string; imageUrl: string; website: string | null; x: string | null; telegram: string | null;
  creatorWallet: string; createdAt: string; launchSignature: string; pumpUrl: string;
  /** null means "not known right now"; never shown as zero. */
  market: { marketCapSol: number | null; marketCapUsd: number | null; volume24hUsd: number | null; bondingProgressPct: number | null; graduated: boolean | null; updatedAt: string | null };
  charity: { accrued: Amount | null; collected: Amount; pending: Amount | null };
  feeSharing: FeeSharingView;
}
export interface TokenListResponse { tokens: TokenView[]; total: number; limit: number; offset: number; updatedAt: string }
export type TokenSort = 'newest' | 'charity' | 'market_cap' | 'volume';

// ---- impact ----------------------------------------------------------------------------------------------
export interface DonationView {
  signature: string; amount: Amount; destination: string; charity: string; sentAt: string | null;
  status: 'sent' | 'receipt_confirmed'; receipt: { reference: string; url: string | null; receivedAt: string } | null; explorerUrl: string;
}
export interface ImpactResponse {
  /** 1. All creator fees earned by verified tokens, collected or not. */
  creatorFeesAccrued: Amount;
  /** 2. The charity share of (1). NOT money donated. */
  charityAccrued: Amount;
  /** 3. Charity share that has actually landed in the treasury. Still NOT a donation. */
  charityCollected: Amount;
  /** Equal lifetime allocations before transfers, plus any odd lamport. */
  charityAllocation: { marineToysForTots: Amount; makeAWishAmerica: Amount; carried: Amount };
  /**
   * Per charity, read from each coin's on-chain donation escrow. `forwarded` has left the escrow for donate.gg's
   * relay for that charity (Pump keeps this running total on-chain); `waiting` is still in the escrow.
   * donate.gg converts and pays the charity afterwards and keeps a processing fee, so this is not a charity receipt.
   */
  byCharity: { name: string; forwarded: Amount; waiting: Amount }[];
  escrowAsOf: string | null;
  /** 4. Sent on-chain from the treasury to the charity. */
  donated: Amount;
  /** 5. The part of (4) backed by a receipt from the charity. */
  donationsConfirmed: Amount;
  treasuryBalance: Amount | null; verifiedLaunches: number; donations: DonationView[]; updatedAt: string; pendingFeesAsOf: string | null;
}
export interface LeaderboardEntry { rank: number; mint: string; name: string; ticker: string; imageUrl: string; charityCollected: Amount; payouts: number; pumpUrl: string }
export interface LeaderboardResponse { rankedBy: 'charity_collected'; entries: LeaderboardEntry[]; updatedAt: string }

export interface CollectionView { signature: string; mint: string; total: Amount; charity: Amount; creator: Amount; operations: Amount; at: string | null; explorerUrl: string }
export interface TransparencyResponse {
  network: Network;
  wallets: { treasury: string | null; operations: string | null };
  beneficiaries: { name: string; shareBps: number }[];
  charity: { name: string | null; officialPartner: boolean; disclosure: string };
  allocation: Record<LaunchKind, { charityBps: number; creatorBps: number; operationsBps: number }>;
  feeSharing: { program: string; verifiedTokens: number; changedTokens: number; howToVerify: string; caveat: string };
  collections: CollectionView[]; donations: DonationView[];
  /** Treasury outflows that are not recorded as donations. Should normally be zero. */
  otherOutflows: Amount; updatedAt: string;
}

// ---- collection ------------------------------------------------------------------------------------------
export interface CollectBuildRequest { mint: string; payer: string }
export interface CollectBuildResponse { transaction: string; mint: string; pending: Amount; lastValidBlockHeight: number }
