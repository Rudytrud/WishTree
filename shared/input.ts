// Input rules and sanitisation, shared by the browser and the server. The server always re-applies them.
import { PublicKey } from '@solana/web3.js';

export const LIMITS = { name: 32, ticker: 10, tickerMin: 2, description: 280, url: 200, imageBytes: 1_000_000, imageMin: 64, imageMax: 2048 } as const;

export interface TokenInput { name: string; ticker: string; description: string; website?: string; x?: string; telegram?: string }
export type FieldErrors = Record<string, string>;

// Control, zero-width, bidi and other invisible characters that can be used to spoof a name.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff\u{e0000}-\u{e0fff}]/gu;

export function cleanText(s: unknown, max: number): string {
  if (typeof s !== 'string') return '';
  const t = s.slice(0, 4000).normalize('NFC').replace(/[\ud800-\udfff]/gu, '').replace(INVISIBLE, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, max).join('').trim();
}
export const cleanTicker = (s: unknown): string => (typeof s === 'string' ? s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, LIMITS.ticker) : '');

/** https links only, no credentials. '' when empty, null when invalid. */
export function cleanUrl(s: unknown): string | null {
  if (s == null || s === '') return '';
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!t) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.')) return null;
    const out = u.toString();
    return out.length <= LIMITS.url && /^[\x21-\x7e]+$/.test(out) ? out : null;
  } catch { return null; }
}
const handle = (s: unknown, url: RegExp, bare: RegExp, base: string): string | null => {
  if (s == null || s === '') return '';
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!t) return '';
  const m = t.match(url) ?? t.match(bare);
  return m ? base + m[1] : null;
};
export const cleanX = (s: unknown) => handle(s, /^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})\/?$/i, /^@?([A-Za-z0-9_]{1,15})$/, 'https://x.com/');
export const cleanTelegram = (s: unknown) => handle(s, /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z0-9_+]{3,64})\/?$/i, /^@?([A-Za-z0-9_]{5,32})$/, 'https://t.me/');

/** Names reserved for the official token, and charity marks that nobody may use without authorisation. */
const RESERVED_TICKERS = new Set(['WISH', 'WISHTREE']);
const PROTECTED = /wishtree|toysfortots|toys4tots|marinecorps|marinetoys|usmc/;
const fold = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');

export function sanitizeToken(input: Partial<TokenInput> | undefined, opts: { official?: boolean } = {}): { token: TokenInput; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const name = cleanText(input?.name, LIMITS.name);
  const ticker = cleanTicker(input?.ticker);
  const description = cleanText(input?.description, LIMITS.description);
  const website = cleanUrl(input?.website); const x = cleanX(input?.x); const telegram = cleanTelegram(input?.telegram);
  if (Array.from(name).length < 2) errors.name = 'Name needs at least 2 characters.';
  else if (new TextEncoder().encode(name).length > LIMITS.name) errors.name = 'Name is too long once encoded. Use fewer emoji or accented letters.';
  else if (!opts.official && PROTECTED.test(fold(name))) errors.name = 'That name is reserved and cannot be used.';
  if (ticker.length < LIMITS.tickerMin) errors.ticker = `Ticker needs ${LIMITS.tickerMin} to ${LIMITS.ticker} letters or numbers.`;
  else if (!opts.official && (RESERVED_TICKERS.has(ticker) || PROTECTED.test(ticker.toLowerCase()))) errors.ticker = 'That ticker is reserved and cannot be used.';
  if (!description) errors.description = 'Add a short description.';
  if (website === null) errors.website = 'Use a full https:// link.';
  if (x === null) errors.x = 'Use an X handle or an x.com link.';
  if (telegram === null) errors.telegram = 'Use a Telegram handle or a t.me link.';
  return { token: { name, ticker, description, ...(website ? { website } : {}), ...(x ? { x } : {}), ...(telegram ? { telegram } : {}) }, errors };
}

export function isPubkey(s: unknown): s is string {
  if (typeof s !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try { return new PublicKey(s).toBase58() === s; } catch { return false; }
}
/** A wallet that can actually sign (program-derived addresses cannot). */
export const isWallet = (s: unknown): s is string => isPubkey(s) && PublicKey.isOnCurve(new PublicKey(s).toBytes());
export const isSignature = (s: unknown): s is string => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s);
