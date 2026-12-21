# Operations

Admin routes need `Authorization: Bearer <ADMIN_API_TOKEN>`.

| Do | Call |
|---|---|
| Pause or resume launches | POST `/api/admin/pause` `{ "paused": true }` |
| Check health | GET `/api/admin/health` |
| Record a donation | POST `/api/admin/donations` `{ "signature", "destination", "charity" }` |
| Add its receipt | POST `/api/admin/donations/receipt` `{ "signature", "reference", "url", "receivedAt" }` |

## Where the money goes (default, and the only mode on mainnet)

Every launch is one transaction that creates the coin, creates two Pump donation escrows for it and locks the coin's creator fees 50/50 to them, with admin revoked. Nobody can change this afterwards, including the launcher and WishTree. The one exception is Pump.fun's own community-takeover process, which the daily job watches for.

| Escrow | donate.gg config | Charity |
|---|---|---|
| `donation-fee-pda` of (mint, `F8pUHPJvb2EmrW5zuUfQKBJbtyJLUGKeHQoRHoULuFBC`) | `0xd2045b89…a1f7` | Marine Toys for Tots Foundation (EIN 20-3021444) |
| `donation-fee-pda` of (mint, `BN5zs4C4zce2XBL3QjqV7LTjE51822i2jX4TPQ8DjM3v`) | `0x99fbb793…bce9` | Make-A-Wish America (EIN 86-0481941) |

Money moves in two permissionless steps, both Pump instructions that anyone may send:

1. `distribute_creator_fees` pays a coin's waiting creator fees into the two escrows, half each. The odd lamport goes to the first.
2. `crank_donation_fee_pda` forwards an escrow's balance to donate.gg's Donation Relay (`RLAYHr9TRFcKB2ubYQhspcnXiaGpaVzNQvHytt47RZu`) for that charity's config.

donate.gg then converts to USD and pays the charity. It keeps a processing fee (reported as 10% for Pump.fun charity coins), and it pays a charity only once that charity has set up payouts. Both charities showed settled payouts on donate.gg on 2026-12-21.

Before launches open, readiness asks donate.gg's public API that each config still names exactly that one charity, available, weight 100. If it doesn't, launches stay closed.

## The scheduled job (`/api/cron/run`)

The job finishes interrupted launches, re-checks every fee split, then for each coin:
- reads its waiting fees and both escrows;
- pays out at least `MIN_COLLECT_LAMPORTS`;
- forwards any escrow holding 0.001 SOL or more.

Every transaction is dry-run first. The forward instruction must match WishTree's own byte-for-byte rebuild. The job is safe to run at any time, and overlapping runs are refused. To run it by hand, send `Authorization: Bearer <CRON_SECRET>`.

Automatic delivery needs `COLLECTION_ENABLED=true` and `COLLECTOR_SECRET_KEY`. That key belongs to a new "keeper" wallet holding 0.01 to 0.5 SOL, which only pays network fees. It cannot redirect anything: the destinations are locked in each coin. With delivery off, nothing is lost. Fees wait on-chain, and anyone can deliver them.

Public numbers come from the chain:
- **Forwarded:** each escrow's own on-chain `total_donated`.
- **Waiting in escrows:** each escrow's balance above rent.
- **Waiting at Pump:** fees not yet paid out.

## Watch for

| Sign | Meaning |
|---|---|
| `changedTokens` above 0 | A coin's split changed (a Pump.fun takeover). Tell its community |
| `donate.status` `low_balance` or `too_much_balance` | Top up the keeper wallet, or move the excess out |
| `donate.errors` not empty | A payout or forward was refused in its dry run. Nothing was sent |
| Readiness: "donate.gg did not confirm" | donate.gg changed or delisted a config. Launches stay closed until it is checked |

## Legacy single-treasury mode (devnet tests only)

Setting `CHARITY_TREASURY_ADDRESS` on devnet switches to the original treasury flow: collection into a multisig, then donations recorded by an administrator with receipts (`/api/admin/donations`). Mainnet refuses this configuration.

## Rotating the database secret

Insert the new hash over the old one, then update `DB_SECRET` and redeploy. The API is down in between, so pause launches first.
