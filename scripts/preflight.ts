// Read-only go-live check. Signs nothing and spends nothing. Run with the production environment variables:
//   npm run preflight
// Set SIMULATE_WALLET to any funded public address to also dry-run a complete launch against the live programs.
import { Keypair } from '@solana/web3.js';
import { shareholdersFor } from '../shared/fees.js';
import { checkLaunchTransaction, donationShares } from '../shared/pump.js';
import { configProblems, readEnv } from '../server/env.js';
import { compile, launchInstructions, launchTable } from '../server/pump.js';
import { chainProblems } from '../server/readiness.js';
import { JsonRpc } from '../server/rpc.js';

const env = readEnv(); const problems: string[] = configProblems(env).filter((p) => p !== 'launch_disabled').map((p) => `Configuration: ${p}`);
console.log(`Network: ${env.network}. Launches are ${env.launchEnabled ? 'ENABLED' : 'disabled'}.`);
const direct = env.network === 'mainnet-beta';
if (env.rpcUrl && env.lookupTable && (direct || (env.treasury && env.operations))) {
  const rpc = new JsonRpc(env.rpcUrl); problems.push(...(await chainProblems(env, rpc)).map((p) => `Chain: ${p}`));
  const wallet = process.env.SIMULATE_WALLET;
  if (wallet && !problems.length) {
    const mint = Keypair.generate().publicKey.toBase58();
    const spec = { direct, wallet, mint, name: 'WishTree Preflight', ticker: 'PREFLT', metadataUri: `${env.siteUrl}/api/asset/0000000000000000000000.json`, shareholders: direct ? donationShares(mint) : shareholdersFor('community', { treasury: env.treasury!, operations: env.operations!, creator: wallet }), lookupTable: env.lookupTable };
    const tx = compile(wallet, (await rpc.getLatestBlockhash()).blockhash, await launchInstructions(spec), { units: env.computeUnitLimit, microLamports: 0, table: launchTable(env.lookupTable) });
    const refused = checkLaunchTransaction(tx, spec); const [a] = await rpc.getAccounts([wallet]); const sim = await rpc.simulate(Buffer.from(tx.serialize()).toString('base64'), [wallet]);
    if (refused) problems.push(`Validator: ${refused}`); if (sim.err) problems.push(`Simulation: ${JSON.stringify(sim.err)} ${sim.logs.slice(-3).join(' | ')}`); 
    else console.log(`Launch dry run OK: ${tx.serialize().length} bytes, ${sim.unitsConsumed} compute units, ${((a?.lamports ?? 0) - (sim.lamports[0] ?? 0)) / 1e9} SOL.`);
  } else if (!wallet && direct) problems.push('Set SIMULATE_WALLET to a funded public address for mainnet.');
  else if (!wallet) console.log('Launch dry run skipped (set SIMULATE_WALLET).');
}
if (problems.length) { console.error(problems.map((p) => `FAIL ${p}`).join('\n')); process.exit(1); }
console.log('Preflight passed.');
