import { describe, expect, it } from 'vitest';
import { scanCoin, summarize } from '../../server/transfers';

const TOYS = '1756826b-8b9b-5f09-a95c-98ff34592a89', WISH = '9b4dae4e-d8c1-4322-a594-35a4858296b2', SOL = 'So11111111111111111111111111111111111111112';
const mint = '7wQ2xADCL3yxAUQdJkVg9uem9bvf33nw2gfjU8SnwXsA';
const gift = (id: string, toys: string, wish: string, o: any = {}) => ({ id, status: 'settled', transactionHash: 'h' + id, coin: { address: mint, chainId: 101 }, token: { address: SOL, chainId: 101, decimals: 9 },
  beneficiaries: [{ type: 'charity', id: TOYS, amountAtomic: toys }, { type: 'charity', id: WISH, amountAtomic: wish }], ...o });
function donate(pages: any[][], settledCount = pages.flat().length) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    if (url.endsWith('/stats')) return settledCount < 0 ? new Response('{}', { status: 404 }) : Response.json({ stats: { settledCount } });
    const cur = Number(new URL(url).searchParams.get('cursor') ?? 0);
    return Response.json({ items: pages[cur] ?? [], nextCursor: cur + 1 < pages.length ? String(cur + 1) : null });
  }) as typeof fetch;
  return { f, calls };
}

describe('charity transfers from donate.gg', () => {
  it('sums settled SOL per charity across pages', async () => {
    const { f } = donate([[gift('a', '100', '100'), gift('b', '5', '6')], [gift('c', '1', '1')]]);
    const s = await scanCoin(f, 'https://d', mint, undefined, 1);
    expect(s).toMatchObject({ count: 3, toys: '106', wish: '107', matched: true, read: true });
  });
  it('ignores other tokens and other recipients, and refuses records for another coin', async () => {
    const { f } = donate([[gift('a', '9', '9', { token: { address: 'X', chainId: 101, decimals: 6 } }), gift('b', '2', '3', { beneficiaries: [{ type: 'charity', id: 'other', amountAtomic: '50' }, { type: 'charity', id: TOYS, amountAtomic: '2' }] })]]);
    expect(await scanCoin(f, 'https://d', mint, undefined, 1)).toMatchObject({ count: 2, toys: '2', wish: '0' });
    const bad = donate([[gift('a', '1', '1', { coin: { address: 'other', chainId: 101 } })]]);
    await expect(scanCoin(bad.f, 'https://d', mint, undefined, 1)).rejects.toThrow(/Unexpected/);
  });
  it('does not re-read history when the settled count is unchanged, and waits for coins donate.gg has not seen', async () => {
    const { f, calls } = donate([[gift('a', '1', '1')]]);
    const first = await scanCoin(f, 'https://d', mint, undefined, 1);
    calls.length = 0; await scanCoin(f, 'https://d', mint, first, 2); expect(calls).toHaveLength(1);
    expect(await scanCoin(donate([], -1).f, 'https://d', mint, undefined, 1)).toMatchObject({ count: 0, read: true });
  });
  it('reports the states the website understands', () => {
    const ok = { count: 2, toys: '10', wish: '11', matched: true, at: 5, read: true };
    expect(summarize([], { at: 0, coins: {} })).toEqual({ status: 'prelaunch' });
    expect(summarize(['m'], { at: 0, coins: {} }).status).toBe('syncing');
    expect(summarize(['m'], { at: 0, coins: { m: { ...ok, count: 0, toys: '0', wish: '0', matched: false } } }).status).toBe('waiting');
    expect(summarize(['m', 'n'], { at: 0, coins: { m: ok, n: { ...ok, toys: '1', wish: '2', at: 3 } } })).toEqual({ status: 'confirmed', marineToysForTots: '11', makeAWishAmerica: '13', asOf: 3, coins: 2 });
    expect(summarize(['m'], { at: 0, coins: { m: { ...ok, error: 'down' } } })).toMatchObject({ status: 'paused', marineToysForTots: '10' });
  });
});
