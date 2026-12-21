// Automatic delivery of creator fees to the two charities (direct mode).
//
// Every WishTree coin's fee split is locked on-chain to two Pump donation escrows, one per charity. Moving money
// along takes two permissionless Pump instructions that anyone may send:
//   1. distribute_creator_fees  – Pump pays the coin's waiting creator fees 50/50 into the two escrows;
//   2. crank_donation_fee_pda   – Pump forwards an escrow's balance into donate.gg's relay for that charity.
// The keeper key only pays network fees. Destinations are fixed by the coin's locked configuration, so a stolen key
// can waste a little SOL on fees but can never redirect a donation.
//
// Accounting is read from chain state, never from our own calls: each escrow keeps an on-chain running total of
// everything it has forwarded (`total_donated`), and its balance above rent is what is still waiting.
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { base58Encode, bytesEqual } from '../shared/encoding.js';
import { DONATIONS, DONATION_NAMES, DONATION_RELAY_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT, ata, checkFeeSharing, decodeDonationEscrow, donationEscrowAddress, escrowWaiting, expectedCrank, PUMP_FEE_PROGRAM_ID } from '../shared/pump.js';
import { collectorKey, COLLECTOR_MAX_BALANCE, buildPayout, readFeeStates } from './fees.js';
import type { Deps } from './launch.js';
import { compile, sdk } from './pump.js';
import { RpcFailure, type Account, type Rpc } from './rpc.js';

/** Do not forward less than this from one escrow: the network fee would be a noticeable share of it. */
export const MIN_FORWARD_LAMPORTS = 1_000_000n;
/** Most a forward may cost the keeper (network fee plus any one-time rent donate.gg's relay needs). */
export const MAX_FORWARD_COST = 6_000_000n;

export interface EscrowState { charity: string; escrow: string; donated: bigint; waiting: bigint; exists: boolean }
export const escrowJson = (e: EscrowState[]) => e.map((x) => ({ charity: x.charity, escrow: x.escrow, donated: x.donated.toString(), waiting: x.waiting.toString() }));

export async function readEscrows(rpc: Rpc, mints: string[]): Promise<EscrowState[][]> {
  const addrs = mints.flatMap((m) => DONATIONS.flatMap(({ config }) => { const e = donationEscrowAddress(m, config); return [e, ata(e, WSOL_MINT, TOKEN_PROGRAM_ID)]; }));
  const a = addrs.length ? await rpc.getAccounts(addrs) : [];
  return mints.map((mint, i) => DONATIONS.map(({ config }, j) => {
    const [acct, wsol] = a.slice((i * DONATIONS.length + j) * 2, (i * DONATIONS.length + j) * 2 + 2);
    const decoded = acct?.owner === PUMP_FEE_PROGRAM_ID ? decodeDonationEscrow(acct.data) : null;
    const ok = !!decoded && decoded.mint === mint && decoded.config === config;
    return { charity: DONATION_NAMES[j], escrow: donationEscrowAddress(mint, config), exists: ok, donated: ok ? decoded!.totalDonated : 0n, waiting: ok ? escrowWaiting(acct, wsol?.owner === TOKEN_PROGRAM_ID ? wsol : null) : 0n };
  }));
}

/** The SDK's forward instruction must match our own byte-for-byte reconstruction, or nothing is signed. */
export async function forwardInstructions(mint: string, payer: string, which: number[]): Promise<TransactionInstruction[]> {
  const out: TransactionInstruction[] = [];
  for (const j of which) {
    const { config } = DONATIONS[j];
    const ix = await sdk().PUMP_SDK.crankDonationFeePda({ payer: new PublicKey(payer), mint: new PublicKey(mint), configId: new PublicKey(config), donationRelayProgramId: new PublicKey(DONATION_RELAY_PROGRAM_ID) });
    const want = expectedCrank(mint, config, payer);
    const keys = ix.keys.map((k) => k.pubkey.toBase58());
    if (ix.programId.toBase58() !== want.program || keys.length !== want.accounts.length || keys.some((k, n) => k !== want.accounts[n]) || !bytesEqual(ix.data, want.data)) throw new Error('forward instruction does not match the expected one');
    if (ix.keys.some((k) => k.isSigner && k.pubkey.toBase58() !== payer)) throw new Error('forward instruction asks for an unexpected signer');
    out.push(ix);
  }
  return out;
}

async function landed(d: Deps, sig: string, deadline: number): Promise<boolean> {
  while ((d.now ?? Date.now)() < deadline) {
    const s = await d.rpc.getSignatureStatus(sig).catch(() => null);
    if (s?.err) return false;
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

export interface DonateReport {
  status: 'ok' | 'disabled' | 'no_key' | 'too_much_balance' | 'low_balance';
  refreshed: number; payouts: { mint: string; signature: string }[]; forwards: { mint: string; signature: string; charities: string[] }[];
  skipped: number; errors: { mint: string; error: string }[];
}

export async function donateDue(d: Deps, o: { maxTokens?: number; deadline?: number } = {}): Promise<DonateReport> {
  const deadline = o.deadline ?? (d.now ?? Date.now)() + 45_000;
  const rep: DonateReport = { status: 'ok', refreshed: 0, payouts: [], forwards: [], skipped: 0, errors: [] };
  const due = await d.db.tokensDue('pending', o.maxTokens ?? 25);
  if (!due.length) return d.env.collectionEnabled ? rep : { ...rep, status: 'disabled' };
  const mints = due.map((t) => t.mint);
  const [fees, escrows] = await Promise.all([readFeeStates(d.rpc, mints), readEscrows(d.rpc, mints)]);
  // Dashboard numbers are refreshed even when automatic delivery is off.
  await d.db.tokensUpdate(fees.map((f, i) => ({ mint: f.mint, pending: f.pending.toString(), escrow: escrowJson(escrows[i]) })));
  rep.refreshed = fees.length;
  if (!d.env.collectionEnabled) return { ...rep, status: 'disabled' };
  const key = collectorKey(d.env.collectorSecret);
  if (!key) return { ...rep, status: 'no_key' };
  const me = key.publicKey.toBase58();
  const [wallet] = await d.rpc.getAccounts([me]);
  if ((wallet?.lamports ?? 0) > COLLECTOR_MAX_BALANCE) return { ...rep, status: 'too_much_balance' };
  if ((wallet?.lamports ?? 0) < 10_000_000) return { ...rep, status: 'low_balance' };

  for (const [i, t] of due.entries()) {
    if ((d.now ?? Date.now)() > deadline - 5_000) break;
    const f = fees[i]; const esc = escrows[i];
    if (t.fee_status !== 'verified' || !checkFeeSharing(t.mint, t.shareholders, f.config, f.curveAccount).ok || esc.some((e) => !e.exists)) { rep.skipped++; continue; }
    try {
      // 1. Pay waiting creator fees into the two escrows.
      if (f.pending >= d.env.minCollectLamports) {
        const p = await buildPayout(d, t.mint, me, t.shareholders);
        if (p.simError || p.charityGain <= 0n || p.payerCost > 5_000_000n || p.charityGain < p.payerCost * 10n) { rep.skipped++; }
        else {
          p.tx.sign([key]); const sig = base58Encode(p.tx.signatures[0]);
          await d.rpc.send(Buffer.from(p.tx.serialize()).toString('base64'));
          rep.payouts.push({ mint: t.mint, signature: sig });
          if (await landed(d, sig, Math.min(deadline - 3_000, (d.now ?? Date.now)() + 25_000))) {
            [esc[0].waiting, esc[1].waiting] = (await readEscrows(d.rpc, [t.mint]))[0].map((e) => e.waiting) as [bigint, bigint];
          }
        }
      }
      // 2. Forward each escrow holding enough to donate.gg.
      const which = esc.map((e, j) => (e.waiting >= MIN_FORWARD_LAMPORTS ? j : -1)).filter((j) => j >= 0);
      if (!which.length) continue;
      const ixs = await forwardInstructions(t.mint, me, which);
      const { blockhash } = await d.rpc.getLatestBlockhash();
      const tx = compile(me, blockhash, ixs, { units: 200_000 * which.length, microLamports: Math.min(d.env.priorityMicroLamports, 100_000) });
      const b64 = Buffer.from(tx.serialize()).toString('base64');
      const watch = [me, ...which.map((j) => esc[j].escrow)];
      const before = await d.rpc.getAccounts(watch);
      const sim = await d.rpc.simulate(b64, watch);
      const cost = BigInt((before[0]?.lamports ?? 0) - (sim.lamports[0] ?? 0));
      if (sim.err || cost > MAX_FORWARD_COST * BigInt(which.length)) { rep.skipped++; rep.errors.push({ mint: t.mint, error: `forward dry run refused: ${JSON.stringify(sim.err)} cost ${cost}`.slice(0, 160) }); continue; }
      tx.sign([key]); const sig = base58Encode(tx.signatures[0]);
      await d.rpc.send(Buffer.from(tx.serialize()).toString('base64'));
      rep.forwards.push({ mint: t.mint, signature: sig, charities: which.map((j) => DONATION_NAMES[j]) });
    } catch (e) {
      rep.errors.push({ mint: t.mint, error: (e instanceof RpcFailure ? 'rpc: ' : '') + String((e as Error).message).slice(0, 140) });
    }
  }
  return rep;
}
export type { Account };
