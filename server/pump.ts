// Builds unsigned transactions with the official SDK. Every result is then re-checked by shared/pump.ts,
// which does not use the SDK.
import { createRequire } from 'node:module';
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { DONATIONS, LAUNCH_TABLE_ADDRESSES, type LaunchSpec } from '../shared/pump.js';

const require = createRequire(import.meta.url);
// The SDK's ESM build fails under Node ("Named export 'BN' not found"), so its CommonJS build is loaded.
let mod: typeof import('@pump-fun/pump-sdk') | null = null;
export const sdk = () => (mod ??= require('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk'));

export const launchTable = (address: string) => new AddressLookupTableAccount({
  key: new PublicKey(address), state: { addresses: LAUNCH_TABLE_ADDRESSES.map((a) => new PublicKey(a)), authority: undefined, deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0 },
});

export async function launchInstructions(s: LaunchSpec): Promise<TransactionInstruction[]> {
  const { PUMP_SDK } = sdk();
  const creator = new PublicKey(s.wallet); const mint = new PublicKey(s.mint);
  return [
    await PUMP_SDK.createV2Instruction({ mint, name: s.name, symbol: s.ticker, uri: s.metadataUri, creator, user: creator, mayhemMode: false }),
    ...(s.direct ? await Promise.all(DONATIONS.map(({config}) =>
      PUMP_SDK.createDonationFeePda({ coinCreator: creator, mint, configId: new PublicKey(config) }))) : []),
    await PUMP_SDK.createFeeSharingConfig({ creator, mint, pool: null }),
    await PUMP_SDK.updateFeeShares({ authority: creator, mint, currentShareholders: [creator], newShareholders: s.shareholders.map((h) => ({ address: new PublicKey(h.address), shareBps: h.shareBps })), bondingCurveComplete: false }),
  ];
}

export function compile(payer: string, blockhash: string, ixs: TransactionInstruction[], o: { units: number; microLamports: number; table?: AddressLookupTableAccount }): VersionedTransaction {
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: o.units }), ...(o.microLamports > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: o.microLamports })] : [])];
  return new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message(o.table ? [o.table] : []));
}
