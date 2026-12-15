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
2. Run the passage through the `assess_text` tool (Minerval MCP). It extracts
   the passage's disputable claims, matches each into the graph, and judges
   each from the graph's pre-computed assessments, in the background: it
   returns a `job_id` at once. Read the per-claim verdicts with
   `get_text_analysis`: the judgments made so far while `status` is
   `processing`, all of them once it is `complete` (or `failed`, with the
   reason). For passages over ~40k characters, chunk
   on section boundaries and assess each chunk. This is a metered call
   attributed to the user's Minerval account.
3. Interpret each judgment carefully:
   - The `verdict` comes from the graph: `verified`, `supported`,
     `inconclusive`, `doubtful`, `contradicted`, `unknown` (assessed: the
     evidence is insufficient) — or `unassessed` (the claim exists but has
     no assessment yet), `not_in_graph` (the graph holds no such claim), or
     `undecided` (the Matcher reached no verdict; not the same as absent).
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
- **Not in the graph** — `not_in_graph`/`unassessed` claims; the graph is
  silent, which is not evidence either way. Offer `/minerval:contribute` if one seems
  worth filing.

For every matched claim, cite its canonical form, the verdict with its
confidence (and `claim_credence` when present), and link its `page_url`. End
with a one-paragraph bottom line for the passage as a whole.
