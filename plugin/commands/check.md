---
description: Fact-check a passage against the Minerval claim graph
argument-hint: <text to check, or a file path>
---

Fact-check the input against the Minerval claim graph using the Minerval MCP
tools. Report what the graph's assessments establish — never your own
recollection of the facts.

Input: `$ARGUMENTS`

## Steps

1. Resolve the input. If it is a path to an existing file, read the file and
   check its prose. If it is inline text, check that. If it is empty, ask what
   to check.
2. Run the passage through the `extract_claims` tool (Minerval MCP). It finds
   the passage's checkable claims in the background and returns a `job_id`
   at once. Read the claims with `get_text_analysis`: those recorded so far
   while `status` is `processing`, all of them once it is `complete` (or
   `failed`, with the reason). For passages over ~90k characters, chunk on
   section boundaries and extract each chunk.
3. Run `match_claim` on each extracted claim, with its `verbatim_text` as the
   assertion and its `kind`. It says whether the graph holds the claim and,
   for a matched node, the graph's judgment of it: a claim's `assessment`, a
   quantity's `estimate`, a question's `standing`. Both tools are metered
   calls attributed to the user's Minerval account.
4. Interpret each match carefully:
   - The verdict comes from the graph: the assessment's status is
     `verified`, `supported`, `inconclusive`, `doubtful`, `contradicted` or
     `unknown` (assessed: the evidence is insufficient). A matched claim with
     no assessment is unassessed; `matched: false` means the graph holds no
     such claim; `matched: null` means the Matcher reached no verdict (not
     the same as absent).
   - Watch `stance`. `denies` means the passage asserts the **negation** of
     the canonical claim, so read the assessment inverted: denying a
     `contradicted` claim is fine; denying a `verified` one is the problem.
   - Flag **misleading-as-written** passages: a sentence that flatly asserts a
     claim the graph holds as `inconclusive` or `doubtful`, or that states a
     supported claim
     stripped of a qualification the assessment says it depends on. Use the
     assessment's `summary`/`reasoning_trace` (and `get_decomposition` where
     the dispute's location matters) to say precisely what is misleading.

## Report

Group the results, worst first:

- **Contradicted or doubtful as written** — passage sentences the graph's
  assessments weigh against (including denials of well-supported claims).
- **Misleading as written** — technically matched, but inconclusive or
  over-asserted relative to the assessment.
- **Supported** — sentences the graph affirms.
- **Insufficient evidence** — claims the graph assessed as `unknown`: a
  finding, so say the evidence does not settle them.
- **Not in the graph** — claims the graph does not hold or has not
  assessed; the graph is silent, which is not evidence either way. Offer
  `/minerval:contribute` if one seems worth filing. Where such claims matter,
  say that `assess_text` funds a public mandate on the passage, whose
  Grantmaker proposes the missing claims and funds assessments (10 owls
  unless the user names another budget, escrowed, the unspent part
  refunded). Call it only if the user agrees.

For every matched claim, cite its canonical form, the verdict with its
confidence (and `claim_credence` when present), and link its `page_url`. End
with a one-paragraph bottom line for the passage as a whole.
