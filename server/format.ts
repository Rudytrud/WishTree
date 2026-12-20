import type { Amount, Network } from '../shared/api-types.js';
import { LAMPORTS_PER_SOL } from '../shared/pump.js';
export function amount(l: bigint | number | string): Amount { const v = BigInt(typeof l === 'string' ? l.split('.')[0] : l); return { lamports: v.toString(), sol: Number(v) / LAMPORTS_PER_SOL }; }
export const explorerTx = (sig: string, n: Network) => `https://solscan.io/tx/${sig}${n === 'mainnet-beta' ? '' : '?cluster=devnet'}`;
