# Contributor reputation, kudos & the good-faith policy

Implementation of [issue #71](https://github.com/minerval-ai/minerval/issues/71),
built directly on the shared account from [#70](accounts.md): a contributor
*is* a user — one `contributors` row carries both the consumer half (keys,
usage, credits) and the contributor half described here. Like #70, it stops
deliberately short of money movement: the ledgers and states exist, the
payment rail is a seam.

## The principles

- **Good faith is always free.** A sincere contribution rejected on the
  merits costs a small amount of reputation and nothing else. Contribution
  review runs as system-attributed LLM usage — never billed to the
  contributor.
- **Bad faith has a credible cost.** One suspected-bad-faith flag flips the
  account to pay-to-contribute standing (a spam/sybil deterrent, not a
  revenue play).
- **Helpfulness is recognized.** Kudos — separate from reputation — tracks
  how much accepted work mattered, structured as a ledger so it can later
  convert to payouts.

## Reputation (the privilege gate)

`contributors.reputation_score` (0–100, default 50) is now load-bearing.
Every change is an append-only `reputation_events` row (delta, score-after,
reason, contribution/review refs), so standing is auditable and reversible.
The rules are constants in `src/services/reputation-service.ts` — policy,
not deployment tuning:

| event | delta |
|---|---|
| contribution accepted | +2 |
| contribution rejected (sincere) | −1 |
| contribution escalated | 0 |
| suspected bad-faith flag | −15 (plus the standing flip below) |
| appeal overturned | compensates the above, then credits the acceptance |

Consequences by score (thresholds shared with the Contribution Reviewer's
`get_contributor_profile` tool): ≥80 trusted, ≥50 standard, ≥20
probationary, <20 restricted. Dropping below **10** auto-suspends, with a
`reputation:`-prefixed `suspension_reason` so appeals can lift exactly the
suspensions this system imposed (manual suspensions remain a human call).
From the default 50 that is ~3 bad-faith flags but ~41 sincere rejections —
abuse escalates fast, sincerity never suspends by accident.

**Sybil sandbox:** the free contribution surfaces (`POST /contributions`,
the MCP `submit_contribution` tool, and prize-claim filings) rate-limit per
contributor (`CONTRIBUTION_RATE_LIMIT_PER_HOUR`, default 10/h), tightened
for low-reputation (<50) or brand-new (<24h) accounts
(`NEW_CONTRIBUTOR_RATE_LIMIT_PER_HOUR`, default 3/h) → `429
CONTRIBUTION_RATE_LIMITED`. The cap exists because each free contribution
commands a Contribution Reviewer run nobody pays for, so money cannot bound
it; the `submit_contribution` description states it up front. Priced intake
— claim proposals (`POST /claims/propose`) and source submissions (`POST
/sources`) — is not counted: each takes an owl charge before any work, and
the caller's balance is the bound.

## Good-faith-free / bad-faith-pay

The Contribution Reviewer's decision space is extended: alongside a
`reject`, it may set `suspected_bad_faith` with a category — `spam`,
`vandalism`, `sybil`, or `misinformation` — governed by the bad-faith
standard in its role prompt (`src/llm/prompts/contribution-reviewer.ts`,
categories rendered from `src/llm/prompts/bad-faith.ts`). The bar is
deliberately high: sincere-but-wrong is a plain reject; ambiguous suspicion
escalates. The flag is persisted on `contribution_reviews`
(`suspected_bad_faith`, `bad_faith_category`).

The Dispute Arbitrator holds the same power at the second instance
([#213](https://github.com/minerval-ai/minerval/issues/213)): alongside an
`uphold_original`, `record_arbitration_decision` may set
`suspected_bad_faith` with a category (persisted on `arbitration_results`),
so the "ambiguous suspicion escalates" path can still end in a flag once the
full case record confirms deliberate abuse. On an escalated case — where the
escalating review applied no outcome — `applyArbitrationOutcome` carries the
flag's full consequences with the rejection (both ledger events, flag count,
must-pay standing, auto-suspension check). On an appeal of an
already-applied rejection the finding is recorded without a late penalty.

One flag sets `contributors.contribution_standing = 'must_pay'` (and
increments `bad_faith_flags`). In must-pay standing, `POST /contributions`
returns **`402 DEPOSIT_REQUIRED`** — the payment seam. When deposits land
(post-incorporation, alongside the consumer credits ledger), this 402
becomes "pay the deposit to continue"; today it means "appeal or wait for
the rail". Reading, and crucially **appealing, stay open**.

### Appeals restore everything

Bad-faith flags and auto-suspensions are appealable through the existing
appeals → Dispute Arbitrator flow. Two changes make that real:

- Suspended contributors may appeal **their own** contributions (the
  suspension check in `POST /appeals` no longer blocks the owner).
- An `overturn` outcome now mechanically restores the contributor
  (`reverseReviewOutcome`): compensating reputation event, rejected→accepted
  counter move, bad-faith flag cleared (standing back to `good` when it was
  the only flag), reputation-imposed suspension lifted, and kudos awarded
  with a survived-scrutiny bonus. Idempotent per contribution.

## Kudos (recognition, future reward)

`kudos_events` is an append-only ledger (contributor, contribution, amount,
reason, awarded_by) with a denormalized `contributors.kudos` total — the
same shape by which `llm_usage` maps onto a future consumer credits ledger,
so payouts for top contributors become a provider swap, not a
re-architecture. No money moves in this issue.

Assignment today is deterministic (`awarded_by = 'system'`):

- **Accepted contribution**: `1 + round(claim.importance × 4)` kudos (1–5) —
  improving a load-bearing claim matters more than a peripheral one.
- **Survived appeal**: the acceptance kudos plus a +2 bonus.

This answers the issue's open question ("who assigns kudos?") with the
cheapest ungameable option; the `awarded_by` column leaves room for peer
signal or "did this change the assessment?" detection to join as additional
sources later.

## Prizes

A prize claim (`claim_prize`, docs/prizes.md) runs through the same review
pipeline as every other contribution, and its reputation effects are
deliberately narrow, because the checker and the prize fund do the work
that reputation does elsewhere:

- **A checker rejection is not an event.** A submission that fails the
  cold-lane check is rejected at stage `check` with no
  `contribution_reviews` row, no reputation delta, and no kudos: a kernel
  result is a mechanism, not a judgment. A cooldown on the same statement
  is the only consequence, and the rejection is appealable, where the
  Reviewer engages with the objection and may re-run the check.
- **Admission earns nothing.** When the Contribution Reviewer admits a
  prize claim to the Steward's review, it writes the review row and applies
  no credit: no reputation delta, no kudos, no owls. The Reviewer judged
  form, good faith, identity, and duplicates, not the work, and a claim can
  still be rejected at the Steward's stage or voided in the window. A
  Reviewer rejection (stage `review`) is the ordinary sincere rejection
  (−1) and appealable like any other.
- **Acceptance earns the ordinary credit.** When the Steward accepts the
  claim with `decide_prize_claim`, the accepted-contribution consequences
  apply as for any other accepted contribution: +2 reputation, the
  importance-scaled kudos, and the contribution award in owls where the
  award rate is on. The prize itself is separate (`prize_award`,
  docs/accounts.md) and never touches reputation or kudos. A claim voided
  after acceptance has that credit reversed, as an audit supersession
  reverses any other decision's consequences.
- **Prize-specific bad faith.** On a prize claim or a challenge to one,
  the Reviewer and the Arbitrator flag abuse under the ordinary categories:
  submitting another's proof as one's own is `misinformation`, and
  sock-puppet submissions filed to defeat priority are `sybil`. A challenge
  whose only ground is dislike of the result names no ground and is
  rejected on the merits without the flag (§V.1). The consequences of a
  flag are the ordinary ones (−15 and must-pay standing), and must-pay
  standing blocks further prize claims until an appeal succeeds.
- **`prize_ineligible`.** A flag on the contributor row, set by the
  operator, marks accounts that may never file a prize claim whatever their
  standing: the platform account, funders of the Mathematics mandate, and
  contractors on the program. It is not a reputation event and not a
  penalty; the route gate refuses with `403 INELIGIBLE`. Accounts below
  probationary standing are refused at the same gate.

## Surfaces

| surface | what |
|---|---|
| `POST /contributions` | sign-in required (key-derived identity, #70); gates: suspended → 403, must-pay → 402, sandbox → 429 |
| `GET /contributors` | public kudos leaderboard |
| `GET /contributors/:id` | public profile: reputation, trust level, kudos, accept/reject/escalate counts, standing, recent activity (no email / auth subject) |
| `GET /users/me` | adds `trust_level`, `kudos`, `contribution_standing`, `bad_faith_flags` |
| web `/contributors`, `/contributors/[id]` | leaderboard + profile pages |
| web `/account` | contributor-standing panel: kudos, reputation, and a must-pay notice with the appeal path |

Migration `0007_reputation_kudos` applies automatically at boot.

## Out of scope (deliberately)

Money in/out: deposits, per-contribution fees, and kudos payouts all wait on
incorporation + Stripe, exactly like consumer billing. What exists now is
the state machine (`contribution_standing`), the ledgers
(`reputation_events`, `kudos_events`), and the 402 seam.
