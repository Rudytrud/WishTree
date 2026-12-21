// Server-only configuration. Nothing here is sent to a browser except what /api/launch/status lists.
import { isPubkey } from '../shared/input.js';
import type { BlockedReason, Network } from '../shared/api-types.js';

export interface Env {
  network: Network; siteUrl: string | null; rpcUrl: string | null;
  supabaseUrl: string | null; supabaseKey: string | null; dbSecret: string | null;
  treasury: string | null; operations: string | null; treasuryApproved: string | null; lookupTable: string | null;
  launchEnabled: boolean; collectionEnabled: boolean; collectorSecret: string | null; minCollectLamports: bigint;
  priorityMicroLamports: number; computeUnitLimit: number;
  adminToken: string | null; cronSecret: string | null; allowedOrigins: string[];
  charityName: string | null; officialPartner: boolean;
  /** Fees go straight to the two charity escrows (donate.gg). On unless a legacy treasury is configured; always on mainnet. */
  direct: boolean;
  /** donate.gg API base, used to confirm the two pinned configs still name exactly one eligible charity each. */
  donateApi: string;
}

const int = (v: string | undefined, dflt: number, min: number, max: number) => { const n = Number(v); return v && Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : dflt; };
const pub = (v: string | undefined) => { const t = v?.trim(); return isPubkey(t) ? t : null; };
const strong = (v: string | undefined) => (v && v.length >= 32 ? v : null); // short secrets are treated as missing

export function readEnv(e: Record<string, string | undefined> = process.env): Env {
  const site = e.SITE_URL?.trim().replace(/\/+$/, '') ?? '';
  return {
    network: e.SOLANA_NETWORK === 'mainnet-beta' ? 'mainnet-beta' : e.SOLANA_NETWORK === 'localnet' && !e.VERCEL ? 'localnet' : 'devnet',
    siteUrl: /^https:\/\/[a-z0-9.-]+$/i.test(site) ? site : null,
    rpcUrl: e.SOLANA_RPC_URL || null,
    supabaseUrl: e.SUPABASE_URL?.replace(/\/+$/, '') || null, supabaseKey: e.SUPABASE_PUBLISHABLE_KEY || null, dbSecret: strong(e.DB_SECRET),
    treasury: pub(e.CHARITY_TREASURY_ADDRESS), operations: pub(e.OPERATIONS_WALLET_ADDRESS), treasuryApproved: pub(e.TREASURY_APPROVED_ADDRESS), lookupTable: pub(e.LAUNCH_LOOKUP_TABLE),
    launchEnabled: e.LAUNCH_ENABLED === 'true', collectionEnabled: e.COLLECTION_ENABLED === 'true', collectorSecret: e.COLLECTOR_SECRET_KEY || null,
    minCollectLamports: BigInt(int(e.MIN_COLLECT_LAMPORTS, 10_000_000, 1_000_000, 10_000_000_000)),
    priorityMicroLamports: int(e.PRIORITY_FEE_MICROLAMPORTS, 0, 0, 5_000_000), computeUnitLimit: int(e.LAUNCH_COMPUTE_UNIT_LIMIT, 500_000, 300_000, 600_000),
    adminToken: strong(e.ADMIN_API_TOKEN), cronSecret: strong(e.CRON_SECRET), allowedOrigins: (e.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    charityName: e.CHARITY_NAME?.trim() || null, officialPartner: e.CHARITY_PARTNERSHIP_AUTHORIZED === 'true',
    direct: e.SOLANA_NETWORK === 'mainnet-beta' || !pub(e.CHARITY_TREASURY_ADDRESS),
    donateApi: (e.VERCEL || !e.DONATE_API_URL ? 'https://api.donate.gg' : e.DONATE_API_URL).replace(/\/+$/, ''),
  };
}

/** Everything that can be decided from configuration alone. Chain checks are added in readiness.ts. */
export function configProblems(env: Env): BlockedReason[] {
  const r: BlockedReason[] = [];
  if (!env.launchEnabled) r.push('launch_disabled');
  if (!env.supabaseUrl || !env.supabaseKey || !env.dbSecret) r.push('no_database');
  if (!env.rpcUrl) r.push('no_rpc');
  if (!env.siteUrl) r.push('no_site_url');
  if (env.direct) {
    // Fees go only to the mint-specific charity escrows. A legacy treasury or operations wallet must never be
    // mixed in. The keeper key (COLLECTOR_SECRET_KEY) is allowed: it only pays network fees for Pump's own
    // permissionless payout and forwarding instructions and can never choose where money goes.
    if (env.treasury || env.operations || env.treasuryApproved) r.push('legacy_fee_config');
    if (!env.lookupTable) r.push('no_lookup_table');
    return r;
  }
  if (!env.treasury) r.push('no_treasury');
  if (!env.operations) r.push('no_operations_wallet');
  if (env.treasury && env.treasury === env.operations) r.push('wallets_overlap');
  if (!env.lookupTable) r.push('no_lookup_table');
  // The approved address must repeat the treasury exactly, so changing one variable can never redirect charity money.
  if (env.treasury && env.treasuryApproved !== env.treasury) r.push('treasury_not_approved');
  return r;
}
