// Strict PNG intake: checks the structure and drops every non-essential chunk (text, EXIF, trailing data).
import { crc32 } from 'node:zlib';
import { LIMITS } from '../shared/input.js';
const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'sRGB', 'gAMA', 'cHRM']);

export function cleanPng(dataUrl: unknown): Uint8Array | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return null;
  const b64 = dataUrl.slice(22);
  if (b64.length > Math.ceil((LIMITS.imageBytes * 4) / 3) + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const b = Buffer.from(b64, 'base64');
  if (b.length < 57 || !b.subarray(0, 8).equals(MAGIC)) return null;
  const out = [MAGIC]; let o = 8; let first = true; let idat = false;
  while (o + 12 <= b.length) {
    const len = b.readUInt32BE(o); const end = o + 12 + len; const type = b.toString('latin1', o + 4, o + 8);
    if (end > b.length || crc32(b.subarray(o + 4, o + 8 + len)) !== b.readUInt32BE(o + 8 + len)) return null;
    if (first) {
      if (type !== 'IHDR' || len !== 13) return null;
      const w = b.readUInt32BE(o + 8); const h = b.readUInt32BE(o + 12);
      if (Math.min(w, h) < LIMITS.imageMin || Math.max(w, h) > LIMITS.imageMax) return null;
      first = false;
    } else if (type === 'IHDR') return null;
    if (KEEP.has(type)) out.push(b.subarray(o, end));
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return idat ? new Uint8Array(Buffer.concat(out)) : null;
    o = end;
  }
  return null;
}
