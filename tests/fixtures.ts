import { crc32, deflateSync } from 'node:zlib';
import { Keypair } from '@solana/web3.js';
import type { Env } from '../server/env';
export function png(w = 128, h = 128, extra: [string, Buffer][] = []): Buffer {
  const chunk = (t: string, d: Buffer) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra.map(([t, d]) => chunk(t, d)), chunk('IDAT', deflateSync(Buffer.alloc(h * (1 + w * 3)))), chunk('IEND', Buffer.alloc(0))]);
}
export const pngUrl = (b = png()) => `data:image/png;base64,${b.toString('base64')}`;
export const key = () => Keypair.generate().publicKey.toBase58();
export function testEnv(o: Partial<Env> = {}): Env {
  const treasury = o.treasury ?? key();
  return { network: 'localnet', siteUrl: 'https://wishtree.fun', rpcUrl: 'http://127.0.0.1:1', supabaseUrl: 'http://db', supabaseKey: 'k', dbSecret: 's', treasury, operations: key(), treasuryApproved: treasury, lookupTable: key(), launchEnabled: true, collectionEnabled: false, collectorSecret: null, minCollectLamports: 1_000_000n, priorityMicroLamports: 0, computeUnitLimit: 500_000, adminToken: 'a'.repeat(40), cronSecret: 'c'.repeat(40), allowedOrigins: [], charityName: null, officialPartner: false, ...o, donateApi: o.donateApi ?? 'http://127.0.0.1:9', direct: o.direct ?? (o.network === 'mainnet-beta' || o.treasury === null) };
}
export const TOKEN = { name: 'Sleigh Bells', ticker: 'SLEIGH', description: 'A test coin' };
