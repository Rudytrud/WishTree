# Research (checked 19-20 December 2026)

## Pump.fun fee sharing

Sources: `@pump-fun/pump-sdk` 4.3.1 (latest), `github.com/pump-fun/pump-public-docs` (last updated 28 Nov 2026), and the programs deployed on devnet.

| Question | Answer | How we know |
|---|---|---|
| Is a custom contract needed? | No. The Pump fee program `pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ` does it. | Docs; end-to-end test |
| Can a coin be created and split atomically? | Yes, with a lookup table of 14 fixed program addresses. Without one it does not fit in a transaction. | Measured: under 1,035 of 1,232 bytes with the longest name, about 250k compute units |
| Can the split be changed later? | Not by the creator or WishTree. `update_fee_shares` works once, then sets `admin_revoked`. A second call fails with error 6009. | Tested on-chain |
| Is there a separate revoke step? | No. `revoke_fee_sharing_authority` is deprecated; locking is automatic. | SDK README |
| **Can anyone else change it?** | **Yes: Pump.fun.** Its `admin_cto` (community takeover) can reassign a coin's creator fees, including a locked split. | SDK README, program interface |
| Who can trigger a payout? | Anyone. The program pays the locked recipients. | Docs; tested with a stranger's wallet |
| Where do fees wait? | Curve creator vault, the curve itself (v3 trades), and after graduation the PumpSwap vault or pool. All four are collected. | Docs; tested with both trade types and after graduation |
| How is rounding handled? | Each share rounds down; leftover lamports go to the largest share, which is charity. | Measured on-chain |
| What does a launch cost? | About 0.0115 SOL on the devnet fork and 0.0117 SOL on the mainnet fork, all network deposits and fees. | Measured; equal to the amount disclosed |

**Proxima.** No official technical documentation was found, so nothing is claimed about how it works internally. The native mechanism above gives the result you described.

**An alternative worth knowing.** Pump also has a donation address tied to a donate.gg campaign (`create_donation_fee_pda`). It could send the 90% on without WishTree holding it. It was not used because no evidence was found that Marine Toys for Tots has such a campaign.

## Charity: Marine Toys for Tots

| Question | Finding | Source |
|---|---|---|
| Do they accept crypto? | Yes, according to their site. SOL is not named there. | toysfortots.org/support-us/donatecrypto |
| How? | The page links only The Giving Block's FAQ, and The Giving Block has a page for the foundation. Nonprofits on The Giving Block can accept SOL. Whether this foundation's form has SOL switched on is **not confirmed**. | thegivingblock.com |
| Is there a fixed wallet address? | None is published. The Giving Block generates a different address each time, so **the charity cannot be a direct fee recipient**; a treasury has to hold funds and donate. | faq.thegivingblock.com |
| Receipts? | The Giving Block emails one if an address is entered with the donation. | faq.thegivingblock.com |
| Can we use the name? | **Not without written authorisation.** Name and logo are registered trademarks, and national use is authorised only by the foundation. | Their 2023 branding guide and 2026 marketing guide |
| Is there a process? | Yes. Their sponsorship brochure describes a simple licensing agreement for cause-marketing campaigns. | 2025 sponsorship brochure |

A material for their local coordinators also says not to use third-party fundraising platforms. Ask the foundation directly whether a token launchpad is acceptable **before** any public mention.

Promising part of a sale to a named charity is regulated in many US states ("commercial co-venture" and charitable solicitation law), including Washington. This needs a lawyer; nothing here is legal advice.
