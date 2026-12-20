// Recording donations. An administrator names a transaction; the amount and destination come from the chain.
import { isPubkey, isSignature, cleanText, cleanUrl } from '../shared/input.js';
import { ApiError } from './errors.js';
import { donationView } from './views.js';
import { readTreasuryTx } from './fees.js';
import type { Deps } from './launch.js';
import { VersionedTransaction } from '@solana/web3.js';

export async function addDonation(d: Deps, b: { signature?: unknown; destination?: unknown; charity?: unknown }) {
  const charity = cleanText(b.charity, 80);
  if (!isSignature(b.signature) || !isPubkey(b.destination) || charity.length < 2) throw new ApiError(400, 'bad_request', 'A transaction signature, destination address and charity name are required.');
  if (b.destination === d.env.treasury || b.destination === d.env.operations) throw new ApiError(400, 'bad_request', 'That destination belongs to WishTree, so it is not a donation.');
  const r = await d.rpc.getTransaction(b.signature, 'finalized');
  if (!r?.meta || r.meta.err) throw new ApiError(404, 'not_found', 'That transaction is not finalized on Solana.');
  const move = readTreasuryTx(b.signature, r, d.env.treasury!);
  const tx = VersionedTransaction.deserialize(Buffer.from(r.transaction[0], 'base64'));
  const keys = [...tx.message.staticAccountKeys.map((k) => k.toBase58()), ...(r.meta.loadedAddresses?.writable ?? []), ...(r.meta.loadedAddresses?.readonly ?? [])];
  const at = keys.indexOf(b.destination);
  const received = at < 0 ? 0n : BigInt(r.meta.postBalances[at]) - BigInt(r.meta.preBalances[at]);
  const sent = -BigInt(move.delta);
  if (sent <= 0n || received <= 0n) throw new ApiError(400, 'bad_request', 'That transaction did not move SOL from the treasury to that address.');
  await d.db.recordTx(move);
  const row = await d.db.donationAdd(b.signature, b.destination, (received < sent ? received : sent).toString(), charity);
  if (!row) throw new ApiError(409, 'conflict', 'That donation is already recorded.');
  return donationView(row, d.env.network);
}
export async function addReceipt(d: Deps, b: { signature?: unknown; reference?: unknown; url?: unknown; receivedAt?: unknown }) {
  const reference = cleanText(b.reference, 120); const url = cleanUrl(b.url); const at = typeof b.receivedAt === 'string' ? Date.parse(b.receivedAt) : NaN;
  if (!isSignature(b.signature) || reference.length < 3 || url === null || !Number.isFinite(at) || at > (d.now ?? Date.now)() + 86_400_000) throw new ApiError(400, 'bad_request', 'A signature, receipt reference and received date are required.');
  const row = await d.db.donationReceipt(b.signature, reference, url || null, new Date(at).toISOString());
  if (!row) throw new ApiError(409, 'conflict', 'No recorded donation without a receipt matches that transaction.');
  return donationView(row, d.env.network);
}
