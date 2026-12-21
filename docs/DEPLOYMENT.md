# Deployment and mainnet requirements

## Set up (devnet first)

1. **GitHub.** Push this folder to `Rudytrud/WishTree`. The included workflow runs all tests, plus the full suite against a local copy of **mainnet's** programs. Both must pass before mainnet.
2. **Supabase.** Done 20 December 2026, in a project shared with another app. WishTree has its own private schema (`wishtree`), its own `wt_*` functions and its own secret. Pausing that project takes WishTree down too. Move it to its own project before large volume.
   To set it up elsewhere, run `supabase/migrations/0001_wishtree.sql`, generate a secret with `openssl rand -hex 32`, then store only its hash:
   ```sql
   insert into wishtree.secrets (name, sha256_hex) values ('server', encode(sha256(convert_to('<DB_SECRET>', 'UTF8')), 'hex'));
   ```
   Tables are in a private schema with row-level security. Do not add `wishtree` to the API's exposed schemas.
3. **Lookup table.** `SOLANA_RPC_URL=... PAYER_KEYPAIR=./payer.json npm run lookup-table`. One per network, frozen immediately. Check the current rent minimum for 504 bytes plus the transaction fee. Freezing prevents reclaiming the balance.
4. **Vercel.** Import the repo, add the variables from `.env.example`, deploy. Put secrets in as "Sensitive".
5. **Check.** `npm run preflight` with the same variables. It signs and spends nothing.

Vercel's free plan runs scheduled jobs once a day at most, so `vercel.json` uses a daily schedule. On Pro, change it to `*/15 * * * *`. Launch verification does not wait for it.

## Exactly what mainnet needs

Every box must be ticked. The first group is enforced by code: launches stay closed without them.

**Enforced**
- [ ] Leave `CHARITY_TREASURY_ADDRESS`, `TREASURY_APPROVED_ADDRESS` and `OPERATIONS_WALLET_ADDRESS` unset
- [ ] donate.gg confirms both pinned charity configs (checked automatically on every readiness check)
- [ ] The frontend uses `{ direct: true, lookupTable }` as its pinned config, with the same table as the server
- [ ] `LAUNCH_LOOKUP_TABLE`: created on mainnet and frozen
- [ ] `SOLANA_NETWORK=mainnet-beta` with a mainnet RPC URL (the network is checked)
- [ ] Database, `SITE_URL` and secrets set
- [ ] `LAUNCH_ENABLED=true`, last of all

**For automatic delivery** (not needed to launch; fees wait safely on-chain without it)
- [ ] `COLLECTOR_SECRET_KEY`: a new keeper wallet funded with about 0.05 SOL, stored as Sensitive
- [ ] `COLLECTION_ENABLED=true`

**Not enforced; the owner must confirm**
- [ ] Written permission from Marine Toys for Tots Foundation and Make-A-Wish America to use their names (and the Toys for Tots trademark), or no mention of them anywhere
- [ ] Legal advice on charitable solicitation (fees go straight from Pump to donate.gg; WishTree never holds them)
- [ ] The `mainnet-fork` test job passes on the commit being released
- [ ] Preflight passes on mainnet with `SIMULATE_WALLET`
- [ ] Real Phantom, Solflare and Backpack tested on devnet, on a phone and a computer
- [ ] Coin images confirmed to appear on pump.fun from a WishTree link
- [ ] Independent security review
- [ ] One owner-approved real launch, then one payout and forward checked by hand on Solscan and on donate.gg's charity pages

`/api/admin/pause` stops launches within about 10 seconds without a deployment. Setting `LAUNCH_ENABLED=false` needs a redeploy.
