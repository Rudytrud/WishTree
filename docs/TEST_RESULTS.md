# Test results

## 2026-12-21: two-charity routing (Marine Toys for Tots + Make-A-Wish America via donate.gg)

Node v22, PostgreSQL 16, `@pump-fun/pump-sdk` 4.3.1, local fork of devnet's deployed Pump, Pump fee, PumpSwap and donate.gg relay programs.

```
direct launch: 1161 bytes, cost 0.01503664 SOL
keeper paid 10312240 lamports for payout + 2 forwards
post-graduation creator fees waiting: 9124336 lamports
 ✓ tests/e2e/charity.test.ts (7 tests)
 ✓ tests/e2e/launch.test.ts (17 tests)      legacy treasury mode, unchanged
 ✓ tests/e2e/scripts.test.ts (1 test)
 ✓ tests/integration (39 tests)
 ✓ tests/unit (45 tests)
      Tests  109 passed (109)
```

What the charity suite proves on the real programs:
- One approval creates the coin and both escrows, and locks the split 50/50 to them with admin revoked. The launcher gets nothing.
- A payout splits the fees exactly in half, give or take 1 lamport. The forward moves each escrow's balance into donate.gg's relay account for that charity. The relay's wrapped-SOL balance rose by exactly the escrow's on-chain `total_donated`.
- Fees paid out by a stranger are forwarded too. A second run with nothing waiting sends nothing.
- Delivery keeps working after graduation to PumpSwap.
- Public `impact`, `leaderboard`, `token` and `transparency` show the per-charity amounts read from the escrows.
- Readiness closes launches if donate.gg stops confirming either config.

Measured separately: over 150 random coin addresses the launch used 290,389 to 396,889 compute units (median 317,417). The default limit is now 500,000.

The keeper cost above includes about 0.01 SOL of one-time rent. That covers donate.gg relay accounts which exist on mainnet but not on devnet.

GitHub Actions run 50874025292 also ran all 25 chain tests against a local fork of mainnet's live programs, and all passed. There a launch cost **0.01523984 SOL** and the keeper paid **0.00298688 SOL** for one payout plus both forwards. Most of that is first-time token-account rent per coin; later forwards cost only network fees. No mainnet transaction was sent.

On 2026-12-21, donate.gg's public API confirmed config `F8pUHPJvb2EmrW5zuUfQKBJbtyJLUGKeHQoRHoULuFBC` holds only Marine Toys for Tots Foundation and config `BN5zs4C4zce2XBL3QjqV7LTjE51822i2jX4TPQ8DjM3v` holds only Make-A-Wish America. Each had weight 100 and was available. Both charities showed settled payouts.

## 2026-12-20: original treasury build

Run 2026-12-20 on Node v22.23.5, PostgreSQL 16 and `@pump-fun/pump-sdk` 4.3.1.

```
launch cost 0.01152128 SOL; states submitted > verified
post-graduation creator fees waiting: 8888889 lamports
 ✓ tests/e2e/launch.test.ts (17 tests) 21962ms
Launch dry run OK: 965 bytes, 231635 compute units, 0.01155176 SOL.
 ✓ tests/e2e/scripts.test.ts (1 test) 4879ms
 ✓ tests/integration/db.test.ts (17 tests) 2441ms
 ✓ tests/integration/failures.test.ts (22 tests) 1509ms
 ✓ tests/unit/attacks.test.ts (15 tests) 798ms
 ✓ tests/unit/core.test.ts (23 tests) 83ms
 Test Files  6 passed (6)
      Tests  95 passed (95)
```

| Suite | What is real | What is simulated |
|---|---|---|
| `tests/unit` | Validator, encoding (compared with the official SDK), accounting | |
| `tests/integration/db` | PostgreSQL with the real migration, called as the public API role | |
| `tests/integration/failures` | HTTP handler, database, client library | Solana RPC, scripted to time out, expire, fail and lie |
| `tests/e2e` | Deployed Pump, fee and PumpSwap programs on a local fork of devnet, and on GitHub also a local fork of mainnet; HTTP handler, database and client library | Wallet extension; SOL is free test SOL. To pass the collection threshold, some test fees were added directly to the fee vault; real trades also ran on the curve and on PumpSwap |

The compiled production bundle was also traced and started on its own, without the source folder.

## Not tested

- **Mainnet itself.** No mainnet transaction was made. The full launch-to-donation suite (17 tests) does pass on GitHub against a local copy of mainnet's live programs, where a launch cost 0.01172 SOL.
- **Public devnet.** The fork runs devnet's programs locally; nothing was sent to public devnet.
- **A real wallet app.** Phantom was simulated, including one that edits transactions.
- **Calls to the live Supabase project.** The schema is installed there, and its functions, columns, constraints and indexes have the same fingerprints as the tested local copy. The HTTP hop from the server to Supabase has not run.
- **A live Vercel deployment**, including its scheduled job.
- **How pump.fun shows** images hosted by WishTree.
