import { it,expect } from 'vitest';
import { key } from '../fixtures';
import { launchTable, compile, launchInstructions } from '../../server/pump';
import { donationShares, checkLaunchTransaction } from '../../shared/pump';
it('validates both mainnet charity escrows and equal shares against the SDK', async () => {
  const mint=key(),wallet=key(),lookupTable=key();
  const spec={direct:true,mint,wallet,lookupTable,shareholders:donationShares(mint),name:'W'.repeat(32),ticker:'T'.repeat(10),metadataUri:'https://wishtree-beta.vercel.app/api/asset/abcdefghijklmnopqrstuv.json'};
  const ix=await launchInstructions(spec);
  const tx=compile(wallet,key(),ix,{units:400000,microLamports:10000,table:launchTable(lookupTable)});
  expect(checkLaunchTransaction(tx,spec)).toBeNull();
  console.log('Launch transaction bytes:',tx.serialize().length);
  expect(tx.serialize().length).toBeLessThanOrEqual(1232);
  expect(checkLaunchTransaction(tx,{...spec,shareholders:donationShares(key())})).toMatch(/destinations/);
  for(const i of [2,3,5]){
    const d=tx.message.compiledInstructions[i+1].data;
    d[0]^=1;
    expect(checkLaunchTransaction(tx,spec)).not.toBeNull();
    d[0]^=1;
  }
});
import {configProblems} from '../../server/env';
import {testEnv} from '../fixtures';
it('prevents mixed treasury and direct mainnet routing and requires the table',()=>{
 const env=testEnv({network:'mainnet-beta'});
 expect(configProblems(env)).toContain('legacy_fee_config');
 const direct={...env,treasury:null,operations:null,treasuryApproved:null};
 expect(configProblems(direct)).toEqual([]);
 expect(configProblems({...direct,lookupTable:null})).toContain('no_lookup_table');
 expect(configProblems({...direct,launchEnabled:false})).toContain('launch_disabled');
});

import { DONATIONS as D, expectedCrank, decodeDonationEscrow, escrowWaiting, ESCROW_RENT_LAMPORTS } from '../../shared/pump';
import { forwardInstructions } from '../../server/donate';
it('rebuilds the forward instruction independently and refuses anything else', async () => {
  for (let n = 0; n < 5; n++) {
    const mint = key(), payer = key();
    const ixs = await forwardInstructions(mint, payer, [0, 1]);
    ixs.forEach((ix, j) => { const w = expectedCrank(mint, D[j].config, payer); expect(ix.keys.map((k) => k.pubkey.toBase58())).toEqual(w.accounts); expect(Buffer.from(ix.data)).toEqual(Buffer.from(w.data)); });
    // The escrow forwarded is always this coin's own escrow for that charity, and the relay is donate.gg's.
    expect(ixs[0].keys[8].pubkey.toBase58()).toBe(donationShares(mint)[0].address);
    expect(ixs[1].keys[8].pubkey.toBase58()).toBe(donationShares(mint)[1].address);
    expect(ixs[0].keys[11].pubkey.toBase58()).toBe('RLAYHr9TRFcKB2ubYQhspcnXiaGpaVzNQvHytt47RZu');
  }
});
it('reads escrow accounts strictly', () => {
  const d = new Uint8Array(218); d.set([246, 197, 96, 9, 193, 30, 93, 115]); new DataView(d.buffer).setBigUint64(138, 123n, true);
  expect(decodeDonationEscrow(d)?.totalDonated).toBe(123n);
  const bad = d.slice(); bad[0] ^= 1; expect(decodeDonationEscrow(bad)).toBeNull();
  expect(escrowWaiting({ lamports: ESCROW_RENT_LAMPORTS - 1 }, null)).toBe(0n);
  const wsol = new Uint8Array(165); new DataView(wsol.buffer).setBigUint64(64, 7n, true);
  expect(escrowWaiting({ lamports: ESCROW_RENT_LAMPORTS + 10 }, { data: wsol })).toBe(17n);
});

import { checkDevBuyTransaction } from '../../shared/pump';
import { ComputeBudgetProgram, PublicKey as PK, SystemProgram, TransactionInstruction } from '@solana/web3.js';
it('refuses any dev buy that is not a plain buy of this coin for this wallet', async () => {
  const { compile: comp } = await import('../../server/pump');
  const sdk = (await import('node:module')).createRequire(import.meta.url)('@pump-fun/pump-sdk');
  const BN = (await import('node:module')).createRequire(import.meta.url)('bn.js');
  const mint = key(), wallet = key(), lamports = 500_000_000n;
  // Build the buy exactly as the server does, from an offline curve (the instruction layout does not depend on live data).
  const curve = { virtualTokenReserves: new BN('1073000000000000'), virtualQuoteReserves: new BN('30000000000'), virtualSolReserves: new BN('30000000000'), realTokenReserves: new BN('793100000000000'), realQuoteReserves: new BN(0), realSolReserves: new BN(0), tokenTotalSupply: new BN('1000000000000000'), complete: false, creator: PK.default, isMayhemMode: false, isCashbackCoin: false, quoteMint: PK.default };
  const ixs = await sdk.PUMP_SDK.buyExactQuoteInV3Instructions({ bondingCurve: curve, associatedUserAccountInfo: null, mint: new PK(mint), user: new PK(wallet), amount: new BN(1000), quoteAmount: new BN(lamports.toString()), slippage: 15 });
  const make = (list: TransactionInstruction[]) => comp(wallet, key(), list, { units: 250_000, microLamports: 0 });
  const ok = make(ixs);
  expect(checkDevBuyTransaction(ok, { wallet, mint, lamports })).toBeNull();
  expect(checkDevBuyTransaction(ok, { wallet, mint, lamports: lamports + 1n })).toMatch(/amount/);
  expect(checkDevBuyTransaction(ok, { wallet, mint: key(), lamports })).not.toBeNull();
  expect(checkDevBuyTransaction(ok, { wallet: key(), mint, lamports })).not.toBeNull();
  expect(checkDevBuyTransaction(make([...ixs, SystemProgram.transfer({ fromPubkey: new PK(wallet), toPubkey: new PK(key()), lamports: 1 })]), { wallet, mint, lamports })).toMatch(/unexpected program/);
  expect(checkDevBuyTransaction(make([...ixs, ...ixs.slice(-1)]), { wallet, mint, lamports })).toMatch(/exactly one/);
  expect(checkDevBuyTransaction(ok, { wallet, mint, lamports: 6_000_000_000n })).toMatch(/5 SOL/);
  // Wallet-added guards are accepted only after signing, never in what WishTree builds.
  const guard = new TransactionInstruction({ programId: new PK('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'), keys: [], data: Buffer.from([1]) });
  const guarded = make([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }), ...ixs, guard]);
  expect(checkDevBuyTransaction(guarded, { wallet, mint, lamports })).toMatch(/unexpected program/);
  expect(checkDevBuyTransaction(guarded, { wallet, mint, lamports, walletGuards: true })).toBeNull();
  // A wallet's own high price is fine while the total stays under 0.01 SOL; above that it is refused.
  const pricey = (price: number, units: number) => make([ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }), ...ixs]);
  expect(checkDevBuyTransaction(pricey(20_000_000, 250_000), { wallet, mint, lamports, walletGuards: true })).toBeNull();
  expect(checkDevBuyTransaction(pricey(20_000_000, 250_000), { wallet, mint, lamports })).not.toBeNull();
  expect(checkDevBuyTransaction(pricey(50_000_000, 250_000), { wallet, mint, lamports, walletGuards: true })).toMatch(/too high/);
});
