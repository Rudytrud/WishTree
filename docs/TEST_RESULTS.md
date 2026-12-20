# Test results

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
