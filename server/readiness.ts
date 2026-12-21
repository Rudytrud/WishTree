// Decides whether launches may be offered. Fails closed: any doubt about the chain or the wallets blocks them.
import { base58Encode, view } from '../shared/encoding.js';
import { PublicKey } from '@solana/web3.js';
import { FEE_POLICY } from '../shared/fees.js';
import { DONATIONS, LAUNCH_TABLE_ADDRESSES, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID, SYSTEM_PROGRAM_ID } from '../shared/pump.js';
import type { BlockedReason, LaunchStatusResponse } from '../shared/api-types.js';
import { configProblems, type Env } from './env.js';
import type { Account, Rpc } from './rpc.js';
import type { Db } from './db.js';

const GENESIS: Record<string, string> = { 'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' };
const LOOKUP_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
export const RENT_EXEMPT_WALLET = 890_880;

/** The table must hold exactly our list and be frozen, so nobody can add to it or close it. */
export function lookupTableProblem(a: Account | null): string | null {
  if (!a) return 'Lookup table does not exist.';
  if (a.owner !== LOOKUP_PROGRAM || a.data.length < 56 || view(a.data).getUint32(0, true) !== 1) return 'Address is not a lookup table.';
  if (view(a.data).getBigUint64(4, true) !== 2n ** 64n - 1n) return 'Lookup table is being deactivated.';
  if (a.data[21] !== 0) return 'Lookup table is not frozen.';
  const n = (a.data.length - 56) / 32;
  if (n !== LAUNCH_TABLE_ADDRESSES.length || LAUNCH_TABLE_ADDRESSES.some((want, i) => base58Encode(a.data.subarray(56 + i * 32, 88 + i * 32)) !== want)) return 'Lookup table contents are wrong.';
  return null;
}
/**
 * A fee recipient must be a plain, funded account. Catches the costly mistake of pasting a multisig's
 * settings account (owned by the multisig program) instead of its vault, and an unfunded address, which
 * would make small payouts fail for every recipient.
 */
export function recipientProblem(label: string, a: Account | null): string | null {
  if (!a || a.lamports < RENT_EXEMPT_WALLET) return `${label} must hold at least 0.001 SOL before launches open.`;
  if (a.executable || a.owner !== SYSTEM_PROGRAM_ID || a.data.length) return `${label} is not a wallet or multisig vault address.`;
  return null;
}

export async function verifyRecipients(base = 'https://api.donate.gg') {
  return Promise.all(DONATIONS.map(async ({config,id}) => {
    const hex = Buffer.from(new PublicKey(config).toBytes()).toString('hex');
    const response = await fetch(base + '/api/v2/configs/0x'+hex+'/beneficiaries', {
      redirect: 'error', signal: AbortSignal.timeout(14000)
    });
    if (!response.ok) throw Error('Cannot verify charity');
    const {items,nextCursor} = await response.json();
    if (!Array.isArray(items) || items.length !== 1 || nextCursor || items[0].type !== 'charity' ||
        items[0].id !== id || items[0].available !== true || String(items[0].weight) !== '100') {
      throw Error('Unexpected charity configuration');
    }
    return id;
  }));
}
export async function chainProblems(env: Env, rpc: Rpc): Promise<string[]> {
  const direct = env.direct;
  if (direct) { const bad = await verifyRecipients(env.donateApi).then(() => null, (e) => `donate.gg did not confirm the charity configurations (${(e as Error).message}).`); if (bad) return [bad]; }
  const [genesis, accts] = await Promise.all([rpc.getGenesisHash(), rpc.getAccounts([PUMP_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, env.lookupTable!, ...(direct ? [] : [env.treasury!, env.operations!])])]);
  const out: (string | null)[] = [];
  if (env.network !== 'localnet' && genesis !== GENESIS[env.network]) out.push(`The RPC endpoint is not on ${env.network}.`);
  ['Pump', 'Pump fee', 'PumpSwap'].forEach((n, i) => { if (!accts[i]?.executable) out.push(`${n} program is missing on this network.`); });
  out.push(lookupTableProblem(accts[3]));
  if (!direct) out.push(recipientProblem('The charity treasury', accts[4]), recipientProblem('The operations wallet', accts[5]));
  return out.filter((s): s is string => !!s);
}

let cache: { key: string; at: number; problems: string[] } | null = null;
export const clearReadinessCache = () => { cache = null; };
export async function readiness(env: Env, db: Db | null, rpc: Rpc | null): Promise<{ reasons: BlockedReason[]; details: string[] }> {
  const reasons = configProblems(env);
  if (db && !reasons.includes('no_database')) { try { if ((await db.kvGet<boolean>('launch_paused')) === true) reasons.push('launch_paused'); } catch { reasons.push('no_database'); } }
  let details: string[] = [];
  if (!reasons.length && rpc) {
    const key = [env.network, env.lookupTable, env.treasury, env.operations].join();
    if (cache?.key !== key || Date.now() - cache.at > 60_000) {
      const problems = await chainProblems(env, rpc).catch(() => ['The Solana network could not be reached.']);
      cache = { key, at: Date.now() - (problems.length ? 50_000 : 0), problems }; // re-check failures after 10 s
    }
    details = cache.problems;
    if (details.length) { reasons.push('chain_check_failed'); console.error('[readiness]', details.join(' ')); }
  }
  return { reasons, details };
}
export function statusBody(env: Env, reasons: BlockedReason[]): LaunchStatusResponse {
  return {
    open: reasons.length === 0, network: env.network, reasons,
    message: reasons.length ? 'Launches are not open right now.' : 'Launches are open.',
    feeWallets: { treasury: env.treasury, operations: env.operations }, lookupTable: env.lookupTable, allocation: { ...FEE_POLICY.community },
  };
}
