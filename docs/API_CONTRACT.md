# WishTree API contract

For the frontend. All routes are same-origin under `/api`, return JSON, and are typed in `shared/api-types.ts`.

## Quick start

Everything is wrapped in `client/`, which works with any framework.

```ts
import { createApi, connectWallet, startLaunch, buildLaunch, signAndSubmit, trackLaunch, loadInterrupted, imageToPng } from '../client';

const api = createApi();

// Public addresses compiled into the page. See "Independent wallet check".
const pinned = { direct: true, lookupTable: import.meta.env.VITE_LOOKUP_TABLE } as const; // same on devnet and mainnet

const wallet = await connectWallet('phantom', { onChange: () => resetLaunchScreen() });
const session = await startLaunch(api, pinned, wallet.address, { name, ticker, description }, await imageToPng(file));
const { built, tx } = await buildLaunch(api, pinned, session);   // already checked against `pinned`
// Show built.fees, built.total and built.shareholders. Continue only when the user agrees.
await signAndSubmit(api, session, wallet, tx);
const result = await trackLaunch(api, session.prepared.launchId, (p) => setMessage(p.message));
// result.nextAction: 'done' (show result.pumpUrl), 'build_and_sign' (buildLaunch again) or 'start_over'
```

On page load, check for an unfinished launch:

```ts
const left = loadInterrupted();
if (left) trackLaunch(api, left.launchId, update);
```

If that ends in `build_and_sign` after a reload, the throwaway coin key is gone. Call `startLaunch` again; nothing was charged.

## Rules the interface must follow

1. **Never call accrued or collected money a donation.** Use these labels:

   | Field | Say | Never say |
   |---|---|---|
   | `charityAccrued` | "Set aside for charity" | "Donated" |
   | `charityCollected` | "Paid into the charity escrows" | "Donated" |
   | `donated` / `byCharity[].forwarded` | "Sent to donate.gg for Marine Toys for Tots / Make-A-Wish America" | "Received by the charity" |
   | `byCharity[].waiting` | "Waiting in the escrow" | |
   | `donationsConfirmed` | "Confirmed by receipt" (stays 0 in direct mode; donate.gg handles receipts) | |

   Say that donate.gg converts the SOL and pays the charities, and keeps a processing fee. Do not write "100% to charity".

2. **`null` means unknown.** Show a dash, not zero.
3. **Show the fee list before signing**: `built.fees`, `built.total` and the two 50% charity escrows. The same split is used on devnet and mainnet.
4. **Show `feeSharing.status`.** `changed` means the coin no longer sends 100% to charity; drop its verified badge.
5. **Show `transparency.charity.disclosure`.** Use `beneficiaries` for the intended allocation, avoid charity logos, and do not say "official partner" unless `officialPartner` is `true`.
6. **Never show sample numbers** as if they were real. Before launch, real values are zero.
7. Nothing is live until `state` is `verified`. `confirmed` is not enough.

## Independent wallet check

`buildLaunch` proves the transaction is the expected one before the wallet opens. That protects users even if the server is hacked, but only if the pinned lookup table comes from the **frontend build**; the two charity configs are compiled into the client library itself, not from `/api/launch/status`. Use `status` to decide whether launches are open, nothing else.

## Endpoints

| Method and path | Body or query | Returns | Cached |
|---|---|---|---|
| GET `/launch/status` | | `LaunchStatusResponse` | 10 s |
| POST `/launch/prepare` | `PrepareRequest` (up to 1.5 MB) | `PrepareResponse` | |
| POST `/launch/build` | `BuildRequest` | `BuildResponse` | |
| POST `/launch/submit` | `SubmitRequest` | `LaunchProgress` | |
| POST `/launch/progress` | `ProgressRequest` | `LaunchProgress` | |
| POST `/launch/recover` | `RecoverRequest` | `LaunchProgress` | |
| GET `/tokens` | `sort`, `search`, `limit` (1-100), `offset` | `TokenListResponse` | 15 s |
| GET `/tokens/{mint}` | | `TokenView` | 15 s |
| GET `/impact` | | `ImpactResponse` | 30 s |
| GET `/leaderboard` | `limit` (1-100) | `LeaderboardResponse` | 30 s |
| GET `/transparency` | | `TransparencyResponse` | 30 s |
| GET `/asset/{id}` | | coin image or metadata | 1 year |
| POST `/collect/build` | `CollectBuildRequest` | `CollectBuildResponse` | |

`launchId` is a secret that controls the launch. Keep it in the browser that started it, and never put it in a URL or analytics.

`/launch/progress` and `/launch/recover` are safe to poll (every 3 seconds is fine) and keep working while launches are paused.

`/collect/build` is optional: a "deliver these fees to charity" button any visitor can press. They pay only the network fee, and the program pays the locked recipients.

Admin and cron routes are in [OPERATIONS.md](OPERATIONS.md). The frontend must not call them.

## Examples

Addresses and amounts below are placeholders, not real activity.

```jsonc
// POST /api/launch/prepare
{ "mint": "<new coin address from the browser>", "wallet": "<wallet>", "token": { "name": "Sleigh Bells", "ticker": "SLEIGH", "description": "Ring ring" }, "image": "data:image/png;base64,..." }
// 200
{ "launchId": "<secret>", "token": { "name": "Sleigh Bells", "ticker": "SLEIGH", "description": "Ring ring" },
  "metadataUri": "https://wishtree.fun/api/asset/<id>.json", "imageUrl": "https://wishtree.fun/api/asset/<id>.png", "expiresAt": "2026-12-20T09:00:00.000Z",
  "shareholders": [{ "address": "<Toys for Tots escrow of this mint>", "shareBps": 5000 }, { "address": "<Make-A-Wish escrow of this mint>", "shareBps": 5000 }] }

// POST /api/launch/progress  { "launchId": "<secret>" }
{ "state": "submitted", "nextAction": "wait", "message": "Sent to Solana. Waiting for it to land.", "mint": "<mint>", "signature": "<signature>",
  "mintLocked": false, "feeSharing": null, "pumpUrl": null, "verifiedAt": null }

// GET /api/impact, before any launch
{ "creatorFeesAccrued": { "lamports": "0", "sol": 0 }, "charityAccrued": { "lamports": "0", "sol": 0 }, "charityCollected": { "lamports": "0", "sol": 0 },
  "charityAllocation": { "marineToysForTots": { "lamports": "0", "sol": 0 }, "makeAWishAmerica": { "lamports": "0", "sol": 0 }, "carried": { "lamports": "0", "sol": 0 } },
  "byCharity": [{ "name": "Marine Toys for Tots Foundation", "forwarded": { "lamports": "0", "sol": 0 }, "waiting": { "lamports": "0", "sol": 0 } },
                { "name": "Make-A-Wish America", "forwarded": { "lamports": "0", "sol": 0 }, "waiting": { "lamports": "0", "sol": 0 } }], "escrowAsOf": null,
  "donated": { "lamports": "0", "sol": 0 }, "donationsConfirmed": { "lamports": "0", "sol": 0 }, "treasuryBalance": null, "verifiedLaunches": 0,
  "donations": [], "updatedAt": "2026-12-20T08:00:00.000Z", "pendingFeesAsOf": null }

// Any error
{ "error": "invalid_input", "message": "Some details need fixing.", "fields": { "ticker": "That ticker is reserved and cannot be used." } }
```

## Errors

`message` is written for users and can be shown as is. `fields` maps form fields to messages.

| Code | Status | Do |
|---|---|---|
| `invalid_input` | 400 | Show `fields` beside the inputs |
| `launches_closed` | 503 | Show the closed state (`reasons` is for admins) |
| `launch_expired` | 410 | After submit: `buildLaunch` again. After build: start over |
| `already_submitted` | 409 | Call progress |
| `mint_locked` | 409 | Rebuild with the same session |
| `mint_taken`, `conflict` | 409 | Call progress, then start over if needed |
| `insufficient_funds` | 402 | Ask for more SOL |
| `cost_too_high`, `network_rejected` | 502 | Offer to try again |
| `transaction_rejected`, `bad_signature`, `wallet_modified_transaction` | 400 | Stop; build again |
| `nothing_to_collect` | 409 | Hide the deliver button |
| `rate_limited` | 429 | Wait 10 seconds |
| `chain_unavailable` | 503 | Keep polling; nothing is lost |
| `not_found` | 404 | |
| `not_configured` | 503 | Treat as closed |
| `unauthorized`, `origin`, `method`, `content_type`, `bad_json`, `bad_request`, `too_large`, `internal` | 400-500 | Integration bug or server fault |

The client adds `offline` and `timeout`.

## Input limits

Name 2-32 characters and at most 32 bytes. Ticker 2-10 letters or numbers. Description up to 280 characters. Links `https` only. Image PNG, 64-2048 px, up to 1 MB (`imageToPng` converts anything). "WishTree", "WISH" and charity names are reserved. `LIMITS` and `sanitizeToken` from `client/` give the same answers as the server.

## Hosting notes for the frontend

- A Vite app (or any static build) in this repo works as is. Add its build command and output folder to `vercel.json`, and make any single-page fallback skip `/api/`.
- Next.js does not serve a root `api/` folder. If you use it, add one catch-all route that forwards to `createHandler()` from `server/router.ts`.
- Keep `buffer` available in the browser bundle: `@solana/web3.js` needs it.

## Types

Generated from `shared/api-types.ts`. Import them; do not copy them.

```ts
// Typed contract between the WishTree backend and any frontend. Documented in docs/API_CONTRACT.md.
import type { FieldErrors, TokenInput } from './input.js';
import type { LaunchKind, Shareholder } from './fees.js';
export type { FieldErrors, TokenInput, LaunchKind, Shareholder };

/** Money is always both exact (lamports, as a decimal string) and convenient (SOL, as a number). */
export interface Amount { lamports: string; sol: number }
export type Network = 'devnet' | 'mainnet-beta' | 'localnet';

export type ErrorCode =
  | 'bad_request' | 'bad_json' | 'content_type' | 'too_large' | 'invalid_input' | 'unauthorized' | 'origin' | 'not_found' | 'method'
  | 'rate_limited' | 'launches_closed' | 'launch_expired' | 'already_submitted' | 'mint_taken' | 'mint_locked' | 'transaction_rejected'
  | 'wallet_modified_transaction' | 'bad_signature' | 'insufficient_funds' | 'network_rejected' | 'cost_too_high' | 'nothing_to_collect'
  | 'chain_unavailable' | 'not_configured' | 'conflict' | 'internal';
export interface ApiErrorBody { error: ErrorCode; message: string; fields?: FieldErrors; reasons?: BlockedReason[] }

export type BlockedReason =
  | 'legacy_fee_config' | 'launch_disabled' | 'launch_paused' | 'no_database' | 'no_rpc' | 'no_site_url' | 'no_treasury' | 'no_operations_wallet' | 'wallets_overlap'
  | 'no_lookup_table' | 'treasury_not_approved' | 'chain_check_failed';

// ---- launchpad ------------------------------------------------------------------------------------------
export interface LaunchStatusResponse {
  open: boolean; network: Network; reasons: BlockedReason[]; message: string;
  /** Pin these in the frontend build too; see "Independent wallet check" in the contract. */
  feeWallets: { treasury: string | null; operations: string | null };
  lookupTable: string | null;
  allocation: { charityBps: number; creatorBps: number; operationsBps: number };
}
export interface PrepareRequest { mint?: string; wallet: string; token: TokenInput; image: string /* data:image/png;base64,... */; kind?: LaunchKind }
export interface PrepareResponse { launchId: string /* secret: keep in this browser only */; token: TokenInput; metadataUri: string; imageUrl: string; expiresAt: string; shareholders: Shareholder[] }
export interface BuildRequest { launchId: string; mint: string }
export interface FeeLine { label: string; amount: Amount; note: string }
export interface BuildResponse {
  transaction: string /* base64, unsigned v0 */; mint: string; lookupTable: string; shareholders: Shareholder[];
  fees: FeeLine[]; total: Amount; lastValidBlockHeight: number;
}
export interface SubmitRequest { launchId: string; transaction: string /* base64, fully signed */ }
export interface ProgressRequest { launchId: string }
export interface RecoverRequest { mint: string }

export type LaunchState = 'prepared' | 'built' | 'submitted' | 'confirmed' | 'verified' | 'expired' | 'failed';
/** What the UI should do next. */
export type NextAction = 'build_and_sign' | 'wait' | 'done' | 'start_over';
export interface LaunchProgress {
  state: LaunchState; nextAction: NextAction; message: string; mint: string | null; signature: string | null;
  /** When true a rebuild must reuse the same coin address. */
  mintLocked: boolean;
  feeSharing: FeeSharingView | null; pumpUrl: string | null; verifiedAt: string | null;
}

// ---- tokens ----------------------------------------------------------------------------------------------
export type FeeSharingStatus = 'verified' | 'changed';
export interface FeeSharingView {
  status: FeeSharingStatus; configAddress: string; authorityRevoked: boolean; shareholders: Shareholder[]; checkedAt: string; reason: string | null;
}
export interface TokenView {
  mint: string; kind: LaunchKind; name: string; ticker: string; description: string; imageUrl: string; website: string | null; x: string | null; telegram: string | null;
  creatorWallet: string; createdAt: string; launchSignature: string; pumpUrl: string;
  /** null means "not known right now"; never shown as zero. */
  market: { marketCapSol: number | null; marketCapUsd: number | null; volume24hUsd: number | null; bondingProgressPct: number | null; graduated: boolean | null; updatedAt: string | null };
  charity: { accrued: Amount | null; collected: Amount; pending: Amount | null };
  feeSharing: FeeSharingView;
}
export interface TokenListResponse { tokens: TokenView[]; total: number; limit: number; offset: number; updatedAt: string }
export type TokenSort = 'newest' | 'charity' | 'market_cap' | 'volume';

// ---- impact ----------------------------------------------------------------------------------------------
export interface DonationView {
  signature: string; amount: Amount; destination: string; charity: string; sentAt: string | null;
  status: 'sent' | 'receipt_confirmed'; receipt: { reference: string; url: string | null; receivedAt: string } | null; explorerUrl: string;
}
export interface ImpactResponse {
  /** 1. All creator fees earned by verified tokens, collected or not. */
  creatorFeesAccrued: Amount;
  /** 2. The charity share of (1). NOT money donated. */
  charityAccrued: Amount;
  /** 3. Paid out of Pump into the charity escrows (direct mode) or the treasury (legacy). */
  charityCollected: Amount;
  /** Per charity share of (3). Direct mode reads the real amounts from the escrows. */
  charityAllocation: { marineToysForTots: Amount; makeAWishAmerica: Amount; carried: Amount };
  /** Per charity, from each coin's escrow: forwarded to donate.gg (on-chain running total) and still waiting. */
  byCharity: { name: string; forwarded: Amount; waiting: Amount }[];
  escrowAsOf: string | null;
  /** 4. Sent on-chain to the charity: forwarded to donate.gg's relay (direct mode) plus recorded treasury donations (legacy). */
  donated: Amount;
  /** 5. The part of (4) backed by a receipt from the charity. */
  donationsConfirmed: Amount;
  treasuryBalance: Amount | null; verifiedLaunches: number; donations: DonationView[]; updatedAt: string; pendingFeesAsOf: string | null;
}
export interface LeaderboardEntry { rank: number; mint: string; name: string; ticker: string; imageUrl: string; charityCollected: Amount; payouts: number; pumpUrl: string }
export interface LeaderboardResponse { rankedBy: 'charity_collected'; entries: LeaderboardEntry[]; updatedAt: string }

export interface CollectionView { signature: string; mint: string; total: Amount; charity: Amount; creator: Amount; operations: Amount; at: string | null; explorerUrl: string }
export interface TransparencyResponse {
  network: Network;
  wallets: { treasury: string | null; operations: string | null };
  beneficiaries: { name: string; shareBps: number }[];
  charity: { name: string | null; officialPartner: boolean; disclosure: string };
  allocation: Record<LaunchKind, { charityBps: number; creatorBps: number; operationsBps: number }>;
  feeSharing: { program: string; verifiedTokens: number; changedTokens: number; howToVerify: string; caveat: string };
  collections: CollectionView[]; donations: DonationView[];
  /** Treasury outflows that are not recorded as donations. Should normally be zero. */
  otherOutflows: Amount; updatedAt: string;
}

// ---- collection ------------------------------------------------------------------------------------------
export interface CollectBuildRequest { mint: string; payer: string }
export interface CollectBuildResponse { transaction: string; mint: string; pending: Amount; lastValidBlockHeight: number }
```
