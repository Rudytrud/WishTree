# Security review

Reviewed by the same engineer (Claude) that wrote the code. **Get an independent review before mainnet.** Evidence: the named tests in `tests/`.

## What protects the money

1. **One transaction, or nothing.** Coin creation, fee setup and the locked split are atomic. No coin can exist with a half-finished split.
2. **Two implementations must agree.** The official SDK builds the transaction. `shared/pump.ts`, which never uses the SDK, rebuilds every address and byte and requires an exact match. It runs in the browser before signing, on the server before relaying, and again on the finalized transaction.
3. **Nobody chooses the recipients at launch time.** The two donate.gg charity configs are compiled into `shared/pump.ts`, so the browser, the server and the validator all derive the same two escrows from the coin address. A server that names any other recipient is refused in the browser before the wallet opens. Readiness also asks donate.gg that each config still names exactly that one charity.
4. **"Verified" means proven.** It requires a finalized transaction, the exact instructions, the right program owners, the exact recipients and percentages, and a revoked authority, all read from the chain.
5. **The keeper key cannot redirect money.** It signs only Pump's own payout instruction and Pump's escrow-forwarding instruction. The forward is rebuilt byte for byte without the SDK and must match exactly. Both pay only the destinations locked in each coin: the escrows, then donate.gg's relay for that escrow's charity. Losing the key risks its gas balance (capped at 0.5 SOL). Every transaction is dry-run first.
6. **The numbers only believe the chain.** In direct mode, "forwarded" is each escrow's own on-chain running total and "waiting" is its balance above rent, re-read on every run. Neither is written from our own calls. In legacy mode, payouts are read from finalized transactions and accepted only from Pump's own event authority.
7. **WishTree never holds the money.** Fees go from Pump to the escrows to donate.gg. No WishTree wallet is on the path.

## Found and fixed while testing WishTree

| Severity | Issue |
|---|---|
| Medium | The ledger was 1 lamport short per payout because Pump gives rounding dust to the largest share |
| Medium | Losing the browser's coin key after a refused transaction could strand a launch |
| Low | The setup script relied on websockets that many RPC plans do not offer |
| High | (2026-12-21) The two-charity launch uses 290k-397k compute units depending on the coin address, more than the old 350k default. About 1 in 3 launches would have failed their dry run. Default raised to 500k, ceiling to 600k |
| Medium | (2026-12-21) Waiting fees for two-escrow coins were counted at 50% (only the first recipient) instead of 100% |

No known critical or high issue in this code is open.

## Attacks tested

| Your list | Result |
|---|---|
| Replace a charity escrow, change the 50/50 split | Refused, including a genuinely signed edit and a server returning another coin's escrows |
| Swap the forwarding instruction's escrow, relay or charity | Refused by the exact-match check before signing |
| Substitute instructions | Refused: every account in all three instructions was swapped one at a time, and every data byte flipped |
| Register an unrelated token | Refused; another launch's coin address is refused too |
| Forge or reuse signatures | Refused |
| Duplicate submissions | Same signature returned; one transaction on-chain; 12 parallel writers, one winner |
| Alter metadata after preparation | Refused; stored files and launch details are immutable, even for the database owner |
| Bypass launch restrictions | Enforced on the server for prepare, build and submit |
| Modify a finalized split | Refused by Pump's program (error 6009) |

## Remaining risks

| Risk | Handling |
|---|---|
| **Pump.fun can reassign a coin** through a takeover | Cannot be prevented. Every verified coin is re-checked by the scheduled job; a changed one is flagged, dropped from totals and no longer collected. Say "locked against the creator and WishTree", not "can never change" |
| **The charities can never be changed for launched coins** | Permanent by design. If donate.gg retires a config, its coins' fees still flow to that relay. Launches stop until checked |
| **donate.gg is a third party.** It holds and converts the money, keeps a processing fee (reported as 10%), and pays a charity only once that charity has set up payouts | Public escrow totals on-chain; donate.gg shows settled amounts per charity. Say "donated through donate.gg", not "100% to charity" |
| Charity names and trademarks | Permission is needed to use the names. Toys for Tots is a registered trademark |
| Pump's programs are upgradeable | The exact-match check stops launches if the layout changes |
| Pump's SDK depends on packages with known advisories (`bigint-buffer`, `toml`, `stream-json`) | `toml` and `stream-json` are not called by this code. `bigint-buffer` has no fixed version; the affected function is in a dependency this code does not pass user data to. Update when Pump does |
| Coin images live in WishTree's database | If the domain lapses, images break. Consider IPFS before mainnet |
| Lookalike letters can evade the name filter | Moderate listings by hand |
| A database-secret leak gives full data access | Rotate it (see Operations). It cannot move funds, but could falsify displayed totals |
