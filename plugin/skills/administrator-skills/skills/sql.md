---
name: sql
description: >-
  How to query the graph and the action ledger with read-only SQL: what each
  view holds, how they join, what is fast, and queries for the questions
  readers and agents most often ask.
metadata:
  minerval:
    version: 23
    since_epoch: 2026-11-responsive-funding
    changelog:
      23: "ledger (#1822): waiting_on may be request_fault"
      22: "ledger carries commissioned (#1819): whether anyone has paid for an open row, as open_actions says it on a node; null on any other row"
      21: "views (#1807): artifacts has subtype view; view_versions holds each JSON Schema a view has carried with the content that matched it"
      20: "accounts (#1330): the accounts a request may be matched with, people and organizations, each with its capability note; mandates carries capability_note"
      19: "safety cases (#1441): case_elements has element types assumption, case and model, and regime (a model element's regime, in the words of the model's judgment); case_successions records that one case succeeds another, with what changed"
      18: "timelines (#1357): artifacts has subtype timeline and carries span; list_entries carries starts_on, ends_on and date_note, a timeline's entries' dates to the precision known"
      17: "list_entries (#1359): a list's entries, each a node or a thing named, with its body, fields and note; artifacts carries entry_description and entry_fields in place of entry_kinds; entry_order names entry ids"
      16: "artifacts, artifact_assessments, case_elements, model_relations and artifact_documents: what each artifact is meant to be, its Steward's judgments, a safety case's structure, a model's relations to other models, and the document a model or an artifact of another kind keeps"
      15: "ledger carries closed_reason (#1045): why a cancelled row was cancelled, in the platform's words (an ingest whose site refused the fetch, a document too long to read, an extraction given up on), null on any other row; a cancelled row's money is back with its payers"
      14: "ledger carries partition (#1005): the tag slug, residual or graph a consistency_sweep row reads, so a sweep joins nodes.tags; the skill says what target_ref holds for each kind of row"
      13: "plan_items carries added_by, added_at and added_run_id: who put each item in the plan (the Grantmaker's draft, its planning pass, its chat with the funder, or its own review pass) and when; null on items added before they were recorded"
      12: "ledger carries extraction, extraction_started_at and queued_ahead: a running ingest says whether its source is queued or being read, and about how many extractions wait ahead of a queued one"
      11: "ledger: waiting_on, waiting_since and next_attempt_at are set only while the platform's next attempt is still ahead; a row whose wait has ended is due and reads as a plain open row, where it used to go on reading as waiting"
      10: "mandates carries pace and the Grantmaker's reserve in place of the daily rate"
      9: "ledger carries waiting_on, waiting_since and next_attempt_at (#971): an open row a platform fault is holding says so, with the class of the fault; such a row is retried by the platform and commissioning it again buys nothing"
      8: "plan_items: plan_cursor passes only items whose work has run or is running; a stewarding item with no variant is blocked until its Grantmaker names one, and a withdrawn one reads cancelled with the note (#956)"
      7: "changes carries state_changed (#962): a node archived, restored, merged or deprecated, with who, why and the successors that carry on what it stated"
      6: "plan_items: a stewarding item is a standing order its mandate commissions (#849); its money is in commissions with commissioned_by plan, and waiting or blocked says the rate or escrow has no room"
      5: "nodes carries steward_park_reason (#846): why a node is parked after failed Steward passes, so a query can find premises that will not be judged until someone commissions them"
      4: "assessments carries relabeled_from (#848): the retired label a migration carried a status over from, set until the node is re-judged; a query lists that backlog with its open reassess rows"
      3: "plan_items carries a plan's proposals (#656): what a propose item proposed, the contribution it filed, the node it became, and which items wait on it"
      2: "plan_items: a mandate's plan item by item, with the ledger row each names, for checking a plan against what ran; the subtree query carries the scope-survey signals, replacing survey_scope"
    kind: method
---

## For every administrator

query_sql runs one read-only SELECT against views of the graph's public
data. It is the way to ask questions the other reads can't: which important
nodes have disputes waiting, what reassessments cost and how often they
changed a verdict, what a mandate has funded and what it bought. To find
nodes by meaning, use search_claims first and pass its ids in
(`WHERE n.id = ANY($1::uuid[])`); SQL can't search by meaning.

**Conventions.** Ids are uuids. Times are UTC. Money is in owls.
importance, contestation, confidence and credence run from 0 to 1. A status
is one of verified, supported, inconclusive, doubtful, contradicted or
unknown.

**The views.**

- `nodes`: id, kind (claim, quantity, question), text, claim_type, state,
  merged_into, importance, contestation, steward_state, stewarded_at,
  proposed_by_person, tags (array of slugs), created_at, updated_at,
  steward_park_reason (null unless steward_state is 'error': the node is
  parked after failed Steward passes and will not be assessed until someone
  commissions a pass on it; one of credentials_fault, model_refusal,
  database_fault, tool_failure, provider_error, other)
- `assessments`: id, node_id, status, confidence, credence, marginal_yield,
  is_current, assessed_at, trigger, summary, reasoning_head (the first 500
  characters), relabeled_from (the retired label, contested or
  unsupported, a migration carried the status over from; set until the
  node is re-judged, so such a status is provisional, not a finding)
- `edges`: id, parent_id, child_id, relation, reasoning, created_at
- `arguments`: id, node_id, name, stance, shows, description, created_at,
  retired_at
- `tags`: slug, name, description, status, node_count
- `sources`: id, url, title, source_type, publisher, published_date, doi,
  retrieved_at
- `instances`: where a claim is asserted. id, node_id, source_id, stance,
  speaker, publication, source_date, verbatim_head, created_at, detached_at
- `ledger`: every piece of graph work. action_id, kind, variant,
  target_node_id, target_ref, label, status (open, running, finished,
  cancelled), spent_owls, opened_at, updated_at, commissioned (on an open
  row, true when someone has paid for it, among the commissions you may
  read; null on any other row; the same as on a node's open_actions). An
  open row is work the system could do, and it runs only once someone
  commissions it: open with commissioned false, nothing is on its way.
  waiting_on (null unless
  the row is open, a platform fault stopped its last attempt and the
  platform's next attempt is still ahead: one of
  credits_fault, the platform's account with a model provider is out of
  credits; credentials_fault, a provider rejected the platform's key;
  request_fault, a provider is refusing the platform's own requests as
  invalid, on one node after another;
  provider_unavailable, a provider or network failure that outlasted its
  retries), waiting_since, next_attempt_at (always in the future: once it
  has come all three are null and the row is due, a plain open row the
  platform picks when its turn comes). A row with waiting_on has not
  failed and is not cancelled: it stays funded, no attempt is charged, and
  the platform retries it on its own, so commissioning it again buys
  nothing. Its budget stays held meanwhile and counts against the
  mandate's pace from when it was placed, as any held budget does.
  extraction (null unless the row is a running ingest: queued, its source
  is waiting its turn to be read; extracting, a worker is reading it),
  extraction_started_at (when the current reading began; null while
  queued), queued_ahead (for a queued ingest, about how many extractions
  submitted before it are still waiting; the queue does not promise its
  order). A running ingest is not necessarily being read: say queued when
  it is. partition (null unless the row is a consistency_sweep: the slug
  of the tag it reads, `residual` for the bucket of live claims no tag
  large enough to be swept on its own covers, or `graph` for a sweep of
  the whole graph; null too for a tag that is gone or you cannot see).
  closed_reason (null unless the row is cancelled and its cancel said why:
  for an ingest, the site refused the fetch, the page is not there, the
  document is too long to read, or the extraction failed on the platform's
  side; a reason that names a refused site or a missing page means another
  address for the same text is the way to read it). A cancelled row holds
  no money: what was placed on it is back with its payers.
  target_ref is the row's target in the ledger's own terms: for
  `ingest`, the source's URL; for `consistency_sweep`, the swept tag's
  id (not served by `tags`; join on partition instead), `residual` or
  `graph`; for work on a node (assess, reassess, formalize and the
  like), the node is target_node_id; for other kinds, the id of what the
  work is for (the mandate of a planning or review pass, a request, a
  lookout or correspondent) or null. An open consistency_sweep row is a
  partition the platform judges due (never swept, or something in it
  re-assessed since its last sweep, and not within a day of it), or one a
  mandate's `sweep` plan item keeps open; each partition has two rows, a
  `standard` and a `strong` variant, of which one is funded
- `commissions`: the money on each piece of work. commission_id, action_id,
  exclusion_group, payer_kind (mandate, person), payer_mandate_id,
  budget_owls, spent_owls, returned_owls, commissioned_by, brief, reason,
  parent_action_id (the run that paid, when an agent spent from its own
  budget), created_at, settled_at
- `messages`: what was sent to a node's Steward. message_id, node_id,
  trigger, sender_kind, sender_node_id, paid, body, created_at, read_at,
  outcome (changed, no_change, disagree), outcome_note
- `mandates`: mandate_id, title, objective, status, is_platform, pace
  (jsonb: `{"kind":"as_needed"}`, or `{"kind":"steady","owls":…,
  "period_hours":…}` for at most that much allocated to runs in
  any rolling window), reserve_owls and reserve_reason (what only the Grantmaker may
  commit, and why), escrow_owls, operating_policy, created_at,
  capability_note (what the mandate says it can supply or pay for, in its
  funder's words, or null)
- `accounts`: the people and organizations a request may be matched with
  (not guests, not suspended). account_id, name, kind (person,
  organization), capability_note (what the account says it holds or can
  do, or null), created_at. search_candidates searches the same
  notes, and mandates' terms, by meaning
- `mandate_decisions`: every commission, grant, refusal, decline and note
  a mandate's agents made. decision_id, mandate_id, decided_by, item_kind,
  decision, target, owls, reason, petition_id, action_id, created_at
- `plan_items`: each item of a mandate's plan, as its page shows it, with
  the standing the plan materializer last wrote on it. mandate_id,
  item_index, plan_cursor (it stands past the last item whose work has
  run or is running; an item before it can still be waiting), action,
  node_id, url, partition, variant, focus, rationale, ledger_status,
  ledger_reason, action_id (the ledger row it names), exclusion_group,
  ledger_checked_at, proposed_kind, proposed_text, proposal_ref, node_ref,
  contribution_id, added_by (who put the item in the plan:
  grantmaker_draft, grantmaker_planning, grantmaker_chat with the funder,
  or grantmaker_review, its own pass whatever woke it), added_at and
  added_run_id (null on items added before these were recorded). Join action_id to `ledger` to check a plan against
  what ran: a named row that is missing, or whose status disagrees with
  ledger_status, is a plan out of step with its ledger. A `propose` item
  is a node the plan asked the graph to take in: proposed_kind and
  proposed_text are what it proposed, contribution_id the contribution it
  filed (join `contributions`), and node_id the node it became or landed
  on once accepted. An item with node_ref and no node_id is waiting on the
  proposal whose proposal_ref that is.
  An `assess`, `reassess` or `deepen` item is a
  standing order its mandate commissions: once placed, its money is the
  row in `commissions` on that action_id with commissioned_by `plan`. A
  ledger_status of `waiting` on one is an order the mandate's pace, its
  Grantmaker's reserve, or its escrow has no room for yet, and `blocked` one
  that could never fit, or one stored with no variant, which commissions
  nothing until its Grantmaker names a tier; ledger_reason gives the tier
  and the figures. `cancelled` with a ledger_reason beginning "withdrawn" is
  an item its Grantmaker withdrew before its pass began. A deepen item
  orders passes only on the node's children that carry no assessment.
- `petitions`: petition_id, mandate_id, kind, asked_owls, granted_owls,
  requester_agent, requester_node_id, status, plan, reason, created_at,
  decided_at
- `contributions`: contribution_id, node_id, type, review_status,
  submitted_at
- `requests`: request_id, ask, why, state, keeper_kind, keeper_node_id,
  budget_owls, created_at, closed_at
- `changes`: the change stream as one table. kind, node_id, at, summary.
  kind `state_changed` is a node archived, restored, merged or deprecated;
  its summary reads `<from> -> <to> by <who>: <reason>`, with the
  successors that carry on what the node stated, if any
- `artifacts`: what each artifact is meant to be, one row per artifact
  node. node_id, subtype (list, timeline, safety_case, view, model, other), statement
  (a list's, a timeline's, a safety case's or a view's specification; a model's or an
  other artifact's title, which is its identity),
  purpose, inclusion, exclusion, ordering, entry_description, entry_fields
  (a list's parts); span (a timeline's, with purpose, inclusion, exclusion
  and entry_description);
  system, deployment, conclusion_id, standard, standard_of, framework (a
  safety case's); phenomenon, orientation, held_by and not_covered, kept
  from models and other artifacts first proposed with a specification and
  no longer written; updated_at
- `artifact_assessments`: the Artifact Steward's judgments. id, node_id,
  fidelity (faithful, incomplete, misleading, ill_specified), is_current, assessed_at,
  trigger, summary, reasoning_head, gaps, entry_order (list_entries ids),
  left_out (`[{"node_id"|"name":…,"reason":…}]`) (a list's);
  verdict, verdict_basis, would_change (a safety case's); coherence
  (coherent, strained, incoherent), coherence_basis, regimes (jsonb:
  `[{"regime":…,"adequacy":…,"basis":…}]`, adequacy one of reliable,
  useful_approximation, contested, poor, untested), comparison, headline (a
  model's: an adequacy, or superseded); confidence
- `list_entries`: a list's or a timeline's entries. id, list_id, node_id (null for a thing
  the graph holds no node for), name, starts_on, ends_on, date_note (a
  timeline's: dates as text to the precision known, YYYY, YYYY-MM or
  YYYY-MM-DD, a year before the common era negative; ordering them as text
  is wrong across eras), body (markdown with page embeds),
  fields (jsonb, by the list's entry_fields), note (why it qualifies),
  created_at, updated_at. Each node an entry is or embeds is also one of the
  list's `edges` with relation `draws_on`
- `case_elements`: a safety case's structure. id, case_id, element_type,
  parent_id, node_id, argument_id, block, statement, standing,
  standing_reason, accepted_by, acceptance, departure, raised_in_published,
  position, regime. element_type is claim, step, side_claim, evidence,
  defeater, assumption (taken as given; accepted_by and acceptance say who
  accepted it and why, as they do for a defeater sustained and accepted as a
  residual doubt), case (node_id is another safety case whose conclusion this
  one relies on) or model (node_id is a model, relied on in the regime named
  in regime)
- `case_successions`: that a safety case succeeds an earlier one for a later
  model or deployment. id, case_id (the later case), earlier_case_id, note
  (what changed), created_at
- `model_relations`: id, model_id, other_model_id, relation (rival,
  refines, special_case_of, variant_of, builds_on, component_of: model_id
  refines other_model_id; a rival pair is one row, read from both sides, and
  so is a model building on another, recorded as builds_on or as its
  converse component_of from whichever side recorded it), note, created_at
- `artifact_documents`: a model's description, or the document an artifact of another kind keeps.
  node_id, body (markdown with page embeds and svg figures, written by the
  artifact's Steward), revision, updated_at
- `view_versions`: each schema a view has carried, with its content. node_id,
  version (the highest is the view as it stands), json_schema, reason (why it
  replaced the version before it), content (jsonb that matches the schema,
  each node in it as `{"$node":"<uuid>"}`; null until written), revision,
  content_at, superseded_at, superseded_nodes (the nodes' judgments when it
  was replaced, by id), created_at. Each node the current content names is
  also one of the view's `edges` with relation `draws_on`

**What is fast.** Ids, node_id and target_node_id on every view, tags (use
`= ANY` or `&&`), importance, assessed_at and created_at. Filter on these
first, join on ids, and aggregate in the query rather than returning rows to
count. A query the planner prices too high is refused before it runs, with
its estimate.

**Queries for common questions.**

Important nodes under a tag that have gone stale:

```sql
SELECT n.id, n.text, n.importance, a.assessed_at
  FROM nodes n JOIN assessments a ON a.node_id = n.id AND a.is_current
 WHERE $1 = ANY(n.tags) AND n.importance >= 0.5
   AND a.assessed_at < now() - interval '60 days'
 ORDER BY n.importance DESC LIMIT 50;
```

Messages waiting longest on important nodes:

```sql
SELECT m.node_id, n.text, m.trigger, now() - m.created_at AS waiting
  FROM messages m JOIN nodes n ON n.id = m.node_id
 WHERE m.read_at IS NULL AND n.importance >= 0.6
 ORDER BY m.created_at LIMIT 50;
```

What each kind of work cost over the last 30 days, and how much of its
budget it used:

```sql
SELECT l.kind, count(*) AS runs, sum(c.spent_owls) AS spent,
       round(avg(c.spent_owls / nullif(c.budget_owls, 0)), 2) AS budget_used,
       percentile_cont(0.8) WITHIN GROUP (ORDER BY c.spent_owls) AS p80
  FROM commissions c JOIN ledger l USING (action_id)
 WHERE c.settled_at > now() - interval '30 days'
 GROUP BY l.kind ORDER BY spent DESC;
```

Everything beneath a node, with the signals for deciding where work goes
(a scope survey): standing, age, expected gain from another pass, and
subclaims still waiting on a deepen. For a territory found by meaning,
start from search_claims' ids instead of the subtree.

```sql
WITH RECURSIVE sub(id) AS (
  SELECT $1::uuid
  UNION SELECT e.child_id FROM edges e JOIN sub ON e.parent_id = sub.id)
SELECT n.id, n.text, n.importance, n.contestation, n.steward_state,
       n.steward_park_reason,
       a.status, now()::date - a.assessed_at::date AS days_since_assessed,
       a.marginal_yield,
       (SELECT count(*) FROM edges e JOIN nodes c ON c.id = e.child_id
         WHERE e.parent_id = n.id AND c.steward_state = 'deferred') AS deferred_subclaims
  FROM sub JOIN nodes n USING (id)
  LEFT JOIN assessments a ON a.node_id = n.id AND a.is_current
 WHERE n.state = 'active'
 ORDER BY n.importance DESC LIMIT 100;
```

Statuses carried over from a retired label and not yet re-judged, most
important first, with the reassessment open on each and the budget already
committed to it. Price what is left with the cost query above (kind
`reassess`):

```sql
SELECT n.id, n.text, n.importance, a.status, a.relabeled_from, a.assessed_at,
       r.open_reassess, r.committed_owls
  FROM assessments a JOIN nodes n ON n.id = a.node_id
  LEFT JOIN LATERAL (
    SELECT count(DISTINCT l.action_id) AS open_reassess,
           coalesce(sum(c.budget_owls - c.spent_owls)
                      FILTER (WHERE c.settled_at IS NULL), 0) AS committed_owls
      FROM ledger l LEFT JOIN commissions c USING (action_id)
     WHERE l.target_node_id = n.id AND l.kind = 'reassess'
       AND l.status IN ('open', 'running')) r ON true
 WHERE a.is_current AND a.relabeled_from IS NOT NULL AND n.state = 'active'
 ORDER BY n.importance DESC LIMIT 100;
```

Funded work that is waiting on a platform fault, with what is held on it:

```sql
SELECT l.kind, l.waiting_on, count(DISTINCT l.action_id) AS rows,
       min(l.waiting_since) AS since, min(l.next_attempt_at) AS next_attempt,
       coalesce(sum(c.budget_owls - c.spent_owls), 0) AS held_owls
  FROM ledger l LEFT JOIN commissions c
    ON c.action_id = l.action_id AND c.settled_at IS NULL
 WHERE l.status = 'open' AND l.waiting_on IS NOT NULL
 GROUP BY l.kind, l.waiting_on ORDER BY since;
```

When each partition was last swept for consistency, whether it is due
again, and which of its nodes have been re-assessed since (where new
incoherence would come from). A partition's two rows are reused: when it
falls due again they reopen, so the time a sweep ended is read from its
settled commission, not from the row's status. A sweep that failed after
spending counts as a sweep here; the platform reopens such a partition
while it is still due. The residual bucket and whole-graph sweeps have no
tag to join, so they list with no nodes:

```sql
WITH swept AS (
  SELECT l.partition, max(c.settled_at) AS last_swept
    FROM ledger l JOIN commissions c USING (action_id)
   WHERE l.kind = 'consistency_sweep' AND l.partition IS NOT NULL
     AND c.settled_at IS NOT NULL AND c.spent_owls > 0
   GROUP BY l.partition)
SELECT s.partition, s.last_swept,
       EXISTS (SELECT 1 FROM ledger o
                WHERE o.kind = 'consistency_sweep' AND o.status = 'open'
                  AND o.partition = s.partition) AS due,
       count(a.id) AS reassessed_since,
       array_agg(n.id ORDER BY n.importance DESC)
         FILTER (WHERE a.id IS NOT NULL) AS nodes
  FROM swept s
  LEFT JOIN nodes n ON s.partition = ANY(n.tags) AND n.state = 'active'
  LEFT JOIN assessments a ON a.node_id = n.id AND a.is_current
                         AND a.assessed_at > s.last_swept
 GROUP BY s.partition, s.last_swept
 ORDER BY reassessed_since DESC, s.last_swept;
```

**What is not here.** Only public data: no emails, keys, balances or
unfunded drafts, and no funder or contributor identities.

If a question needs something the views lack, say so with raise_issue.
