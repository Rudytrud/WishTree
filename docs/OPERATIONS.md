# Operations

Admin routes need `Authorization: Bearer <ADMIN_API_TOKEN>`.

| Do | Call |
|---|---|
| Pause or resume launches | POST `/api/admin/pause` `{ "paused": true }` |
| Check health | GET `/api/admin/health` |
| Record a donation | POST `/api/admin/donations` `{ "signature", "destination", "charity" }` |
| Add its receipt | POST `/api/admin/donations/receipt` `{ "signature", "reference", "url", "receivedAt" }` |

## Donating

1. Get a fresh deposit address from the charity's own donation page, and enter an email address so a receipt is sent. Check the address with a second person.
2. Send SOL **directly** from the treasury vault to that address. Try a small amount first.
3. Record the signature. The amount and destination are read from the chain, not typed in.
4. Add the receipt when it arrives. A donation's record and receipt cannot be edited afterwards.

Any treasury withdrawal that is not recorded as a donation shows publicly as "other outflows".

## The scheduled job (`/api/cron/run`)

Finishes interrupted launches, re-checks every fee split, collects fees, and updates the ledger. Safe to run at any time; overlapping runs are refused. Run it by hand with `Authorization: Bearer <CRON_SECRET>`.

Automatic collection needs `COLLECTION_ENABLED=true` and a new wallet holding 0.05 to 0.5 SOL for gas. It collects when at least `MIN_COLLECT_LAMPORTS` is waiting and charity gains at least 10 times the cost. With collection off, nothing is lost: fees wait on-chain, and anyone can deliver them.

## Watch for

| Sign | Meaning |
|---|---|
| `changedTokens` above 0 | A coin's split changed (a Pump.fun takeover). Tell its community |
| `ledger.stuck` above 0 | A treasury transaction could not be reconciled after 20 tries. See `wishtree.chain_queue` |
| `otherOutflows` above 0 | A withdrawal needs recording or explaining |
| `collect.status` `low_balance` or `too_much_balance` | Adjust the gas wallet |

## Rotating the database secret

Insert the new hash over the old one, then update `DB_SECRET` and redeploy. The API is down in between, so pause launches first.

## Changing the treasury

Coins already launched pay the old treasury **forever**. The ledger follows one treasury and refuses to start on a different one, so that totals are never silently wrong. Supporting a second treasury needs a code change. Avoid it: choose the first one carefully.
