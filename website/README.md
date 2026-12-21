# WishTree website

Start in `public/index.html`. Wire `wallet()` and `createCoin()` to the existing launchpad client in `../client/`. Preserve relative asset URLs. Serve `public/` at the origin root for local preview.

`public/fees.js` reads settled lamport totals from `/api/charity-transfers`. The original Sites implementation is in `worker/index.js` and `drizzle/`. Port persistence and owner authentication to the target backend. Sites injects identity headers; do not trust client-supplied headers on Vercel. The worker expects `OWNER_EMAIL_SHA256` for owner access.

To validate the original worker bundle locally, copy `.openai/hosting.example.json` to `.openai/hosting.json`, run `bash scripts/build.sh`, then run `node scripts/validate-artifact.mjs`.
