// One-time setup: creates and freezes the launch lookup table with the keeper wallet, from the server itself.
// Same steps as scripts/lookup-table.ts. Refuses once LAUNCH_LOOKUP_TABLE is set, so it can never spend twice by itself.
import { AddressLookupTableProgram, Connection, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { LAUNCH_TABLE_ADDRESSES } from '../shared/pump.js';
import { ApiError } from './errors.js';
import { collectorKey } from './fees.js';
import type { Deps } from './launch.js';
import { lookupTableProblem } from './readiness.js';

export async function createLookupTable(d: Deps) {
  if (d.env.lookupTable) throw new ApiError(409, 'conflict', 'A lookup table is already configured.');
  const payer = collectorKey(d.env.collectorSecret);
  if (!payer || !d.env.rpcUrl) throw new ApiError(409, 'conflict', 'Keeper key or RPC missing.');
  const c = new Connection(d.env.rpcUrl, 'confirmed');
  const hashes = (await c.getAccountInfo(new PublicKey('SysvarS1otHashes111111111111111111111111111')))!.data;
  const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: Number(hashes.readBigUInt64LE(8)) });
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash();
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [
    create,
    AddressLookupTableProgram.extendLookupTable({ payer: payer.publicKey, authority: payer.publicKey, lookupTable: table, addresses: LAUNCH_TABLE_ADDRESSES.map((a) => new PublicKey(a)) }),
    AddressLookupTableProgram.freezeLookupTable({ lookupTable: table, authority: payer.publicKey }),
  ] }).compileToV0Message());
  tx.sign([payer]);
  const signature = await c.sendTransaction(tx);
  for (let i = 0; ; i++) {
    const st = (await c.getSignatureStatuses([signature])).value[0];
    if (st?.err) throw new ApiError(502, 'network_rejected', `Failed on-chain: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === 'finalized') break;
    if (i > 20 && (await c.getBlockHeight('confirmed')) > lastValidBlockHeight) throw new ApiError(502, 'network_rejected', 'Expired before landing. Nothing was created.');
    await new Promise((r) => setTimeout(r, 1500));
  }
  const problem = lookupTableProblem((await d.rpc.getAccounts([table.toBase58()], 'finalized'))[0]);
  return { lookupTable: table.toBase58(), signature, network: d.env.network, problem };
}
