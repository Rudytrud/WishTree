// Creates and freezes the WishTree lookup table. One-time setup per network; funds a rent-exempt account and pays the transaction fee.
//   SOLANA_RPC_URL=... PAYER_KEYPAIR=./payer.json npm run lookup-table
// On mainnet it also needs CONFIRM_MAINNET=yes. The payer gets no lasting power: the table is frozen at once.
import { readFileSync } from 'node:fs';
import { AddressLookupTableProgram, Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { LAUNCH_TABLE_ADDRESSES } from '../shared/pump.js';
import { lookupTableProblem } from '../server/readiness.js';
import { JsonRpc } from '../server/rpc.js';

const url = process.env.SOLANA_RPC_URL; const file = process.env.PAYER_KEYPAIR;
if (!url || !file) throw new Error('Set SOLANA_RPC_URL and PAYER_KEYPAIR (path to a keypair file).');
const c = new Connection(url, 'confirmed'); const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8'))));
if ((await c.getGenesisHash()) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' && process.env.CONFIRM_MAINNET !== 'yes') throw new Error('This is mainnet and spends real SOL. Re-run with CONFIRM_MAINNET=yes.');
const hashes = (await c.getAccountInfo(new PublicKey('SysvarS1otHashes111111111111111111111111111')))!.data;
const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: Number(hashes.readBigUInt64LE(8)) });
const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash();
const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [
  create,
  AddressLookupTableProgram.extendLookupTable({ payer: payer.publicKey, authority: payer.publicKey, lookupTable: table, addresses: LAUNCH_TABLE_ADDRESSES.map((a) => new PublicKey(a)) }),
  AddressLookupTableProgram.freezeLookupTable({ lookupTable: table, authority: payer.publicKey }),
] }).compileToV0Message());
const rent = await c.getMinimumBalanceForRentExemption(56 + 32 * LAUNCH_TABLE_ADDRESSES.length);
const fee = (await c.getFeeForMessage(tx.message, 'confirmed')).value;
if (fee == null) throw new Error('Cannot quote the transaction fee.');
console.log('Frozen table deposit:', rent, 'lamports. Network fee:', fee, 'lamports.');
tx.sign([payer]);
const signature = await c.sendTransaction(tx);
console.log('Sent', signature);
for (let i = 0; ; i++) { // polls instead of using a websocket, which many RPC plans do not offer
  const st = (await c.getSignatureStatuses([signature])).value[0];
  if (st?.err) throw new Error(`Failed on-chain: ${JSON.stringify(st.err)}`);
  if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') break;
  if (i > 30 && (await c.getBlockHeight('confirmed')) > lastValidBlockHeight) throw new Error('Expired before landing. Nothing was created; run it again.');
  await new Promise((r) => setTimeout(r, 1000));
}
const problem = lookupTableProblem((await new JsonRpc(url).getAccounts([table.toBase58()]))[0]);
if (problem) throw new Error(problem);
console.log(`LAUNCH_LOOKUP_TABLE=${table.toBase58()}`);
