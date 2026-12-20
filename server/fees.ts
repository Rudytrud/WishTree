// Creator-fee collection and accounting.
//
// Paying out is Pump's own permissionless `distribute_creator_fees`: whoever calls it, the program itself pays
// 90/5/5 to the locked recipients. Calling it twice pays the second time only what accrued in between, so a
// duplicate payout is impossible. We only choose WHEN to call it.
//
// Accounting never trusts our own calls. It reads every finalized transaction that touched the treasury,
// decodes Pump's payout events and reconciles them with the treasury's real balance change. Payouts triggered
// by anyone else are therefore counted too, and each exactly once.
import { Connection, Keypair, PublicKey, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { base58Decode, base58Encode } from '../shared/encoding.js';
import { splitPayout, type Shareholder } from '../shared/fees.js';
import { ammCreatorVaultAta, bondingCurveAddress, canonicalPoolAddress, checkFeeSharing, creatorVaultAddress, decodeBondingCurve, decodeDistributeEvent, sharingConfigAddress, PUMP_AMM_PROGRAM_ID, PUMP_EVENT_AUTHORITY, PUMP_PROGRAM_ID, SYSTEM_PROGRAM_ID, WSOL_MINT, type CurveState } from '../shared/pump.js';
import type { CollectBuildResponse } from '../shared/api-types.js';
import { isPubkey, isWallet } from '../shared/input.js';
import { ApiError } from './errors.js';
import { amount } from './format.js';
import type { PayoutRow, ScanCursor } from './db.js';
import type { Deps } from './launch.js';
import { compile, sdk } from './pump.js';
import { RENT_EXEMPT_WALLET } from './readiness.js';
import { RpcFailure, type Account, type ChainTx, type Rpc } from './rpc.js';

// ---- what is waiting on-chain ------------------------------------------------------------------------------------
/** Byte offset of Pool.creator_fees (PumpSwap IDL; last field of the 287-byte layout). Older pools are shorter and read as 0. */
const POOL_CREATOR_FEES_OFFSET = 279;
export interface FeeState { mint: string; pending: bigint; graduated: boolean; curve: CurveState | null; config: Account | null; curveAccount: Account | null }
export async function readFeeStates(rpc: Rpc, mints: string[]): Promise<FeeState[]> {
  const addrs = mints.flatMap((m) => { const c = sharingConfigAddress(m); return [c, bondingCurveAddress(m), creatorVaultAddress(c), ammCreatorVaultAta(c), canonicalPoolAddress(m)]; });
  const a = await rpc.getAccounts(addrs);
  return mints.map((mint, i) => {
    const [config, curveAccount, vault, ammAta, pool] = a.slice(i * 5, i * 5 + 5);
    const curve = curveAccount?.owner === PUMP_PROGRAM_ID ? decodeBondingCurve(curveAccount.data) : null;
    const u64 = (x: Account | null, o: number) => (x && x.data.length >= o + 8 ? Buffer.from(x.data.buffer, x.data.byteOffset, x.data.length).readBigUInt64LE(o) : 0n);
    const isPool = pool?.owner === PUMP_AMM_PROGRAM_ID;
    const vaultFees = vault && vault.lamports > RENT_EXEMPT_WALLET ? BigInt(vault.lamports - RENT_EXEMPT_WALLET) : 0n;
    const poolFees = isPool ? u64(pool, POOL_CREATOR_FEES_OFFSET) : 0n;
    return { mint, pending: vaultFees + (curve?.unsweptCreatorFee ?? 0n) + u64(ammAta, 64) + poolFees, graduated: isPool, curve, config, curveAccount };
  });
}

// ---- building a payout ---------------------------------------------------------------------------------------------
const PAYOUT_INSTRUCTIONS: Record<string, string[]> = {
  [PUMP_PROGRAM_ID]: ['a5726700' + '79cef751', '20f6bf34' + '08c949ba'], // distribute_creator_fees, sweep_creator_fee
  [PUMP_AMM_PROGRAM_ID]: ['8b348655' + 'e4e56cf1', '20f6bf34' + '08c949ba'], // transfer_creator_fees_to_pump, sweep_creator_fee
};
/** Only Pump's own sweep, transfer and distribute instructions may ever be signed by the collector or offered to a user. */
export function payoutProblem(ixs: TransactionInstruction[], payer: string): string | null {
  for (const ix of ixs) {
    if (!PAYOUT_INSTRUCTIONS[ix.programId.toBase58()]?.includes(Buffer.from(ix.data).toString('hex'))) return 'Unexpected instruction.';
    if (ix.keys.some((k) => k.isSigner && k.pubkey.toBase58() !== payer)) return 'Unexpected signer.';
  }
  const last = ixs.at(-1);
  return last && Buffer.from(last.data).toString('hex') === PAYOUT_INSTRUCTIONS[PUMP_PROGRAM_ID][0] ? null : 'The payout does not end with a distribution.';
}
export async function buildPayout(d: Deps, mint: string, payer: string, shareholders: Shareholder[]) {
  const online = new (sdk().OnlinePumpSdk)(new Connection(d.env.rpcUrl!, 'confirmed'));
  const { instructions } = await online.buildDistributeCreatorFeesInstructions(new PublicKey(mint), { payer: new PublicKey(payer) });
  const bad = payoutProblem(instructions, payer);
  if (bad) throw new Error(`payout refused: ${bad}`);
  const { blockhash, lastValidBlockHeight } = await d.rpc.getLatestBlockhash();
  const tx = compile(payer, blockhash, instructions, { units: 300_000, microLamports: Math.min(d.env.priorityMicroLamports, 100_000) });
  const b64 = Buffer.from(tx.serialize()).toString('base64');
  const treasury = shareholders[0].address;
  const [payerBefore, treasuryBefore] = await d.rpc.getAccounts([payer, treasury]);
  const sim = await d.rpc.simulate(b64, [payer, treasury]);
  return { tx, b64, lastValidBlockHeight, simError: sim.err, charityGain: BigInt((sim.lamports[1] ?? 0) - (treasuryBefore?.lamports ?? 0)), payerCost: BigInt((payerBefore?.lamports ?? 0) - (sim.lamports[0] ?? 0)) };
}

/** Lets any visitor deliver waiting fees from their own wallet. Returns an unsigned transaction. */
export async function buildPublicPayout(d: Deps, mint: unknown, payer: unknown): Promise<CollectBuildResponse> {
  if (!isPubkey(mint) || !isWallet(payer)) throw new ApiError(400, 'bad_request', 'A coin address and a wallet are required.');
  const l = await d.db.launchGet('mint', mint);
  if (!l || l.state !== 'verified' || l.network !== d.env.network) throw new ApiError(404, 'not_found', 'That coin is not a verified WishTree launch.');
  const [s] = await readFeeStates(d.rpc, [mint]);
  if (!checkFeeSharing(mint, l.shareholders, s.config, s.curveAccount).ok) throw new ApiError(409, 'conflict', "This coin's fee configuration changed, so WishTree will not collect for it.");
  if (s.pending < d.env.minCollectLamports) throw new ApiError(409, 'nothing_to_collect', 'There is not enough waiting to be worth a transaction yet.');
  const p = await buildPayout(d, mint, payer, l.shareholders);
  if (p.simError || p.charityGain <= 0n) throw new ApiError(502, 'network_rejected', 'Solana refused a dry run of the payout. Nothing was charged.');
  return { transaction: p.b64, mint, pending: amount(s.pending), lastValidBlockHeight: p.lastValidBlockHeight };
}

// ---- scheduled collection ----------------------------------------------------------------------------------------------
export function collectorKey(secret: string | null): Keypair | null {
  if (!secret) return null;
  try { const raw = secret.trim().startsWith('[') ? Uint8Array.from(JSON.parse(secret)) : base58Decode(secret.trim()); return raw?.length === 64 ? Keypair.fromSecretKey(raw) : null; } catch { return null; }
}
/** The collector wallet only pays gas. If it holds more than this, someone is using it for something else: stop. */
export const COLLECTOR_MAX_BALANCE = 500_000_000;

export interface CollectReport { status: 'ok' | 'disabled' | 'no_key' | 'bad_wallet' | 'too_much_balance' | 'low_balance'; sent: { mint: string; signature: string }[]; skipped: number; errors: { mint: string; error: string }[] }
export async function collectDue(d: Deps, maxTokens = 25): Promise<CollectReport> {
  const rep: CollectReport = { status: 'ok', sent: [], skipped: 0, errors: [] };
  // Waiting amounts are refreshed even when automatic collection is off, so the dashboard stays current.
  const due = await d.db.tokensDue('pending', maxTokens);
  const states = due.length ? await readFeeStates(d.rpc, due.map((t) => t.mint)) : [];
  await d.db.tokensUpdate(states.map((s) => ({ mint: s.mint, pending: s.pending.toString() })));
  if (!d.env.collectionEnabled) return { ...rep, status: 'disabled' };
  const key = collectorKey(d.env.collectorSecret);
  if (!key) return { ...rep, status: 'no_key' };
  const me = key.publicKey.toBase58();
  if (me === d.env.treasury || me === d.env.operations) return { ...rep, status: 'bad_wallet' };
  const [wallet] = await d.rpc.getAccounts([me]);
  if ((wallet?.lamports ?? 0) > COLLECTOR_MAX_BALANCE) return { ...rep, status: 'too_much_balance' };
  if ((wallet?.lamports ?? 0) < 3_000_000) return { ...rep, status: 'low_balance' };
  for (const [i, s] of states.entries()) {
    const t = due[i];
    if (t.fee_status !== 'verified' || s.pending < d.env.minCollectLamports || !checkFeeSharing(t.mint, t.shareholders, s.config, s.curveAccount).ok) { rep.skipped++; continue; }
    const id = await d.db.collectionOpen(t.mint, s.pending.toString());
    if (!id) { rep.skipped++; continue; } // one is already in flight
    try {
      const p = await buildPayout(d, t.mint, me, t.shareholders);
      // Only send when a dry run shows charity gaining far more than the gas spent.
      if (p.simError || p.charityGain < p.payerCost * 10n || p.payerCost > 5_000_000n) { await d.db.collectionMove(id, 'open', 'failed', { note: `dry run refused: ${JSON.stringify(p.simError)} gain ${p.charityGain} cost ${p.payerCost}`.slice(0, 200) }); rep.skipped++; continue; }
      p.tx.sign([key]);
      const signature = base58Encode(p.tx.signatures[0]);
      await d.db.collectionMove(id, 'open', 'sent', { signature, height: p.lastValidBlockHeight }); // recorded before sending
      try { await d.rpc.send(Buffer.from(p.tx.serialize()).toString('base64')); rep.sent.push({ mint: t.mint, signature }); } catch (e) {
        if (e instanceof RpcFailure && e.definite) await d.db.collectionMove(id, 'sent', 'failed', { note: e.message.slice(0, 200) });
        rep.errors.push({ mint: t.mint, error: (e as Error).message.slice(0, 120) });
      }
    } catch (e) { await d.db.collectionMove(id, 'open', 'failed', { note: String((e as Error).message).slice(0, 200) }); rep.errors.push({ mint: t.mint, error: String((e as Error).message).slice(0, 120) }); }
  }
  return rep;
}
/** Closes our own attempts. Money is never booked here; only scanTreasury() books it. */
export async function settleCollections(d: Deps): Promise<number> {
  let n = 0; let height: number | null = null;
  for (const c of await d.db.collectionsActive()) {
    if (c.state === 'open') { if (c.age_seconds > 600) { await d.db.collectionMove(c.id, 'open', 'expired', { note: 'abandoned before sending' }); n++; } continue; }
    const st = await d.rpc.getSignatureStatus(c.signature!);
    if (st?.confirmationStatus === 'finalized') { await d.db.collectionMove(c.id, 'sent', st.err ? 'failed' : 'finalized', { note: st.err ? JSON.stringify(st.err).slice(0, 200) : undefined }); n++; } 
    else if (!st && (height ??= await d.rpc.getBlockHeight('finalized')) > (c.last_valid_block_height ?? 0) + 20) { await d.db.collectionMove(c.id, 'sent', 'expired', { note: 'never landed' }); n++; }
  }
  return n;
}

// ---- the ledger --------------------------------------------------------------------------------------------------------
/** Pure: turns one finalized transaction into treasury accounting. Throws if the numbers do not reconcile. */
export function readTreasuryTx(signature: string, r: ChainTx, treasury: string): { signature: string; slot: number; blockTime: number | null; delta: string; payouts: PayoutRow[] } {
  if (!r.meta || r.meta.err) throw new Error('transaction failed or has no metadata');
  const tx = VersionedTransaction.deserialize(Buffer.from(r.transaction[0], 'base64'));
  if (base58Encode(tx.signatures[0]) !== signature) throw new Error('signature mismatch');
  const keys = [...tx.message.staticAccountKeys.map((k) => k.toBase58()), ...(r.meta.loadedAddresses?.writable ?? []), ...(r.meta.loadedAddresses?.readonly ?? [])];
  const at = keys.indexOf(treasury);
  const delta = at < 0 ? 0n : BigInt(r.meta.postBalances[at]) - BigInt(r.meta.preBalances[at]);
  const payouts: PayoutRow[] = []; let ordinal = 0;
  for (const group of r.meta.innerInstructions ?? []) for (const ix of group.instructions) {
    // Genuine only if Pump called itself with its event authority, a signer no other program can produce.
    if (keys[ix.programIdIndex] !== PUMP_PROGRAM_ID || ix.accounts.length !== 1 || keys[ix.accounts[0]] !== PUMP_EVENT_AUTHORITY) continue;
    const ev = decodeDistributeEvent(base58Decode(ix.data) ?? new Uint8Array());
    if (!ev || ev.distributed === 0n || ev.sharingConfig !== sharingConfigAddress(ev.mint)) continue;
    if (ev.quoteMint !== SYSTEM_PROGRAM_ID && ev.quoteMint !== WSOL_MINT) continue;
    const mine = ev.shareholders.findIndex((s) => s.address === treasury);
    if (mine < 0) continue;
    // Our coins list treasury first, operations last and, for community coins, the creator between them.
    const paid = splitPayout(ev.distributed, ev.shareholders); const n = paid.length;
    payouts.push({ ordinal: ordinal++, mint: ev.mint, total: ev.distributed.toString(), charity: paid[mine].toString(),
      creator: (mine === 0 && n === 3 ? paid[1] : 0n).toString(), operations: (mine === 0 && (n === 2 || n === 3) ? paid[n - 1] : 0n).toString() });
  }
  const booked = payouts.reduce((a, p) => a + BigInt(p.charity), 0n);
  if (booked > 0n && delta < booked) throw new Error(`treasury gained ${delta}, payout events claim ${booked}`);
  return { signature, slot: r.slot, blockTime: r.blockTime, delta: delta.toString(), payouts };
}

/** Walks the treasury's finalized history into a queue, then books each transaction once. Resumes where it stopped. */
export async function scanTreasury(d: Deps, o: { pages?: number; batch?: number; pageSize?: number; deadline?: number } = {}): Promise<{ queued: number; booked: number; failed: number }> {
  const treasury = d.env.treasury!; const size = o.pageSize ?? 1000; const out = { queued: 0, booked: 0, failed: 0 };
  const inTime = () => !o.deadline || clockOf(d) < o.deadline;
  const key = await d.db.kvGet<string>('scan_treasury');
  if (key && key !== treasury) throw new Error('The treasury address changed. Follow "Changing the treasury" in docs/OPERATIONS.md before scanning.');
  if (!key) await d.db.kvSet('scan_treasury', treasury);
  let cur: ScanCursor = (await d.db.kvGet<ScanCursor>('scan')) ?? { newestDone: null, window: null };
  for (let p = 0; p < (o.pages ?? 5) && inTime(); p++) {
    const w = cur.window;
    const sigs = await d.rpc.getSignatures(treasury, { limit: size, before: w?.before, until: (w ? w.until : cur.newestDone) ?? undefined });
    const top = w?.top ?? sigs[0]?.signature;
    if (!top) break;
    const done = sigs.length < size;
    cur = done ? { newestDone: top, window: null } : { newestDone: cur.newestDone, window: { top, before: sigs[sigs.length - 1].signature, until: w ? w.until : cur.newestDone } };
    out.queued += await d.db.queueAdd(sigs.map((s) => ({ signature: s.signature, slot: s.slot, blockTime: s.blockTime, failed: !!s.err })), cur);
    if (done) break;
  }
  for (const sig of await d.db.queueNext(o.batch ?? 100)) {
    if (!inTime()) break;
    try {
      const r = await d.rpc.getTransaction(sig, 'finalized');
      if (!r) throw new Error('not available from the RPC node yet');
      if (await d.db.recordTx(readTreasuryTx(sig, r, treasury))) out.booked++;
    } catch (e) { out.failed++; await d.db.queueFail(sig, (e as Error).message); }
  }
  const [t] = await d.rpc.getAccounts([treasury], 'finalized');
  await d.db.kvSet('treasury_balance', { lamports: String(t?.lamports ?? 0) });
  return out;
}
const clockOf = (d: Deps) => (d.now ?? Date.now)();

/** Re-proves the fee split of verified tokens. Pump.fun itself can still reassign a coin through a community takeover. */
export async function recheckFeeSharing(d: Deps, limit = 100): Promise<{ checked: number; changed: string[] }> {
  const due = await d.db.tokensDue('fees', limit);
  if (!due.length) return { checked: 0, changed: [] };
  const a = await d.rpc.getAccounts(due.flatMap((t) => [sharingConfigAddress(t.mint), bondingCurveAddress(t.mint)]), 'finalized');
  const rows = due.map((t, i) => { const proof = checkFeeSharing(t.mint, t.shareholders, a[i * 2], a[i * 2 + 1]); return { mint: t.mint, fee_status: proof.ok ? ('verified' as const) : ('changed' as const), fee_proof: proof }; });
  await d.db.tokensUpdate(rows);
  const changed = rows.filter((r, i) => r.fee_status === 'changed' && due[i].fee_status === 'verified').map((r) => r.mint);
  if (changed.length) { console.error('[fee-sharing] CHANGED', changed.join()); await d.db.audit('server', 'fee_sharing:changed', { mints: changed }); }
  return { checked: rows.length, changed };
}
