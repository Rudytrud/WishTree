// Typed, framework-free client for every public endpoint.
import type { ApiErrorBody, BuildResponse, CollectBuildResponse, ErrorCode, ImpactResponse, LaunchProgress, LaunchStatusResponse, LeaderboardResponse, PrepareRequest, PrepareResponse, TokenListResponse, TokenSort, TokenView, TransparencyResponse } from '../shared/api-types.js';

export class WishTreeError extends Error {
  constructor(public code: ErrorCode | 'offline' | 'timeout', message: string, public status = 0, public fields?: Record<string, string>) { super(message); }
}
export function createApi(baseUrl = '', fetcher: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(path: string, json?: unknown, timeoutMs = 30_000): Promise<T> {
    let r: Response;
    try { r = await fetcher(`${baseUrl}/api/${path}`, { method: json === undefined ? 'GET' : 'POST', headers: json === undefined ? undefined : { 'Content-Type': 'application/json' }, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(timeoutMs) }); } 
    catch (e) { const t = (e as Error).name === 'TimeoutError'; throw new WishTreeError(t ? 'timeout' : 'offline', t ? 'The server took too long to answer.' : 'The server cannot be reached right now.'); }
    const body = (await r.json().catch(() => null)) as (T & Partial<ApiErrorBody>) | null;
    if (!r.ok || !body) throw new WishTreeError(body?.error ?? 'offline', body?.message ?? 'The server cannot be reached right now.', r.status, body?.fields);
    return body;
  }
  const qs = (o: Record<string, string | number | undefined>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '') p.set(k, String(v)); const s = p.toString(); return s ? `?${s}` : ''; };
  return {
    status: () => call<LaunchStatusResponse>('launch/status'),
    prepare: (b: PrepareRequest) => call<PrepareResponse>('launch/prepare', b),
    build: (launchId: string, mint: string, devBuyLamports?: string) => call<BuildResponse>('launch/build', { launchId, mint, ...(devBuyLamports ? { devBuyLamports } : {}) }),
    devBuy: (launchId: string, transaction: string) => call<{ signature: string }>('launch/devbuy', { launchId, transaction }),
    submit: (launchId: string, transaction: string) => call<LaunchProgress>('launch/submit', { launchId, transaction }),
    progress: (launchId: string) => call<LaunchProgress>('launch/progress', { launchId }),
    recover: (mint: string) => call<LaunchProgress>('launch/recover', { mint }),
    tokens: (o: { sort?: TokenSort; search?: string; limit?: number; offset?: number } = {}) => call<TokenListResponse>(`tokens${qs(o)}`),
    token: (mint: string) => call<TokenView>(`tokens/${encodeURIComponent(mint)}`),
    impact: () => call<ImpactResponse>('impact'),
    leaderboard: (limit?: number) => call<LeaderboardResponse>(`leaderboard${qs({ limit })}`),
    transparency: () => call<TransparencyResponse>('transparency'),
    buildCollection: (mint: string, payer: string) => call<CollectBuildResponse>('collect/build', { mint, payer }),
  };
}
export type WishTreeApi = ReturnType<typeof createApi>;
