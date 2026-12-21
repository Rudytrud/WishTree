// The launch state machine.
//
//   prepared -> built -> submitted -> confirmed -> verified
//                 ^          |            |
//                 +-- expired/rebuild ----+   (only after the chain proves nothing landed)
//
// Coin creation, fee-sharing setup and the locked treasury allocation are ONE atomic transaction, so a launch
// either exists with its final split or does not exist at all. Every change of state is a compare-and-set in
// the database, and "verified" is only ever written after re-reading finalized chain state.
import { createHash, createPublicKey, randomBytes, verify as edVerify } from 'node:crypto';
import { VersionedTransaction } from '@solana/web3.js';
import { base58Encode } from '../shared/encoding.js';
import { sameShareholders, shareholdersFor, type LaunchKind } from '../shared/fees.js';
import { isWallet, sanitizeToken } from '../shared/input.js';
import { checkDevBuyTransaction, devBuyLamportsOf, MAX_DEV_BUY_LAMPORTS, donationShares, MAX_LAUNCH_COST_LAMPORTS, MAX_TRANSACTION_BYTES, TOKEN_2022_PROGRAM_ID, bondingCurveAddress, checkFeeSharing, checkLaunchTransaction, sharingConfigAddress, type FeeSharingProof, type LaunchSpec } from '../shared/pump.js';
import type { BuildResponse, FeeLine, FeeSharingView, LaunchProgress, NextAction, PrepareRequest, PrepareResponse } from '../shared/api-types.js';
import { amount } from './format.js';
import { ApiError } from './errors.js';
import { DbError, type Db, type Launch } from './db.js';
import type { Env } from './env.js';
import { RENT_EXEMPT_WALLET } from './readiness.js';
import { RpcFailure, type Rpc } from './rpc.js';
import { compile, devBuyInstructions, launchInstructions, launchTable } from './pump.js';
import { cleanPng } from './png.js';

export interface Deps { env: Env; db: Db; rpc: Rpc; now?: () => number }
export const PREPARE_TTL_MS = 60 * 60_000;
const EXPIRY_MARGIN_BLOCKS = 20; // extra finalized blocks before a missing transaction counts as dead
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const clock = (d: Deps) => (d.now ?? Date.now)();

export const specOf = (l: Launch, lookupTable: string, mint = l.mint!): LaunchSpec => ({ direct: sameShareholders(l.shareholders, donationShares(mint)), wallet: l.creator_wallet, mint, name: l.name, ticker: l.ticker, metadataUri: l.metadata_uri, shareholders: l.shareholders, lookupTable });
export const pumpUrl = (mint: string) => `https://pump.fun/coin/${mint}`;

// ---- prepare ------------------------------------------------------------------------------------------------
export async function prepare(d: Deps, body: Partial<PrepareRequest>, isAdmin: boolean): Promise<PrepareResponse> {
  const kind: LaunchKind = body.kind === 'official' ? 'official' : 'community';
  if (kind === 'official' && !isAdmin) throw new ApiError(401, 'unauthorized', 'Only WishTree can launch the official token.');
  const { token, errors } = sanitizeToken(body.token, { official: kind === 'official' });
  if (!isWallet(body.wallet)) errors.wallet = 'Connect a Solana wallet first.';
  else if (body.wallet === d.env.treasury || body.wallet === d.env.operations) errors.wallet = 'This wallet already receives a share of the fees. Launch from a different wallet.';
  const png = cleanPng(body.image);
  if (!png) errors.image = 'Use a PNG image between 64 and 2048 pixels, up to 1 MB.';
  if (Object.keys(errors).length) throw new ApiError(400, 'invalid_input', 'Some details need fixing.', { fields: errors });

  const direct = d.env.direct;
  if (direct && (!isWallet(body.mint) || body.mint === body.wallet)) throw new ApiError(400, 'bad_request', 'A fresh mint is required.');
  const shareholders = direct ? donationShares(body.mint!) : shareholdersFor(kind, { treasury: d.env.treasury!, operations: d.env.operations!, creator: body.wallet! });
  const launchId = randomBytes(24).toString('base64url'); // bearer secret; only its hash is stored
  const assetId = randomBytes(16).toString('base64url'); // public, reveals nothing about launchId
  const imageUrl = `${d.env.siteUrl}/api/asset/${assetId}.png`;
  const metadataUri = `${d.env.siteUrl}/api/asset/${assetId}.json`;
  const metadata = { name: token.name, symbol: token.ticker, description: token.description, image: imageUrl, showName: true, createdOn: d.env.siteUrl, ...(token.website ? { website: token.website } : {}), ...(token.x ? { twitter: token.x } : {}), ...(token.telegram ? { telegram: token.telegram } : {}) };
  await d.db.assetPut(`${assetId}.png`, 'image/png', png!);
  await d.db.assetPut(`${assetId}.json`, 'application/json', new TextEncoder().encode(JSON.stringify(metadata)));
  const expiresAt = new Date(clock(d) + PREPARE_TTL_MS).toISOString();
  await d.db.launchInsert({ launch_hash: sha256(launchId), kind, network: d.env.network, creator_wallet: body.wallet, name: token.name, ticker: token.ticker, description: token.description, website: token.website ?? null, x: token.x ?? null, telegram: token.telegram ?? null, image_url: imageUrl, metadata_uri: metadataUri, shareholders, expires_at: expiresAt });
  return { launchId, token, metadataUri, imageUrl, expiresAt, shareholders };
}

export async function findLaunch(d: Deps, launchId: unknown): Promise<Launch> {
  if (typeof launchId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(launchId)) throw new ApiError(400, 'bad_request', 'Missing launch id.');
  const l = await d.db.launchGet('hash', sha256(launchId));
  if (!l || l.network !== d.env.network) throw new ApiError(404, 'not_found', 'Launch not found. Start again.');
  return l;
}

// ---- build ----------------------------------------------------------------------------------------------------
export async function build(d: Deps, launchId: unknown, mint: unknown, devBuy?: unknown): Promise<BuildResponse> {
  let l = await findLaunch(d, launchId);
  if (!isWallet(mint)) throw new ApiError(400, 'bad_request', 'Invalid coin address.');
  const buyLamports = devBuy === undefined || devBuy === null || devBuy === '' || devBuy === '0' ? 0n : typeof devBuy === 'string' && /^[0-9]{1,12}$/.test(devBuy) ? BigInt(devBuy) : -1n;
  if (buyLamports < 0n || buyLamports > MAX_DEV_BUY_LAMPORTS || (buyLamports > 0n && buyLamports < 1_000_000n)) throw new ApiError(400, 'invalid_input', 'The dev buy must be between 0.001 and 5 SOL.', { fields: { devBuy: 'Use 0.001 to 5 SOL, or leave it empty.' } });
  if (l.state !== 'prepared') l = await advance(d, l); // learn the truth from the chain before replacing anything
  if (!['prepared', 'built', 'expired'].includes(l.state)) throw new ApiError(409, 'already_submitted', 'This launch was already signed. Check its progress instead.');
  if (!l.first_submitted_at && Date.parse(l.expires_at) < clock(d)) throw new ApiError(410, 'launch_expired', 'This launch expired. Start again.');
  // Fee wallets may not drift between prepare and build.
  if (l.network !== d.env.network) throw new ApiError(409, 'conflict', 'Wrong network.');
  const now = d.env.direct ? donationShares(mint) : shareholdersFor(l.kind, { treasury: d.env.treasury!, operations: d.env.operations!, creator: l.creator_wallet });
  if (JSON.stringify(now) !== JSON.stringify(l.shareholders.map(({ address, shareBps }) => ({ address, shareBps })))) throw new ApiError(410, 'launch_expired', 'The fee wallets were updated. Start again.');
  // After a first submission the coin address is locked: the same address can never be created twice on-chain,
  // so even an old transaction that lands late cannot turn into a second coin.
  if (l.first_submitted_at && l.mint !== mint && l.state !== 'expired') throw new ApiError(409, 'mint_locked', 'Use the same coin address as before.');
  if (l.mint !== mint && (await d.db.launchGet('mint', mint))) throw new ApiError(409, 'mint_taken', 'That coin address is already in use.');

  const spec = specOf(l, d.env.lookupTable!, mint);
  const { blockhash, lastValidBlockHeight } = await d.rpc.getLatestBlockhash();
  const tx = compile(l.creator_wallet, blockhash, await launchInstructions(spec), { units: d.env.computeUnitLimit, microLamports: d.env.priorityMicroLamports, table: launchTable(d.env.lookupTable!) });
  const refused = checkLaunchTransaction(tx, spec);
  if (refused) { console.error('[build] self-check failed:', refused); throw new ApiError(500, 'internal', 'The launch could not be built safely, so nothing was offered for signing.'); }
  const raw = tx.serialize();
  if (raw.length > MAX_TRANSACTION_BYTES) throw new ApiError(400, 'invalid_input', 'The name or links are too long for one transaction.', { fields: { name: 'Use a shorter name.' } });

  const b64 = Buffer.from(raw).toString('base64');
  const [pre, existing] = await d.rpc.getAccounts([l.creator_wallet, mint]);
  if (existing) throw new ApiError(409, 'mint_taken', 'That coin address already exists on Solana.');
  const balance = pre?.lamports ?? 0;
  const sim = await d.rpc.simulate(b64, [l.creator_wallet]);
  const networkFee = 10_000; const priorityFee = Math.ceil((d.env.priorityMicroLamports * d.env.computeUnitLimit) / 1e6);
  if (sim.err || sim.lamports[0] == null) {
    if (balance < 15_000_000 || /insufficient (lamports|funds)|InsufficientFunds|AccountNotFound/i.test(JSON.stringify(sim.err) + sim.logs.join(' '))) throw new ApiError(402, 'insufficient_funds', 'Your wallet needs about 0.02 SOL to cover the launch.');
    console.error('[build] simulation', JSON.stringify(sim.err), sim.logs.slice(-5).join(' | '));
    throw new ApiError(502, 'network_rejected', 'Solana refused a dry run of this launch. Nothing was charged. Try again.');
  }
  // Simulated balances already have the network and priority fee taken out; what remains is deposits.
  const deposits = Math.max(0, balance - sim.lamports[0] - networkFee - priorityFee);
  const total = deposits + networkFee + priorityFee;
  if (total > MAX_LAUNCH_COST_LAMPORTS) throw new ApiError(502, 'cost_too_high', 'The launch would cost more than expected, so it was stopped. Nothing was charged.');
  if (balance - total < RENT_EXEMPT_WALLET) throw new ApiError(402, 'insufficient_funds', 'Add a little more SOL: your wallet must keep about 0.001 SOL after the launch.');
  // The dev buy pays the buy itself, Pump's trading fee (inside the amount), a token account deposit and a network fee.
  const DEV_BUY_OVERHEAD = 2_200_000;
  if (buyLamports > 0n && BigInt(balance - total) < buyLamports + BigInt(DEV_BUY_OVERHEAD + RENT_EXEMPT_WALLET)) throw new ApiError(402, 'insufficient_funds', `Your wallet needs about ${((total + Number(buyLamports) + DEV_BUY_OVERHEAD + RENT_EXEMPT_WALLET) / 1e9).toFixed(3)} SOL for the launch and the dev buy.`);
  let devBuyView: BuildResponse['devBuy'] = null;
  if (buyLamports > 0n) {
    const { ixs, minTokens } = await devBuyInstructions(d.env.rpcUrl!, l.creator_wallet, mint, buyLamports);
    const buyTx = compile(l.creator_wallet, blockhash, ixs, { units: 250_000, microLamports: d.env.priorityMicroLamports });
    const bad = checkDevBuyTransaction(buyTx, { wallet: l.creator_wallet, mint, lamports: buyLamports });
    if (bad) { console.error('[build] dev buy self-check failed:', bad); throw new ApiError(500, 'internal', 'The dev buy could not be built safely. Try without it.'); }
    devBuyView = { transaction: Buffer.from(buyTx.serialize()).toString('base64'), amount: amount(buyLamports), minTokens: minTokens.toString() };
  }

  const moved = await d.db.launchMove(l.id, ['prepared', 'built', 'expired'], { state: 'built', mint, message_hash: sha256(tx.message.serialize()), last_valid_block_height: lastValidBlockHeight, signature: null, signed_tx: null, fail_reason: null })
    .catch((e) => { if (e instanceof DbError && e.code === '23505') throw new ApiError(409, 'mint_taken', 'That coin address is already in use.'); throw e; });
  if (!moved) throw new ApiError(409, 'conflict', 'This launch changed while it was being built. Check its progress.');
  const fees: FeeLine[] = [
    { label: 'Solana network fee', amount: amount(networkFee), note: 'Two signatures: your wallet and the new coin address.' },
    ...(priorityFee ? [{ label: 'Priority fee', amount: amount(priorityFee), note: 'Helps the transaction land when Solana is busy.' }] : []),
    { label: 'Account deposits', amount: amount(deposits), note: 'Measured with a dry run. Pays for the coin, its bonding curve and its fee-sharing record on Solana.' },
    { label: 'WishTree fee', amount: amount(0), note: 'WishTree charges nothing to launch and adds no trading tax.' },
  ];
  return { transaction: b64, mint, lookupTable: d.env.lookupTable!, shareholders: l.shareholders, fees, total: amount(total), lastValidBlockHeight, devBuy: devBuyView };
}

// ---- dev buy ---------------------------------------------------------------------------------------------------
/** Relays the creator's signed dev buy once the coin exists. It can only buy this coin for the creator's own wallet. */
export async function sendDevBuy(d: Deps, launchId: unknown, transaction: unknown): Promise<{ signature: string }> {
  const l = await findLaunch(d, launchId);
  if (!['confirmed', 'verified'].includes(l.state) || !l.mint) throw new ApiError(409, 'conflict', 'The coin is not live yet.');
  if (typeof transaction !== 'string' || transaction.length > 1700) throw new ApiError(400, 'bad_request', 'Missing transaction.');
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(transaction, 'base64')); } catch { throw new ApiError(400, 'transaction_rejected', 'The transaction could not be read.'); }
  const lamports = devBuyLamportsOf(tx);
  const bad = lamports === null ? 'Not a dev buy.' : checkDevBuyTransaction(tx, { wallet: l.creator_wallet, mint: l.mint, lamports, walletGuards: true });
  if (bad) throw new ApiError(400, 'transaction_rejected', bad);
  if (!signaturesValid(tx)) throw new ApiError(400, 'bad_signature', 'The dev buy is not signed by the creator wallet.');
  try { await d.rpc.send(Buffer.from(tx.serialize()).toString('base64')); }
  catch (e) { throw new ApiError(502, 'network_rejected', `Solana did not accept the dev buy: ${(e as Error).message.slice(0, 160)}. Nothing was spent.`); }
  return { signature: base58Encode(tx.signatures[0]) };
}

// ---- submit ---------------------------------------------------------------------------------------------------
export function signaturesValid(tx: VersionedTransaction): boolean {
  const msg = Buffer.from(tx.message.serialize());
  const n = tx.message.header.numRequiredSignatures;
  if (tx.signatures.length !== n) return false;
  return tx.signatures.every((sig, i) => {
    try { return edVerify(null, msg, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(tx.message.staticAccountKeys[i].toBytes()).toString('base64url') }, format: 'jwk' }), Buffer.from(sig)); } catch { return false; }
  });
}

export async function submit(d: Deps, launchId: unknown, transaction: unknown): Promise<LaunchProgress> {
  const l = await findLaunch(d, launchId);
  if (typeof transaction !== 'string' || transaction.length > 1700) throw new ApiError(400, 'bad_request', 'Missing transaction.');
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(transaction, 'base64')); } catch { throw new ApiError(400, 'transaction_rejected', 'The transaction could not be read.'); }
  if (!l.mint || !l.message_hash) throw new ApiError(409, 'conflict', 'Build the launch first.');
  const signature = base58Encode(tx.signatures[0] ?? new Uint8Array());
  if (l.signature && l.signature !== signature) throw new ApiError(409, 'already_submitted', 'A different transaction was already submitted for this launch.');
  // Three independent gates: byte-identical to what we built, structurally the expected launch, and truly signed.
  const refused = checkLaunchTransaction(tx, specOf(l, d.env.lookupTable!));
  if (refused) throw new ApiError(400, 'transaction_rejected', refused);
  if (sha256(tx.message.serialize()) !== l.message_hash) throw new ApiError(400, 'wallet_modified_transaction', 'The signed transaction differs from the one WishTree prepared. Build it again.');
  if (!signaturesValid(tx)) throw new ApiError(400, 'bad_signature', 'The transaction is not fully signed.');
  const raw = Buffer.from(tx.serialize()).toString('base64');

  let cur: Launch = l;
  if (l.state === 'built') {
    if ((await d.rpc.getBlockHeight('confirmed')) > l.last_valid_block_height!) {
      await d.db.launchMove(l.id, ['built'], { state: 'expired', fail_reason: 'The approval window passed before signing.' });
      throw new ApiError(410, 'launch_expired', 'The approval window passed. Build and sign again; nothing was charged.');
    }
    // Bound to the launch BEFORE sending, so a crash or a second tab cannot lose track of it or send another.
    const moved = await d.db.launchMove(l.id, ['built'], { state: 'submitted', signature, signed_tx: raw, first_submitted_at: new Date(clock(d)).toISOString() });
    if (moved) cur = moved;
    else {
      const again = await findLaunch(d, launchId);
      if (again.signature !== signature) throw new ApiError(409, 'already_submitted', 'A different transaction was already submitted for this launch.');
      cur = again;
    }
  }
  if (cur.state === 'submitted') {
    try { await d.rpc.send(raw); } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/already been processed/i.test(msg)) { /* landed: advance() will find it */ } 
      else if (e instanceof RpcFailure && e.definite) {
        // Preflight refused it and it was not forwarded. Still confirm with the chain before allowing a rebuild.
        const onChain = await d.rpc.getSignatureStatus(signature).catch(() => 'unknown' as const);
        if (onChain === null) {
          await d.db.launchMove(cur.id, ['submitted'], { state: 'built', signature: null, signed_tx: null, fail_reason: 'Solana refused the transaction.' }, signature);
          throw /insufficient|custom program error: 0x1\b/i.test(msg) ? new ApiError(402, 'insufficient_funds', 'Your wallet does not have enough SOL for this launch.') : new ApiError(502, 'network_rejected', 'Solana refused the transaction. Nothing was created. Try again.');
        }
      } else console.error('[submit] ambiguous send, keeping the launch bound:', msg.slice(0, 160));
    }
  }
  return progressOf(await advance(d, cur));
}

// ---- progress / recovery -----------------------------------------------------------------------------------------
/** Moves a launch forward using only what the chain says. Safe to call any number of times, from anywhere. */
export async function advance(d: Deps, l: Launch): Promise<Launch> {
  if (l.state === 'verified' || l.state === 'failed' || l.state === 'prepared' || !l.mint) return l;
  if (l.state === 'built' || l.state === 'expired') {
    // Maybe the wallet broadcast it itself, or an "expired" one landed after all.
    const found = await discover(d, l);
    if (!found) {
      // Refused earlier and now provably dead: release the coin address so a lost key cannot strand the launch.
      if (l.state === 'built' && l.first_submitted_at && (await d.rpc.getBlockHeight('finalized')) > l.last_valid_block_height! + EXPIRY_MARGIN_BLOCKS && (await d.rpc.getAccounts([l.mint], 'finalized'))[0] === null)
        return (await d.db.launchMove(l.id, ['built'], { state: 'expired' })) ?? reload(d, l);
      return l;
    }
    l = (await d.db.launchMove(l.id, ['built', 'expired'], { state: 'submitted', signature: found, first_submitted_at: new Date(clock(d)).toISOString() })) ?? (await d.db.launchGet('mint', l.mint))!;
  }
  if (!l.signature) return l;
  const st = await d.rpc.getSignatureStatus(l.signature);
  if (!st) {
    const height = await d.rpc.getBlockHeight('finalized');
    if (l.last_valid_block_height != null && height > l.last_valid_block_height + EXPIRY_MARGIN_BLOCKS) {
      const [mint] = await d.rpc.getAccounts([l.mint!], 'finalized');
      if (!mint && !(await d.rpc.getSignatureStatus(l.signature))) return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'expired', signature: null, signed_tx: null, fail_reason: 'The transaction expired before it landed.' }, l.signature)) ?? reload(d, l);
      return l;
    }
    if (l.signed_tx) await d.rpc.send(l.signed_tx).catch(() => undefined); // same bytes, same signature: cannot run twice
    return l;
  }
  if (st.err) {
    if (st.confirmationStatus !== 'finalized') return l;
    return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'expired', signature: null, signed_tx: null, fail_reason: 'The transaction failed on Solana, so no coin was created.' }, l.signature)) ?? reload(d, l);
  }
  if (st.confirmationStatus !== 'finalized') {
    if (l.state === 'submitted' && st.confirmationStatus === 'confirmed') return (await d.db.launchMove(l.id, ['submitted'], { state: 'confirmed' }, l.signature)) ?? reload(d, l);
    return l;
  }
  const v = await verifyFinalized(d, l);
  if (v === 'retry') return l;
  if ('reason' in v) return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'failed', signed_tx: null, fail_reason: v.reason }, l.signature)) ?? reload(d, l);
  const at = new Date(clock(d)).toISOString();
  return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'verified', signed_tx: null, fail_reason: null, verified_at: at, launched_at: v.blockTime ? new Date(v.blockTime * 1000).toISOString() : at, fee_status: 'verified', fee_proof: v.proof, fee_checked_at: at }, l.signature)) ?? reload(d, l);
}
const reload = async (d: Deps, l: Launch) => (await d.db.launchGet('hash', l.launch_hash))!;

/** Full proof against finalized data: the transaction itself, the coin, and the locked fee configuration. */
async function verifyFinalized(d: Deps, l: Launch): Promise<'retry' | { reason: string } | { proof: FeeSharingProof; blockTime: number | null }> {
  const r = await d.rpc.getTransaction(l.signature!, 'finalized');
  if (!r?.meta) return 'retry';
  if (r.meta.err) return { reason: 'The transaction failed on Solana.' };
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(r.transaction[0], 'base64')); } catch { return 'retry'; }
  if (base58Encode(tx.signatures[0]) !== l.signature) return { reason: 'The signature does not match the transaction.' };
  // Verified against the table used at launch time, which is the only one in the message.
  const table = tx.message.addressTableLookups[0]?.accountKey.toBase58() ?? d.env.lookupTable!;
  const refused = checkLaunchTransaction(tx, specOf(l, table)) ?? loadedMismatch(tx, r.meta.loadedAddresses);
  if (refused) return { reason: refused };
  const [config, curve, mint] = await d.rpc.getAccounts([sharingConfigAddress(l.mint!), bondingCurveAddress(l.mint!), l.mint!], 'finalized');
  if (!config || !curve || !mint) return 'retry'; // a lagging node, not a failed launch
  if (mint.owner !== TOKEN_2022_PROGRAM_ID) return { reason: 'The coin is not a Pump.fun coin.' };
  const proof = checkFeeSharing(l.mint!, l.shareholders, config, curve);
  return proof.ok ? { proof, blockTime: r.blockTime } : { reason: proof.reason! };
}
/** The chain's own resolution of lookup-table entries must agree with our fixed list. */
function loadedMismatch(tx: VersionedTransaction, loaded?: { writable: string[]; readonly: string[] }): string | null {
  const t = launchTable('11111111111111111111111111111111').state.addresses.map((a) => a.toBase58());
  const want = (k: 'writableIndexes' | 'readonlyIndexes') => tx.message.addressTableLookups.flatMap((x) => Array.from(x[k], (i) => t[i]));
  const same = (a: string[], b: string[] = []) => a.length === b.length && a.every((x, i) => x === b[i]);
  return same(want('writableIndexes'), loaded?.writable) && same(want('readonlyIndexes'), loaded?.readonly) ? null : 'The lookup table resolved to unexpected addresses.';
}

/** Finds the creating transaction of a coin address that exists on-chain without a recorded signature. */
async function discover(d: Deps, l: Launch): Promise<string | null> {
  const [mint] = await d.rpc.getAccounts([l.mint!], 'finalized');
  if (!mint) return null;
  let before: string | undefined; let oldest: string | null = null;
  for (let page = 0; page < 5; page++) {
    const sigs = await d.rpc.getSignatures(l.mint!, { before, limit: 1000 });
    const ok = sigs.filter((s) => !s.err);
    if (ok.length) oldest = ok[ok.length - 1].signature;
    if (sigs.length < 1000) return oldest;
    before = sigs[sigs.length - 1].signature;
  }
  return null;
}

export const feeSharingView = (l: Launch): FeeSharingView | null => l.fee_proof && l.fee_status ? { status: l.fee_status, configAddress: l.fee_proof.configAddress, authorityRevoked: l.fee_proof.authorityRevoked, shareholders: l.fee_proof.shareholders, checkedAt: l.fee_checked_at!, reason: l.fee_proof.reason } : null;

export function progressOf(l: Launch): LaunchProgress {
  const say: Record<Launch['state'], [NextAction, string]> = {
    prepared: ['build_and_sign', 'Ready to sign.'],
    built: ['build_and_sign', l.fail_reason ?? 'Waiting for your wallet approval.'],
    submitted: ['wait', 'Sent to Solana. Waiting for it to land.'],
    confirmed: ['wait', 'Live on Solana. Waiting for final confirmation of the charity split.'],
    verified: ['done', 'Verified. 100% of creator fees are locked to charity.'],
    expired: ['build_and_sign', `${l.fail_reason ?? 'The last attempt expired.'} You can sign again.`],
    failed: ['start_over', l.fail_reason ?? 'This launch could not be verified.'],
  };
  const [nextAction, message] = say[l.state];
  return { state: l.state, nextAction, message, mint: l.mint, signature: l.signature, mintLocked: !!l.first_submitted_at && l.state === 'built', feeSharing: feeSharingView(l), pumpUrl: l.state === 'verified' ? pumpUrl(l.mint!) : null, verifiedAt: l.verified_at };
}

/** Public recovery by coin address, for a user whose browser lost the launch id. Reveals only chain facts. */
export async function recover(d: Deps, mint: unknown): Promise<LaunchProgress> {
  if (!isWallet(mint)) throw new ApiError(400, 'bad_request', 'Enter a valid coin address.');
  const l = await d.db.launchGet('mint', mint);
  if (!l || l.network !== d.env.network) throw new ApiError(404, 'not_found', 'No WishTree launch uses that coin address.');
  return progressOf(await advance(d, l));
}
