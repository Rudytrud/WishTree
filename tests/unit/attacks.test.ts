// Hostile-transaction tests. Each starts from a genuine SDK-built launch, changes one thing, and must be refused.
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, type VersionedTransaction } from '@solana/web3.js';
import { compile, launchInstructions, launchTable } from '../../server/pump';
import { signaturesValid } from '../../server/launch';
import { shareholdersFor } from '../../shared/fees';
import { LAUNCH_TABLE_ADDRESSES, MAX_COMPUTE_UNIT_LIMIT, MAX_TRANSACTION_BYTES, checkLaunchTransaction, type LaunchSpec } from '../../shared/pump';
import { key } from '../fixtures';

const bh = key(); const wallet = Keypair.generate(); const mint = Keypair.generate(); const treasury = key(); const operations = key(); const attacker = key(); const table = key();
const spec: LaunchSpec = { wallet: wallet.publicKey.toBase58(), mint: mint.publicKey.toBase58(), name: 'Sleigh Bells', ticker: 'SLEIGH', metadataUri: 'https://wishtree.fun/api/asset/abcdefghijklmnopqrstuv.json', shareholders: shareholdersFor('community', { treasury, operations, creator: wallet.publicKey.toBase58() }), lookupTable: table };
const opt = { units: 350_000, microLamports: 1000, table: launchTable(table) };
const make = async (s = spec, edit: (ixs: TransactionInstruction[]) => TransactionInstruction[] = (x) => x, o = opt) => compile(s.wallet, bh, edit(await launchInstructions(s)), o);
const shares = (list: [string, number][]) => ({ ...spec, shareholders: list.map(([address, shareBps]) => ({ address, shareBps })) });
const refuse = async (tx: Promise<VersionedTransaction> | VersionedTransaction, why: RegExp, s = spec) => expect(checkLaunchTransaction(await tx, s)).toMatch(why);

describe('launch transaction validator', () => {
  it('accepts the genuine transaction, which fits with the longest allowed name', async () => {
    expect(checkLaunchTransaction(await make(), spec)).toBeNull(); expect(checkLaunchTransaction(await make(spec, undefined, { ...opt, microLamports: 0 }), spec)).toBeNull();
    const long = { ...spec, name: 'N'.repeat(32), ticker: 'T'.repeat(10) }; const tx = await make(long); expect(checkLaunchTransaction(tx, long)).toBeNull(); expect(tx.serialize().length).toBeLessThanOrEqual(MAX_TRANSACTION_BYTES - 200);
  });
  it('refuses a replaced charity wallet', () => refuse(make(shares([[attacker, 10000]])), /fee split/));
  it('refuses a reduced charity share', async () => { await refuse(make(shares([[treasury, 8999], [spec.wallet, 501], [operations, 500]])), /fee split/); await refuse(make(shares([[treasury, 500], [spec.wallet, 9000], [operations, 500]])), /fee split/); });
  it('refuses a reordered, extra or missing recipient', async () => { await refuse(make(shares([[spec.wallet, 500], [treasury, 9000], [operations, 500]])), /fee split/); await refuse(make(shares([[treasury, 9000], [spec.wallet, 400], [operations, 500], [attacker, 100]])), /fee split/); await refuse(make(shares([[treasury, 9500], [operations, 500]])), /fee split/); });
  it('refuses an expected allocation that is itself invalid', () => refuse(make(), /100%/, { ...spec, shareholders: [{ address: treasury, shareBps: 9000 }] }));
  it('refuses any added instruction, wherever it is placed', async () => {
    const steal = SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(attacker), lamports: 1 });
    for (const at of [0, 1, 2, 3]) await refuse(make(spec, (x) => [...x.slice(0, at), steal, ...x.slice(at)]), /extra instructions/);
    for (const at of [0, 1, 2]) await refuse(make(spec, (x) => x.map((ix, i) => (i === at ? steal : ix))), /Unexpected (program|number of signers)/);
  });
  it('refuses missing, duplicated or reordered steps', async () => { await refuse(make(spec, (x) => x.slice(0, 2)), /missing/); await refuse(make(spec, (x) => x.slice(0, 1)), /missing/); await refuse(make(spec, (x) => [...x, x[2]]), /extra/); await refuse(make(spec, (x) => [x[0], x[2], x[1]]), /Unexpected/); });
  it('refuses a swap of any single account in any instruction', async () => {
    const base = await launchInstructions(spec); let n = 0;
    for (let i = 0; i < 3; i++) for (let k = 0; k < base[i].keys.length; k++) {
      const tx = await make(spec, (x) => x.map((ix, j) => (j !== i ? ix : new TransactionInstruction({ ...ix, keys: ix.keys.map((m, q) => (q === k ? { ...m, isSigner: false, pubkey: new PublicKey(attacker) } : m)) }))));
      expect(checkLaunchTransaction(tx, spec), `instruction ${i} account ${k}`).not.toBeNull(); n++;
    }
    expect(n).toBe(16 + 13 + 19);
  });
  it('refuses a flip of any single data byte', async () => {
    const tx = await make(); const ixs = tx.message.compiledInstructions.slice(2);
    for (const ix of ixs) for (let b = 0; b < ix.data.length; b++) { ix.data[b] ^= 1; expect(checkLaunchTransaction(tx, spec)).not.toBeNull(); ix.data[b] ^= 1; }
    expect(checkLaunchTransaction(tx, spec)).toBeNull();
  });
  it('refuses changed metadata, name, ticker, coin or wallet', async () => { for (const p of [{ metadataUri: 'https://evil.example/x.json' }, { name: 'Sleigh BeIls' }, { ticker: 'SLEIGH2' }, { mint: key() }, { wallet: key() }]) expect(checkLaunchTransaction(await make({ ...spec, ...p }), spec)).not.toBeNull(); });
  it('refuses an unrelated lookup table or an out-of-range entry', async () => { await refuse(make({ ...spec }, undefined, { ...opt, table: launchTable(attacker) }), /lookup table/); const tx = await make(); tx.message.addressTableLookups[0].readonlyIndexes[0] = LAUNCH_TABLE_ADDRESSES.length; await refuse(tx, /lookup entry/); });
  it('refuses oversized fees, duplicate budgets and unknown budget instructions', async () => {
    await refuse(make(spec, undefined, { ...opt, microLamports: 5_000_001 }), /Priority fee/); await refuse(make(spec, undefined, { ...opt, units: MAX_COMPUTE_UNIT_LIMIT + 1 }), /Compute limit/);
    await refuse(make(spec, (x) => [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 9 }), ...x]), /Priority fee/); await refuse(make(spec, (x) => [ComputeBudgetProgram.requestHeapFrame({ bytes: 32768 }), ...x]), /compute budget/);
  });
  it('refuses a different fee payer or an extra signer', async () => {
    const other = Keypair.generate().publicKey.toBase58(); await refuse(compile(other, bh, await launchInstructions(spec), opt), /signers/);
    await refuse(make(spec, (x) => [...x, new TransactionInstruction({ programId: SystemProgram.programId, keys: [{ pubkey: new PublicKey(attacker), isSigner: true, isWritable: false }], data: Buffer.alloc(0) })]), /signers/);
  });
  it('never allows overlapping fee wallets', () => { for (const w of [{ treasury, operations: treasury, creator: spec.wallet }, { treasury, operations, creator: treasury }, { treasury, operations, creator: operations }]) expect(() => shareholdersFor('community', w)).toThrow(/different/); });
});

describe('signatures', () => {
  it('accepts only genuine signatures from both required keys', async () => {
    const tx = await make(); expect(signaturesValid(tx)).toBe(false); tx.sign([wallet]); expect(signaturesValid(tx)).toBe(false); tx.sign([mint]); expect(signaturesValid(tx)).toBe(true);
    const copy = tx.signatures[0]; tx.signatures[0] = tx.signatures[1]; expect(signaturesValid(tx)).toBe(false); tx.signatures[0] = new Uint8Array(64).fill(7); expect(signaturesValid(tx)).toBe(false);
    const second = await make({ ...spec, name: 'Other' }); second.sign([wallet, mint]); second.signatures[0] = copy; expect(signaturesValid(second)).toBe(false); // a signature cannot be reused on another transaction
  });
});
