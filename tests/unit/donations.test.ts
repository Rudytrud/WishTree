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
