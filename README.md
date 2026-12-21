# WishTree backend

Mainnet builds route creator fees to two mint-specific charity escrows, 50% for Marine Toys for Tots and 50% for Make-A-Wish America. The creator and operations receive zero. The test network uses a single test treasury. Track actual settlement separately from the configured split.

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
