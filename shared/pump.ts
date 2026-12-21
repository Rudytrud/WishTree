// Pump.fun program facts plus an INDEPENDENT reconstruction of the WishTree launch transaction.
//
// The server builds transactions with the official SDK. This file never imports the SDK: it derives every
// address and encodes every byte itself, and the validator demands an exact match. If either side is wrong,
// tampered with, or the SDK changes, launches stop instead of going out with a different fee split.
// Runs unchanged in the browser (before signing) and on the server (after build, before relay, after finality).
import { PublicKey, type VersionedTransaction } from '@solana/web3.js';
import { base58Encode, bytesEqual, concat, startsWith, view } from './encoding.js';
import { allocationError, sameShareholders, type Shareholder } from './fees.js';

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_AMM_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const PUMP_FEE_PROGRAM_ID = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
export const MAYHEM_PROGRAM_ID = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e';
export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export const DISC = {
  createV2: [214, 144, 76, 236, 95, 139, 49, 180],
  createFeeSharingConfig: [195, 78, 86, 76, 111, 52, 251, 213],
  updateFeeShares: [189, 13, 136, 99, 187, 164, 237, 35],
  sharingConfig: [216, 74, 9, 0, 56, 140, 93, 75],
  bondingCurve: [23, 183, 248, 55, 96, 216, 172, 96],
  eventCpi: [228, 69, 165, 46, 81, 203, 154, 29],
  distributeEvent: [165, 55, 129, 112, 4, 179, 202, 40],
} as const;

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const TOKEN_DECIMALS = 6;
export const INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;
export const MAX_TRANSACTION_BYTES = 1232;
/** Hard ceilings a wallet will ever be asked to approve. A two-charity launch measured 290k-397k units over 150 random coins (address derivation varies per coin). */
export const MAX_COMPUTE_UNIT_LIMIT = 600_000;
export const MAX_COMPUTE_UNIT_PRICE = 5_000_000n; // micro-lamports; worst case 0.003 SOL of priority fee at the 600k ceiling
export const MAX_LAUNCH_COST_LAMPORTS = 50_000_000; // refuse to offer a launch that would cost more than 0.05 SOL

// ---- addresses --------------------------------------------------------------------------------------
const utf8 = (s: string) => new TextEncoder().encode(s);
const key = (s: string) => new PublicKey(s).toBytes();
const pda = (program: string, ...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
export const ata = (owner: string, mint: string, tokenProgram: string) => pda(ATA_PROGRAM_ID, key(owner), key(tokenProgram), key(mint));

export const PUMP_GLOBAL = pda(PUMP_PROGRAM_ID, utf8('global'));
export const PUMP_EVENT_AUTHORITY = pda(PUMP_PROGRAM_ID, utf8('__event_authority'));
export const AMM_EVENT_AUTHORITY = pda(PUMP_AMM_PROGRAM_ID, utf8('__event_authority'));
export const FEE_EVENT_AUTHORITY = pda(PUMP_FEE_PROGRAM_ID, utf8('__event_authority'));
const MINT_AUTHORITY = pda(PUMP_PROGRAM_ID, utf8('mint-authority'));
const MAYHEM_GLOBAL = pda(MAYHEM_PROGRAM_ID, utf8('global-params'));
const MAYHEM_VAULT = pda(MAYHEM_PROGRAM_ID, utf8('sol-vault'));

export const bondingCurveAddress = (mint: string) => pda(PUMP_PROGRAM_ID, utf8('bonding-curve'), key(mint));
export const sharingConfigAddress = (mint: string) => pda(PUMP_FEE_PROGRAM_ID, utf8('sharing-config'), key(mint));
export const creatorVaultAddress = (creator: string) => pda(PUMP_PROGRAM_ID, utf8('creator-vault'), key(creator));
export const ammCreatorVaultAuthority = (creator: string) => pda(PUMP_AMM_PROGRAM_ID, utf8('creator_vault'), key(creator));
export const ammCreatorVaultAta = (creator: string) => ata(ammCreatorVaultAuthority(creator), WSOL_MINT, TOKEN_PROGRAM_ID);
export const canonicalPoolAddress = (mint: string) =>
  pda(PUMP_AMM_PROGRAM_ID, utf8('pool'), Uint8Array.of(0, 0), key(pda(PUMP_PROGRAM_ID, utf8('pool-authority'), key(mint))), key(mint), key(WSOL_MINT));

/**
 * Contents of the WishTree address lookup table, in order. Only fixed program addresses, never a fee
 * recipient. The table must be frozen, and both sides check it against this list before using it.
 */
export const LAUNCH_TABLE_ADDRESSES: readonly string[] = [
  MINT_AUTHORITY, PUMP_GLOBAL, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ATA_PROGRAM_ID, MAYHEM_PROGRAM_ID, MAYHEM_GLOBAL, MAYHEM_VAULT,
  PUMP_EVENT_AUTHORITY, FEE_EVENT_AUTHORITY, PUMP_AMM_PROGRAM_ID, AMM_EVENT_AUTHORITY, WSOL_MINT, TOKEN_PROGRAM_ID,
];

// ---- the launch transaction ---------------------------------------------------------------------------
// Pinned single-beneficiary campaigns. The receiving accounts depend on the new mint.
export const DONATIONS = [
  { id: '1756826b-8b9b-5f09-a95c-98ff34592a89', config: 'F8pUHPJvb2EmrW5zuUfQKBJbtyJLUGKeHQoRHoULuFBC' },
  { id: '9b4dae4e-d8c1-4322-a594-35a4858296b2', config: 'BN5zs4C4zce2XBL3QjqV7LTjE51822i2jX4TPQ8DjM3v' },
] as const;
export const DONATION_NAMES = ['Marine Toys for Tots Foundation', 'Make-A-Wish America'] as const;
export const donationEscrowAddress = (mint: string, config: string) => pda(PUMP_FEE_PROGRAM_ID, utf8('donation-fee-pda'), key(mint), key(config));
export const donationShares = (mint: string) => DONATIONS.map(({config}) => ({
  address: donationEscrowAddress(mint, config), shareBps: 5000,
}));

// ---- forwarding an escrow to donate.gg ---------------------------------------------------------------
/** donate.gg's Donation Relay. The Pump fee program only accepts this address, on mainnet and devnet alike. */
export const DONATION_RELAY_PROGRAM_ID = 'RLAYHr9TRFcKB2ubYQhspcnXiaGpaVzNQvHytt47RZu';
const CRANK_DISC = Uint8Array.of(220, 10, 189, 167, 169, 17, 25, 69);
const ESCROW_DISC = Uint8Array.of(246, 197, 96, 9, 193, 30, 93, 115);
/** Rent-exempt minimum of a 218-byte escrow account. Anything above it is waiting to be forwarded. */
export const ESCROW_RENT_LAMPORTS = 1_757_680;
const relay = (...seeds: Uint8Array[]) => pda(DONATION_RELAY_PROGRAM_ID, ...seeds);
/**
 * The permissionless `crank_donation_fee_pda` that moves one charity escrow into donate.gg's relay for that
 * charity, rebuilt byte for byte without the SDK. Anyone may send it; it can only ever move money onward.
 */
export function expectedCrank(mint: string, config: string, payer: string): RawInstruction {
  const escrow = donationEscrowAddress(mint, config);
  const debouncer = relay(utf8('debouncer_v1'), key(config), key(WSOL_MINT));
  return {
    program: PUMP_FEE_PROGRAM_ID,
    accounts: [FEE_EVENT_AUTHORITY, PUMP_FEE_PROGRAM_ID, payer, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, 'SysvarRent111111111111111111111111111111111',
      pda(PUMP_FEE_PROGRAM_ID, utf8('fee-program-global')), escrow, WSOL_MINT, ata(escrow, WSOL_MINT, TOKEN_PROGRAM_ID),
      DONATION_RELAY_PROGRAM_ID, relay(utf8('__event_authority')), relay(utf8('mint_whitelist_v1')),
      relay(utf8('epoch_tracker_v1'), key(config), key(WSOL_MINT)), debouncer, ata(debouncer, WSOL_MINT, TOKEN_PROGRAM_ID)],
    data: CRANK_DISC.slice(),
  };
}
// ---- the creator's optional dev buy -------------------------------------------------------------------
/** Largest dev buy WishTree offers, in lamports (5 SOL). */
export const MAX_DEV_BUY_LAMPORTS = 5_000_000_000n;
/** Most a wallet may set as the dev buy's priority fee when it adds its own fee settings (0.01 SOL, paid by the creator). */
export const MAX_WALLET_PRIORITY_LAMPORTS = 10_000_000n;
const BUY_EXACT_QUOTE_IN_V3 = Uint8Array.of(225, 247, 80, 30, 213, 179, 132, 136);
/** Lighthouse: the assertion program wallets such as Phantom add when signing. Its checks can only make a transaction fail, never move funds. */
export const LIGHTHOUSE_PROGRAM_ID = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
/**
 * The dev buy is a separate transaction, sent right after the launch lands. It may contain only a compute budget,
 * the buyer's own token account for this coin, and one Pump `buy_exact_quote_in_v3` of this coin, paid and received
 * by the creator's wallet, spending exactly the amount shown. Anything else is refused before signing.
 */
export function checkDevBuyTransaction(tx: VersionedTransaction, o: { wallet: string; mint: string; lamports: bigint; walletGuards?: boolean }): string | null {
  if (o.lamports <= 0n || o.lamports > MAX_DEV_BUY_LAMPORTS) return 'The dev buy must be between 0 and 5 SOL.';
  const m = tx.message;
  if (m.addressTableLookups.length) return 'The dev buy uses unexpected lookup tables.';
  const keys = m.staticAccountKeys.map((k) => k.toBase58());
  if (keys[0] !== o.wallet || m.header.numRequiredSignatures !== 1) return 'The dev buy has an unexpected payer or signer.';
  const userAta = ata(o.wallet, o.mint, TOKEN_2022_PROGRAM_ID);
  let buys = 0, limit = 0, maxLimit = 0n, maxPrice = 0n;
  for (const ix of m.compiledInstructions) {
    const program = keys[ix.programIdIndex]; const acc = ix.accountKeyIndexes.map((i) => keys[i]); const d = ix.data;
    if (program === COMPUTE_BUDGET_PROGRAM_ID) {
      if (d[0] === 2 && d.length === 5) { const u = view(d).getUint32(1, true); if ((limit++ && !o.walletGuards) || u > 1_400_000) return 'The dev buy compute limit is out of range.'; if (BigInt(u) > maxLimit) maxLimit = BigInt(u); }
      else if (d[0] === 3 && d.length === 9) { const pr = view(d).getBigUint64(1, true); if (!o.walletGuards && pr > MAX_COMPUTE_UNIT_PRICE) return 'The dev buy priority fee is too high.'; if (pr > maxPrice) maxPrice = pr; }
      else return 'The dev buy has an unexpected compute budget instruction.';
    } else if (program === ATA_PROGRAM_ID) {
      if (!(d.length === 1 && d[0] === 1) || acc[0] !== o.wallet || acc[1] !== userAta || acc[2] !== o.wallet || acc[3] !== o.mint) return 'The dev buy creates an unexpected token account.';
    } else if (program === PUMP_PROGRAM_ID) {
      if (d.length !== 25 || !startsWith(d, BUY_EXACT_QUOTE_IN_V3)) return 'The dev buy is not a plain Pump buy.';
      if (view(d).getBigUint64(8, true) !== o.lamports) return 'The dev buy amount differs from the one shown.';
      if (acc[1] !== o.mint || acc[8] !== o.wallet || acc[9] !== userAta) return 'The dev buy is for another coin or wallet.';
      buys++;
    } else if (o.walletGuards && program === LIGHTHOUSE_PROGRAM_ID) { /* wallet-added assertion: read-only check, allowed after signing */ }
    else return 'The dev buy contains an unexpected program.';
  }
  // A wallet may pick its own priority fee; what it can cost in total is capped (worst case: no limit set = 1.4M units).
  if (o.walletGuards && (maxPrice * (maxLimit || 1_400_000n)) / 1_000_000n > MAX_WALLET_PRIORITY_LAMPORTS) return 'The dev buy priority fee is too high.';
  return buys === 1 ? null : 'The dev buy must contain exactly one buy.';
}
export const devBuyLamportsOf = (tx: VersionedTransaction): bigint | null => {
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const ix = tx.message.compiledInstructions.find((i) => keys[i.programIdIndex] === PUMP_PROGRAM_ID);
  return ix && ix.data.length === 25 ? view(ix.data).getBigUint64(8, true) : null;
};

export interface DonationEscrow { config: string; mint: string; quoteMint: string; creator: string; totalDonated: bigint }
export function decodeDonationEscrow(d: Uint8Array): DonationEscrow | null {
  if (d.length < 146 || !startsWith(d, ESCROW_DISC)) return null;
  const k = (o: number) => base58Encode(d.subarray(o, o + 32));
  return { config: k(10), mint: k(42), quoteMint: k(74), creator: k(106), totalDonated: view(d).getBigUint64(138, true) };
}
/** Money in an escrow that has not been forwarded yet: lamports above rent, plus any wrapped SOL left in its token account. */
export function escrowWaiting(escrow: { lamports: number } | null, escrowAta: { data: Uint8Array } | null): bigint {
  const bare = BigInt(Math.max(0, (escrow?.lamports ?? 0) - ESCROW_RENT_LAMPORTS));
  const wrapped = escrowAta && escrowAta.data.length >= 72 ? view(escrowAta.data).getBigUint64(64, true) : 0n;
  return bare + wrapped;
}
export interface LaunchSpec {
  direct?: boolean;
  wallet: string;
  mint: string;
  name: string;
  ticker: string;
  metadataUri: string;
  shareholders: Shareholder[];
  lookupTable: string;
}
export interface RawInstruction { program: string; accounts: string[]; data: Uint8Array }

const borshString = (s: string) => { const b = utf8(s); const n = new Uint8Array(4); view(n).setUint32(0, b.length, true); return concat(n, b); };

/** The only Pump instructions a WishTree launch may contain, byte for byte. */
export function expectedLaunchInstructions(s: LaunchSpec): RawInstruction[] {
  const curve = bondingCurveAddress(s.mint);
  const config = sharingConfigAddress(s.mint);
  const deposits: RawInstruction[] = s.direct ? DONATIONS.map(({config: recipient}, i) => ({
    program: PUMP_FEE_PROGRAM_ID,
    accounts: [FEE_EVENT_AUTHORITY, PUMP_FEE_PROGRAM_ID, s.wallet, SYSTEM_PROGRAM_ID,
      pda(PUMP_FEE_PROGRAM_ID, utf8('fee-program-global')), donationShares(s.mint)[i].address,
      recipient, s.mint, curve, canonicalPoolAddress(s.mint), config],
    data: Uint8Array.of(244,139,16,88,14,255,122,26),
  })) : [];
  const shares = new Uint8Array(4 + s.shareholders.length * 34);
  view(shares).setUint32(0, s.shareholders.length, true);
  s.shareholders.forEach((h, i) => { shares.set(key(h.address), 4 + i * 34); view(shares).setUint16(36 + i * 34, h.shareBps, true); });
  return [
    {
      program: PUMP_PROGRAM_ID,
      accounts: [s.mint, MINT_AUTHORITY, curve, ata(curve, s.mint, TOKEN_2022_PROGRAM_ID), PUMP_GLOBAL, s.wallet, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ATA_PROGRAM_ID,
        MAYHEM_PROGRAM_ID, MAYHEM_GLOBAL, MAYHEM_VAULT, pda(MAYHEM_PROGRAM_ID, utf8('mayhem-state'), key(s.mint)), ata(MAYHEM_VAULT, s.mint, TOKEN_2022_PROGRAM_ID), PUMP_EVENT_AUTHORITY, PUMP_PROGRAM_ID],
      // trailing 11 zero bytes: no mayhem mode, no cashback, standard creator fee, no holder-reward redirect
      data: concat(DISC.createV2, borshString(s.name), borshString(s.ticker), borshString(s.metadataUri), key(s.wallet), new Uint8Array(11)),
    },
    ...deposits,
    {
      program: PUMP_FEE_PROGRAM_ID,
      accounts: [FEE_EVENT_AUTHORITY, PUMP_FEE_PROGRAM_ID, s.wallet, PUMP_GLOBAL, s.mint, config, SYSTEM_PROGRAM_ID, curve, PUMP_PROGRAM_ID, PUMP_EVENT_AUTHORITY, PUMP_FEE_PROGRAM_ID /* no pool yet */, PUMP_AMM_PROGRAM_ID, AMM_EVENT_AUTHORITY],
      data: Uint8Array.from(DISC.createFeeSharingConfig),
    },
    {
      program: PUMP_FEE_PROGRAM_ID,
      accounts: [FEE_EVENT_AUTHORITY, PUMP_FEE_PROGRAM_ID, s.wallet, PUMP_GLOBAL, s.mint, config, curve, creatorVaultAddress(config), SYSTEM_PROGRAM_ID, PUMP_PROGRAM_ID, PUMP_EVENT_AUTHORITY, PUMP_AMM_PROGRAM_ID, AMM_EVENT_AUTHORITY,
        WSOL_MINT, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, ammCreatorVaultAuthority(config), ammCreatorVaultAta(config), s.wallet /* current sole shareholder */],
      data: concat(DISC.updateFeeShares, shares),
    },
  ];
}

/**
 * Returns null when the transaction is exactly the expected launch, otherwise the reason it is refused.
 * Nothing outside the expected instruction list can pass: transfers, extra programs, reordered or edited
 * instructions, a different recipient or percentage, extra signers and oversized fees all fail.
 */
export function checkLaunchTransaction(tx: VersionedTransaction, s: LaunchSpec): string | null {
  if (s.direct && !sameShareholders(s.shareholders, donationShares(s.mint))) return 'Invalid charity destinations.';
  const bad = allocationError(s.shareholders);
  if (bad) return bad;
  const m = tx.message;
  const keys = m.staticAccountKeys.map((k) => k.toBase58());
  if (m.version !== 0) return 'Unexpected transaction version.';
  if (m.header.numRequiredSignatures !== 2) return 'Unexpected number of signers.';
  if (keys[0] !== s.wallet) return 'The fee payer is not the launching wallet.';
  if (keys[1] !== s.mint) return 'The second signer is not the new coin address.';
  if (m.addressTableLookups.length > 1 || m.addressTableLookups.some((l) => l.accountKey.toBase58() !== s.lookupTable)) return 'Unexpected address lookup table.';
  for (const pick of ['writableIndexes', 'readonlyIndexes'] as const) for (const l of m.addressTableLookups) for (const i of l[pick]) {
    if (i >= LAUNCH_TABLE_ADDRESSES.length) return 'Unexpected address lookup entry.';
    keys.push(LAUNCH_TABLE_ADDRESSES[i]);
  }
  let i = 0; let limit = 0; let price = 0;
  const ixs = m.compiledInstructions;
  for (; i < ixs.length && keys[ixs[i].programIdIndex] === COMPUTE_BUDGET_PROGRAM_ID; i++) {
    const { data: d, accountKeyIndexes } = ixs[i];
    if (accountKeyIndexes.length) return 'Unexpected compute budget accounts.';
    if (d[0] === 2 && d.length === 5) { if (limit++ || view(d).getUint32(1, true) > MAX_COMPUTE_UNIT_LIMIT) return 'Compute limit is out of range.'; } 
    else if (d[0] === 3 && d.length === 9) { if (price++ || view(d).getBigUint64(1, true) > MAX_COMPUTE_UNIT_PRICE) return 'Priority fee is out of range.'; } 
    else return 'Unexpected compute budget instruction.';
  }
  if (limit !== 1) return 'Compute limit is missing.';
  const want = expectedLaunchInstructions(s);
  if (ixs.length - i !== want.length) return 'Transaction contains missing or extra instructions.';
  const names = ['coin creation', ...(s.direct ? ['Toys for Tots escrow', 'Make-A-Wish escrow'] : []), 'fee-sharing setup', 'fee split'];
  for (let n = 0; n < want.length; n++) {
    const got = ixs[i + n];
    if (keys[got.programIdIndex] !== want[n].program) return `Unexpected program in the ${names[n]} step.`;
    if (got.accountKeyIndexes.length !== want[n].accounts.length || got.accountKeyIndexes.some((k, j) => keys[k] !== want[n].accounts[j])) return `Unexpected accounts in the ${names[n]} step.`;
    if (!bytesEqual(got.data, want[n].data)) return n === want.length - 1 ? 'The fee split does not match the WishTree allocation.' : `Unexpected details in the ${names[n]} step.`;
  }
  return null;
}

// ---- account decoding -----------------------------------------------------------------------------------
export interface SharingConfig { version: number; active: boolean; mint: string; admin: string; adminRevoked: boolean; shareholders: Shareholder[] }
export function decodeSharingConfig(d: Uint8Array): SharingConfig | null {
  if (d.length < 80 || !startsWith(d, DISC.sharingConfig)) return null;
  const dv = view(d);
  const n = dv.getUint32(76, true);
  if (n > 10 || 80 + n * 34 > d.length || d[75] > 1) return null;
  const pk = (o: number) => base58Encode(d.subarray(o, o + 32));
  return {
    version: d[9], active: d[10] === 1, mint: pk(11), admin: pk(43), adminRevoked: d[75] === 1,
    shareholders: Array.from({ length: n }, (_, i) => ({ address: pk(80 + i * 34), shareBps: dv.getUint16(112 + i * 34, true) })),
  };
}

export interface CurveState { virtualTokenReserves: bigint; virtualSolReserves: bigint; realTokenReserves: bigint; realSolReserves: bigint; supply: bigint; complete: boolean; creator: string; unsweptCreatorFee: bigint; quoteIsSol: boolean }
export function decodeBondingCurve(d: Uint8Array): CurveState | null {
  if (d.length < 81 || !startsWith(d, DISC.bondingCurve)) return null;
  const u = (o: number) => (d.length >= o + 8 ? view(d).getBigUint64(o, true) : 0n);
  return {
    virtualTokenReserves: u(8), virtualSolReserves: u(16), realTokenReserves: u(24), realSolReserves: u(32), supply: u(40), complete: d[48] === 1,
    creator: base58Encode(d.subarray(49, 81)), quoteIsSol: d.length < 115 || d.subarray(83, 115).every((b) => b === 0), unsweptCreatorFee: u(125),
  };
}
export function bondingProgressPct(c: CurveState): number {
  if (c.complete) return 100;
  const pct = Number(((INITIAL_REAL_TOKEN_RESERVES - c.realTokenReserves) * 10_000n) / INITIAL_REAL_TOKEN_RESERVES) / 100;
  return Math.max(0, Math.min(100, pct));
}
export const curveMarketCapLamports = (c: CurveState): bigint | null => (c.virtualTokenReserves === 0n ? null : (c.virtualSolReserves * c.supply) / c.virtualTokenReserves);

// ---- on-chain fee-sharing proof --------------------------------------------------------------------------
export interface AccountData { data: Uint8Array; owner: string }
export interface FeeSharingProof {
  ok: boolean; reason: string | null;
  configAddress: string; configOwner: string | null; version: number | null; active: boolean; authorityRevoked: boolean; shareholders: Shareholder[];
}
/** Proves from raw accounts that a coin's creator fees go to exactly `expected`, and that the split is locked. */
export function checkFeeSharing(mint: string, expected: Shareholder[], config: AccountData | null, curve: AccountData | null): FeeSharingProof {
  const configAddress = sharingConfigAddress(mint);
  const c = config && config.owner === PUMP_FEE_PROGRAM_ID ? decodeSharingConfig(config.data) : null;
  const out = (reason: string | null): FeeSharingProof => ({
    ok: reason === null, reason, configAddress, configOwner: config?.owner ?? null, version: c?.version ?? null, active: c?.active ?? false,
    authorityRevoked: c?.adminRevoked ?? false, shareholders: c?.shareholders ?? [],
  });
  if (!config) return out('This coin has no fee-sharing configuration.');
  if (config.owner !== PUMP_FEE_PROGRAM_ID) return out('The fee configuration is not owned by the Pump fee program.');
  if (!c) return out('The fee configuration could not be decoded.');
  if (c.mint !== mint) return out('The fee configuration belongs to a different coin.');
  if (!c.active) return out('The fee configuration is not active.');
  if (!sameShareholders(c.shareholders, expected)) return out('The fee recipients or percentages do not match the WishTree allocation.');
  if (!c.adminRevoked) return out('The fee configuration can still be changed.');
  const b = curve && curve.owner === PUMP_PROGRAM_ID ? decodeBondingCurve(curve.data) : null;
  if (!b) return out('The bonding curve could not be read.');
  if (b.creator !== configAddress) return out('Creator fees are not routed to the fee configuration.');
  return out(null);
}

// ---- payout events ----------------------------------------------------------------------------------------
export interface DistributeEvent { mint: string; sharingConfig: string; shareholders: Shareholder[]; distributed: bigint; quoteMint: string }
/** Decodes Pump's DistributeCreatorFeesEvent from an inner self-CPI instruction's data. */
export function decodeDistributeEvent(d: Uint8Array): DistributeEvent | null {
  if (!startsWith(d, [...DISC.eventCpi, ...DISC.distributeEvent])) return null;
  const pk = (o: number) => base58Encode(d.subarray(o, o + 32));
  let o = 16 + 8;
  if (d.length < o + 132) return null;
  const mint = pk(o); const sharingConfig = pk(o + 64); o += 128;
  const n = view(d).getUint32(o, true); o += 4;
  if (n > 10 || d.length < o + n * 34 + 8) return null;
  const shareholders = Array.from({ length: n }, (_, i) => ({ address: pk(o + i * 34), shareBps: view(d).getUint16(o + i * 34 + 32, true) }));
  o += n * 34;
  return { mint, sharingConfig, shareholders, distributed: view(d).getBigUint64(o, true), quoteMint: d.length >= o + 40 ? pk(o + 8) : SYSTEM_PROGRAM_ID };
}
