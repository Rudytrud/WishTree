// Market data from the bonding curve (on-chain) and DexScreener's public API. Unknown values stay null.
import { LAMPORTS_PER_SOL, bondingProgressPct, curveMarketCapLamports } from '../shared/pump.js';
import { readFeeStates } from './fees.js';
import type { MarketSnapshot, TokenRow } from './db.js';
import type { Deps } from './launch.js';

export type FetchJson = (url: string) => Promise<unknown>;
export const fetchJson: FetchJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`http ${r.status}`); return r.json(); };
const num = (v: unknown): number | null => { const n = typeof v === 'string' && v !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null; };
interface Pair { chainId?: string; baseToken?: { address?: string }; volume?: { h24?: unknown }; liquidity?: { usd?: unknown }; marketCap?: unknown; fdv?: unknown }

export const STALE_MS = 60_000;
/** Refreshes stale rows in place (max 30 per request) and stores the result. Failures leave the last known data. */
export async function refreshMarkets(d: Deps, rows: TokenRow[], get: FetchJson = fetchJson): Promise<void> {
  const now = (d.now ?? Date.now)();
  const stale = rows.filter((r) => !r.market_at || now - Date.parse(r.market_at) > STALE_MS).slice(0, 30);
  if (!stale.length) return;
  const mints = stale.map((r) => r.mint!);
  const [chain, dex] = await Promise.allSettled([readFeeStates(d.rpc, mints), d.env.network === 'mainnet-beta' ? get(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(',')}`) : Promise.resolve([])]);
  if (chain.status === 'rejected') return;
  const pairs = dex.status === 'fulfilled' && Array.isArray(dex.value) ? (dex.value as Pair[]).filter((p) => p?.chainId === 'solana') : null;
  const at = new Date(now).toISOString();
  const updates = stale.map((r, i) => {
    const s = chain.value[i];
    const mine = pairs?.filter((p) => p.baseToken?.address === r.mint).sort((a, b) => (num(b.liquidity?.usd) ?? 0) - (num(a.liquidity?.usd) ?? 0)) ?? [];
    const cap = s.curve && !s.curve.complete ? curveMarketCapLamports(s.curve) : null; // after graduation the curve price is frozen
    const vols = mine.map((p) => num(p.volume?.h24)).filter((v): v is number => v !== null);
    const market: MarketSnapshot = {
      marketCapSol: cap === null ? null : Number(cap) / LAMPORTS_PER_SOL,
      marketCapUsd: mine[0] ? num(mine[0].marketCap) ?? num(mine[0].fdv) : pairs ? null : r.market?.marketCapUsd ?? null,
      volume24hUsd: vols.length ? vols.reduce((a, b) => a + b, 0) : pairs ? null : r.market?.volume24hUsd ?? null,
      bondingProgressPct: s.curve ? bondingProgressPct(s.curve) : null, graduated: s.curve ? s.curve.complete : null,
    };
    Object.assign(r, { market, market_at: at, pending_lamports: s.pending.toString(), pending_at: at });
    return { mint: r.mint!, market, pending: s.pending.toString() };
  });
  await d.db.tokensUpdate(updates);
}
