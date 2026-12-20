# Security review

Reviewed by the same engineer (Claude) that wrote the code. **Get an independent review before mainnet.** Evidence: the named tests in `tests/`.

## What protects the money

1. **One transaction, or nothing.** Coin creation, fee setup and the locked split are atomic. No coin can exist with a half-finished split.
2. **Two implementations must agree.** The official SDK builds the transaction. `shared/pump.ts`, which never uses the SDK, rebuilds every address and byte and requires an exact match. It runs in the browser before signing, on the server before relaying, and again on the finalized transaction.
3. **The client chooses nothing.** Recipients and percentages come from server configuration and `shared/fees.ts`.
4. **"Verified" means proven.** It requires a finalized transaction, the exact instructions, the right program owners, the exact recipients and percentages, and a revoked authority, all read from the chain.
5. **The collector key cannot redirect money.** It can only sign Pump's own payout instructions, which pay the locked recipients. Losing it risks its gas balance (capped at 0.5 SOL).
6. **The ledger only believes the chain.** Payouts are read from finalized transactions, accepted only from Pump's own event authority, and refused if the treasury did not really receive the amount.

## Found and fixed while testing WishTree

| Severity | Issue |
|---|---|
| Medium | The ledger was 1 lamport short per payout because Pump gives rounding dust to the largest share |
| Medium | Losing the browser's coin key after a refused transaction could strand a launch |
| Low | The setup script relied on websockets that many RPC plans do not offer |

No known critical or high issue in this code is open.

## Attacks tested

| Your list | Result |
|---|---|
| Replace the charity wallet, reduce the 90% | Refused, including a genuinely signed edit |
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
| **The treasury can never be changed for launched coins** | Permanent by design. Use a multisig you will control for years |
| **The treasury is a promise.** 90% reaches a wallet WishTree controls, not the charity | Multisig, public outflows, and every unlabelled withdrawal shown publicly |
| Pump's programs are upgradeable | The exact-match check stops launches if the layout changes |
| Pump's SDK depends on packages with known advisories (`bigint-buffer`, `toml`, `stream-json`) | `toml` and `stream-json` are not called by this code. `bigint-buffer` has no fixed version; the affected function is in a dependency this code does not pass user data to. Update when Pump does |
| Coin images live in WishTree's database | If the domain lapses, images break. Consider IPFS before mainnet |
| Lookalike letters can evade the name filter | Moderate listings by hand |
| A database-secret leak gives full data access | Rotate it (see Operations). It cannot move funds, but could falsify displayed totals |
