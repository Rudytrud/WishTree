# WishTree backend

Every coin launched on WishTree locks 100% of its Pump.fun creator fees on-chain: 50% to Marine Toys for Tots Foundation and 50% to Make-A-Wish America, through Pump's own Charity Coins donation escrows and donate.gg. The launcher and WishTree receive nothing. A daily job pays waiting fees into the escrows and forwards them to donate.gg; anyone can do the same at any time. donate.gg converts to USD, keeps a processing fee (reported as 10% for Pump.fun charity coins) and pays the charities. See docs/OPERATIONS.md.

**Status: launches are off.** Nothing has run on mainnet. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for what is left.

| Folder | What it is |
|---|---|
| `client/` | Typed client for the frontend: API calls, wallet connection, the full launch flow |
| `shared/` | Code both sides run: fee policy, input rules, API types and the independent transaction validator |
| `server/`, `api/` | Backend. One Vercel function (`api/index.ts`) serves every `/api` route |
| `supabase/migrations/` | Database schema |
| `scripts/` | `lookup-table` (one-time setup) and `preflight` (read-only go-live check) |
| `docs/` | [API contract](docs/API_CONTRACT.md) · [Security review](docs/SECURITY_REVIEW.md) · [Deployment and mainnet requirements](docs/DEPLOYMENT.md) · [Operations](docs/OPERATIONS.md) · [Research](docs/RESEARCH.md) · [Test results](docs/TEST_RESULTS.md) |

```
npm ci
npm test                   # unit and hostile-transaction tests
npm run test:integration   # needs PostgreSQL installed locally
npm run test:chain         # needs internet: local fork of Solana devnet, free test SOL
```

Frontend work goes in `src/` or `app/`. Do not edit `shared/fees.ts` or `shared/pump.ts` from the frontend: they decide where the money goes.

Adapted from the launch code in `Rudytrud/Launchpad-base` (commit `c7242b1`), which was not modified. No game code or assets were carried over.
