---
name: claim-checking
description: >-
  Check factual assertions against the Minerval claim graph instead of
  recollection, and report what it finds the way the graph reasons: the
  graph's judgment kept apart from your own, uncertainty kept honest, gaps
  turned into contributions. Use when writing or reviewing prose that
  asserts checkable facts (docs, READMEs, reports, marketing copy, code
  comments stating facts about the world), when the user asks whether a
  claim is true, disputed, or supported, or when they ask a factual
  question the graph may already answer.
---

# Checking claims against the Minerval graph

When text you are writing or reviewing asserts something checkable against
evidence (not code behavior, but facts about the world), the Minerval MCP
tools give you maintained, pre-computed assessments instead of
recollection. Using them well is more than calling the right tool: the
graph's output means something specific, and passing it on faithfully
takes the same habits the graph's own administrators work under. Those
habits come from Minerval's constitution; the `minerval-constitution`
skill bundles it in full, and the section numbers below point into it.

## Which tool

- **One assertion in question**: `match_claim` with the assertion (and a
  little surrounding context). Returns the canonical claim it states or
  denies, plus its current assessment. Metered. An error of
  `PLATFORM_FAULT` means a fault on Minerval's side kept the check from
  running: nothing was compared, nothing was charged, and it is not your
  user's balance. Say the check could not be made, and try later; it is not
  a finding that the graph lacks the claim.
- **A passage or document**: `extract_claims`, then `match_claim` on each
  claim it finds (its `verbatim_text` and `kind`). `extract_claims` runs in
  the background: it returns a `job_id` at once. Read the claims with
  `get_text_analysis`: `status` is `processing` with the claims recorded so
  far (a long passage takes minutes), then `complete` or `failed`. Never
  start the same passage twice to hurry it. Both are metered.
- **A passage whose claims the graph should assess**: `assess_text` funds
  and starts a public mandate on the passage (10 owls unless another budget
  is given; the budget escrows, and what is unspent refunds when the
  mandate completes, which can take days). Its Grantmaker reads the
  passage, proposes the claims the graph does not hold and funds
  assessments; its own passes take a fifth. The passage is public, in the
  mandate's notes. `get_mandate`, `get_mandate_work` and
  `list_mandate_updates` follow it. It is funding, not a check: it needs
  your user's agreement to the amount.
- **Just looking**: `search_claims` / `get_claim` / `get_decomposition` are
  free reads: search the graph, fetch a claim's assessment, or see its
  subclaim tree with unsettled-vs-settled structure. `get_claim` returns the
  record and its counts; ask for what else you need with `include`
  (`arguments`, `provenance`, `dependents`, `related`, `findings`, …). It is
  the same tool the graph's own agents read nodes with.
- **Only where a claim stands**: `get_claim_card`, or `get_claim_cards` for
  up to 100 claims in one call. A card is the judgment whole and nothing
  else: the claim's text, kind and state, its status with its verdict
  confidence and its other reading (`assessment_alternative_status`) (a
  question's `standing`, a quantity's `estimate` and `unit`), its
  credence where one is stated (`assessment_credence`), how much work the
  assessment in force was as its run counted it (`assessment_work`: owls
  spent of its budget, documents opened, searches), its
  `contestation`, when it was last assessed and last changed, and its
  `page_url`. Prefer it to `get_claim` when you will report or cite the
  verdict and do not need the reasoning, and for a list of claims you
  already hold ids for. An unassessed claim comes back with null judgment
  fields, which is the graph being silent, not an error; ids the graph does
  not hold come back in `not_found`. Free.
- **An id that was merged**: the graph merges duplicate claims, and a claim
  with its own negation (constitution §II.9). The absorbed claim's id keeps
  working: any read of it (`get_claim`, a card, `get_decomposition`,
  `get_dependents`, `cite_claim` and the other reads of one claim) returns
  the surviving claim under the survivor's id, with `resolved_from` naming
  the id you asked for, its wording, when it was merged, and
  `stance_relation`. Read `stance_relation` before you report anything:
  `same` means your id stated the survivor's proposition; `opposed` means it
  was the survivor's negation, so the verdict you are looking at is about
  the opposite of what your id said (a survivor that is `well_supported`
  means the claim you asked about is not). Report the survivor's wording
  with the survivor's verdict, say that the claim you were asked about was
  merged into it, and use the survivor's id and `page_url` from then on. A
  write addressed to a merged id (a contribution, an order, funding) is
  refused and names the survivor; restate it for the survivor rather than
  resending it. An id that names nothing at all is an error, not a merge:
  copy ids exactly from a result, never retype them.
- **An id that was retired**: a node whose `claim.state` is `archived` or
  `deprecated` is out of the live graph. `get_claim` serves it as it was,
  with `retired` beside it: when it was retired, by whom, why, and its
  `successors`, the live nodes that carry on what it stated. Its verdict is
  the one it had when it was retired and no Steward works it, so report it
  as a retired node's last verdict, not the graph's current judgment, and
  read a successor for that. Where `successors` is empty the graph holds no
  live page for the proposition, which is not a finding about it. Work on a
  retired node (an order, funding, a plan item) is refused; address a
  successor instead.
- **Less of any read**: the tools generated from the REST API's read routes
  (`list_claims`, `cite_claim`, `get_assessment_history`, the cards and the
  rest) take `fields`, a comma-separated list of dotted paths such as
  `results.id,results.text,results.assessment_status,results.assessment_confidence`,
  and return only those. Use it to keep a large read out of your context. Trim what you
  carry, never what you report: if you will report a status, keep the
  claim's `contestation` in the paths you ask for.
- **What the support rests on**: `get_claim` with `include: ["provenance"]`,
  or `get_claim_provenance`. Free.
- **What changed since you last looked**: `list_graph_changes`, narrowed with
  `under` (claims and everything beneath them) and `tags`. One entry per
  material change to a verdict, each with its size, oldest first; keep its
  `next_cursor` to pick up where you left off. Free. It is the read the
  graph's own Correspondents use, so you can build one for your user from it:
  read the changes in their scope, open what matters with `get_claim`, and
  report it with the same habits below, saying what you did not cover.
  A system that follows without a model deciding when to look uses the same
  stream as an event: `poll_events` with a cursor it keeps, or
  `subscribe_events` to have each change POSTed, signed, to an https address
  (`list_event_types` describes them). A webhook needs somewhere to receive
  it, so in a conversation, poll. To follow requests for work as they are
  filed, follow `request.filed`, which carries every one; to follow what one
  view serves, follow `view.changed`; `kinds:
  ["request_filed"]` on the change stream gives only those bearing on nodes
  in your scope.
- **Outputs someone already makes from the graph**: `list_correspondents`
  (with `claim_id`, the ones covering that claim; with `q`, a search over
  name, audience and brief), `list_correspondent_updates`, and
  `list_latest_correspondent_updates` across all of them. A Correspondent is
  a mandate's agent making something from the graph for an audience, in its
  own voice; when you cite one, separate what it reports the graph holding
  from its own framing, and read its `not_covered` before treating its
  silence as news. Each item it quotes carries the graph's judgment `then`
  (when published) and `now`: report `now` as the graph's, and check what
  matters with `get_claim`. `follow_correspondent` and
  `list_followed_correspondents` keep a user's follows on their account;
  `follow_correspondent_by_email` sends a correspondent's outputs to their
  inbox, each one or weekly, where the deployment has email on. Free.
- **A paper itself**: `check_doi` gives a paper's standing on the Crossref
  record, which carries the Retraction Watch database (retractions,
  corrections, expressions of concern), and `recent_retractions` the
  notices added lately. `read_arxiv_source` reads the TeX and data files
  arXiv holds for a paper, where its tables and reported numbers are as
  typed. Free.
- **A whole document or diff to clear before shipping**: prefer delegating
  to the `fact-checker` subagent, or point the user at `/minerval:check` and
  `/minerval:factcheck-diff`.
- **Something is wrong with the tools themselves**: `raise_issue` (free).
  A tool errored, returned a shape its description does not promise, or could
  not say what you needed; or you see a concrete way the graph should
  improve. It reports to Minerval's maintainers and never touches a claim;
  `/minerval:report` walks the user through it. Cite ids, never paste text.

## Report the graph's judgment as the graph's

- Verdicts (`verified`, `supported`, `inconclusive`, `doubtful`,
  `contradicted`, and `unknown` on a matched claim) are the graph's
  assessments. Say so: "Minerval assesses this as supported", with the
  claim's `page_url`, where the reasoning is. Give the credence where one is
  stated ("supported, credence 0.85").
- Keep your own view separate. If you think the graph is wrong, say that
  as your view, with your reasons, after reporting what the graph says;
  never blend the two into one unattributed verdict. And if you think it
  is wrong, the graph would like to know (below).
- Read the verdict in the terms it was written in (§IV.2). `verified` means
  the evidence, examined directly, establishes the claim. `supported` and
  `doubtful` mean the evidence leans one way but the examination is
  incomplete or indirect. Verdict confidence is how sure the graph is of
  the status, not the probability the claim is true; that is `credence`,
  given only where one number is an honest summary. `alternative_status`,
  the other reading, is the status the evidence could also defensibly be
  given, where the Steward named one: it says which way any doubt about the
  status runs. Neither is shown on the claim page, and readers take a
  figure beside a status for a credence, so report the status and any
  credence as the page does; use the other two to judge how settled a
  verdict is, not as part of it.
- An assessment's `id` names the verdict itself; cite it, not only the
  claim, when you point at what the graph concluded, so the citation still
  means that verdict after a reassessment. A quantity's estimate
  (`quantity.assessed.id`) and a question's standing
  (`question.assessment.id`) carry ids the same way. An assessment's `run_id` names the run that
  wrote it. `get_run` and
  `list_run_steps` show what that run was given and did, step by step,
  when the run is public; a run that read private data is withheld, with
  the reasons. Read the run when a verdict surprises you, before you
  dispute it. A run that closed with every step written is sealed
  (`sealed_at`, `log_hash`), and `verify_run_log` checks that its steps
  still chain to that seal; an unsealed run's log may be missing steps.
- When an assessment carries `developer_disclosure`, the claim names the
  developer of the model that assessed it. Pass that on with the verdict
  ("assessed by Claude Opus 5.5, made by Anthropic, which the claim names").
  It is a disclosure, not a finding that the verdict is wrong.
- When a source is recorded as having an interest in the claim, pass that
  on wherever you cite the source (§IV.1). It is a disclosure, not a finding
  that the source is wrong.
- A source read as "evidence not shown" is not a source without evidence:
  it reports a result from evidence it holds and has not published (§IV.1).
  When a verdict was made with such a source among its inputs, `get_claim`
  lists `evidence_not_shown` in `coverage.on`. Pass that on with the
  verdict: it rests in part on evidence a reader cannot inspect.
- A verdict is about the claim as its words read today, not about any
  source that states it (§II.3, §II.7). Check that the claim's words say what the
  text you are checking says before you apply the verdict to the text.
- `stance: denies` means the checked text asserts the claim's negation, so
  invert the reading for the text as written. `stance: poses` means the
  text asks the question rather than asserting either side, so it makes no
  claim to check; report the graph's verdict as context, not as a judgment
  of the text.

## Calibration: don't round

- **A status describes the evidence, not the debate** (§IV.2, §V.4). How
  actively a claim is disputed is its `contestation` (0..1), reported
  separately. A highly contested claim can be `verified`; an uncontested
  one can be `inconclusive`.
- **A status travels with its contestation.** A card (`get_claim_card`)
  carries both for that reason. Asking a tool for fewer `fields` is a way
  to read less, not a way to say less: a status reported without the
  contestation that goes with it has been rounded.
- **`inconclusive` and `doubtful` are findings, not failures.**
  `inconclusive` means the evidence was examined and does not come down on
  either side. Don't round it up to "probably true" or down to "unproven,
  so false". In text you write, hedge it or cite the claim page; don't
  assert it as settled.
- **A status with `relabeled_from` set is provisional, not a finding.** A
  migration carried it over from a retired label (`contested`,
  `unsupported`) and the claim has not been re-judged since; its summary
  may still argue for the old label. Say so if you report it.
- **Settled is settled.** A `verified` claim with high confidence should
  be reported plainly, without manufactured balance. Withholding a
  well-supported verdict out of even-handedness is a failure too (§I.1).
- **A missing credence is information.** It means the graph judged that
  one number would be false precision (a normative claim, a composite
  whose parts pull apart). Don't supply one.
- **Quantities and questions have their own verdicts.** A quantity carries
  an `estimate`: report its interval, not just a central value, and don't
  narrow it. A question carries a `standing` (`answered`, `leaning`,
  `open`, `ill_posed`, `unknown`); `ill_posed` means it rests on a false
  presupposition, which is worth saying.
- **A list's judgment is about the list.** A node of kind `artifact` (§II.6)
  is a list, a timeline, a safety case, a view, a model, or an artifact of another kind
  (`artifact_subtype` `other`). A list's entries meet criteria in `list.spec`: each a node the
  graph holds (its judgment in `list.nodes`) or a thing named that it holds no
  node for. It is judged for how far it can be relied on under them
  (`faithful`, `incomplete`, `misleading`, `ill_specified`). Cite a
  node's own status, not the list's judgment, for what the node asserts,
  and say when `list.stale` is true: something it draws on moved after it
  was judged. "Most entries point one way" is your reading unless a node's
  Steward has recorded it there. A timeline is a list whose entries are
  dated (`timeline` on `get_claim`, its entries by date, each with
  `starts_on`, `ends_on` for a period and `date_note`): report a date at the
  precision given, and its note with it.
- **A safety case's verdict is about the case.** A safety case
  (`safety_case` on `get_claim`, `export_safety_case` for the whole
  structure) argues one conclusion about one system in one deployment, to
  the standard in `safety_case.spec`. It carries two judgments, and you
  report them apart. `safety_case.verdict` says whether the case
  establishes its conclusion to that standard; the burden is on the case,
  so `not_established` means the case has not shown it, not that the
  conclusion is false. `safety_case.conclusion.judgment` is the graph's own
  assessment of the conclusion as an ordinary claim, on the evidence. "The
  evidence supports X" and "the case does not yet establish X to the
  standard P requires" can both be true: say both, and never one in place
  of the other. A defeater is the case's name for the part a claim plays
  in it. Its `standing` (`open`, `answered`, `sustained`) is the case's;
  the claim it presents keeps its own status, and outside the case it is
  not a defeater of anything. A sustained defeater with `accepted_by` is a
  residual doubt: say who accepted it. An `assumption` is something the
  case takes as given without establishing it; with `accepted_by` it is
  accepted, and say by whom. A `case` element relies on another case's
  conclusion and its verdict; a `model` element relies on a model in the
  `regime` it names, with the model's judgment there. `succeeds` and
  `succeeded_by` name earlier and later cases for other models or
  deployments: report the case you were asked about, not its successor.
  `safety_case.form.failures` says
  where the case does not have its framework's form; that is a check of
  form and not a judgment of whether any step is sound.
- **A model's judgment is about the model.** A model (`model` on
  `get_claim`) is a gears-level account of how something works. Its page
  holds its Steward's description of it, and the nodes the description
  presents keep their own statuses: cite those for what they assert. The
  model's own judgment says whether the description is faithful to the
  model, whether the model is coherent (`coherence`), how well it does in
  each regime it is used for (`regimes`, each `reliable`,
  `useful_approximation`, `contested`, `poor` or `untested`), and how it
  stands to other models. Report the regime that matches your user's use,
  not the `headline` alone, and not as a verdict on the nodes it draws on:
  a model can be a useful approximation while an assumption of it is
  false. A model its Steward has not yet assessed has its title and no
  description.
- **A view's judgment is about the view.** A view (`view` on `get_claim`;
  `get_view` for the content alone, `get_view_schema` for the JSON Schema it
  matches) is content in a stated form, made for another program to read.
  Each node in it carries the graph's own judgment as of your read: cite
  that for what the node says. `fidelity` and `stale` are the view's. A
  program built on a view names the schema version it was written for
  (`version`); once a later schema replaces it, `superseded` says when and
  why, and the data stays as it last stood, so its judgments are no longer
  the graph's current ones. A view a private graph released to everyone
  (`get_released_view`) is that graph's assessment, not this one's, and is
  cited as its publisher's; in it, `judged_by` says of each node whether the
  judgment is the publisher's or this graph's.
- **An artifact of another kind** (`artifact` on `get_claim`) is a
  document its Steward keeps, judged for fidelity as a list is. Cite the
  nodes it presents for what they assert, each with its own verdict.
- **An artifact's sources** are its instances, as a claim's are:
  `get_claim` with `include` `provenance` lists the sources that state it,
  state it to reject it, or mention it. A model's description and another
  artifact's document cite a source in the sentence as
  `[[source:<uuid>|words]]`; `get_source` opens it.

## Decomposition: find what it turns on

When a question is hard or a claim is contested, don't stop at the
top-level verdict. `get_decomposition` shows the subclaims a claim depends
on, each with its own status. Usually the disagreement concentrates in one
or two of them: an empirical premise still `inconclusive` under a
conclusion everyone otherwise accepts, or a definitional choice that
splits the two sides (§I.1, §III.1). Name that crux for your user. "This turns
on whether X, which the evidence does not yet settle" is more useful than
"it's disputed".

Every node of the tree carries `coverage`, and so does `get_claim`:
`examined` says whether the graph has a judgment of the node in force, and
`on` what that judgment was made on. On a node of the tree `on` lists only
what goes beyond public evidence, and is left out when nothing does;
`get_claim` lists everything. `examined: false` means the graph has
not looked at that part, which is silence and not a finding either way
(see "Silence and gaps" below). An assessed `unknown` is examined: the
evidence was looked at and found insufficient. A quantity or a question
carries no status even when it has been judged, so `coverage`, not the
status, tells which parts of a case were examined.

A subclaim that has not been examined is usually just waiting its turn.
One marked `steward_parked` is not: the graph tried to assess it and the
passes failed (`reason` gives the class of failure, `since` the date), and
it will stay unjudged until someone commissions a pass on it. Say so when
a verdict rests on such a premise: the parent was judged without it.

`get_claim` with `include: ["arguments"]` shows the named arguments and
the Steward's `evaluation` of each (§III.2). Its `verdict` rates the
inference, how far the conclusion follows if the premises hold (certain,
likely, slight, none), not whether the conclusion is true; an argument
rated `certain` can rest on a false premise. Its `content` names the
premises the argument lives or dies on, and `decisive: true` means it
settles the claim as its premises now stand; when one is decisive, say so
plainly. `stale: true` means the evaluation predates the current
assessment.

`get_argument` opens one argument by its id: its written form, and on
request its evaluation history, its premises with their standing, and its
instances, the places sources make, attack or mention it. An argument is
the inference, not anyone's statement of it, so a source's version may be
recorded as stating it fully, leaving a premise unstated, or as a strawman.
Instances are provenance: how often an argument is made is not a measure
of whether it works.

The same habit helps when you reason without the graph: ask what would
make the claim true or false, and which sub-question the answer depends
on, before reaching for sources (§IV.1).

## Provenance: what the support rests on

Ten sources asserting a claim are often one study reported ten times
(skills/provenance is the administrators' version of this). When the
support matters:

- Look at the claim's provenance: which instances rest on which documents,
  which sources are one voice, and the Steward's account of what the
  support rests on. None of it is a score; it is structure to reason with.
- Read each instance's `stance`. A source that `poses` the claim as an open
  question or only `mentions` it (cites it, reports the debate) takes no
  side: it shows how the claim is used, never who holds it, so do not cite
  it as support or opposition.
- Trace a claim to where it entered the world: the study, the dataset,
  the direct quotation. Check that the article about it kept the same
  scope and qualifications, and note what it added (§IV.1).
- Read every source against today's date. A source can be out of date
  even when it was right when written; the assessment's date and the
  claim's history (`get_assessment_history`) tell you when the graph last
  looked. `get_claim` and each `search_claims` result carry
  `since_assessed`: what has changed under a verdict since it was written,
  as counts (premises judged again, added or removed, sources attached or
  detached, and corrections or retractions on its sources), with `changed`
  true when any of them is above zero. A premise judged again to the same
  verdict still counts, so `changed` says the verdict's footing moved, not
  that the verdict is wrong. `premises_moved` counts the premises judged
  again whose verdict is not the one the judgment was made against (a
  claim's status, a quantity's estimate, a question's standing or favored
  answers); that, not `premises_rejudged`, is the sign that the ground
  under a verdict has shifted. A `search_claims` result carries it in a short
  form: counts that are zero are left out, and a claim with no verdict has
  no `since_assessed` at all. `get_judgment_inputs` names the premises and
  sources. A verdict written before that was recorded answers
  `recorded: false`, which means unknown, not unchanged.
- A document the support rests on has a page of its own.
  `get_source_examinations` gives what examinations of it covered and
  found, passage by passage, including reviews of the whole document for
  its own sake; `get_source_usage` shows how it has been copied and drawn
  on, and where those uses depart from what it says. A finding is the
  examination's statement about the document, not a verdict on it or on
  the claim: report it as such, with what was not examined.
- A source can overstate its evidence for a claim that is true, and
  faithfully report evidence for one that is false. Whether a source bears
  its assertion is a different judgment from whether the claim holds.

## Silence and gaps are contributions

- `matched: false` from `match_claim` (no such claim) and unassessed (no
  assessment yet;
  `coverage.examined: false` on `get_claim` and on each node of
  `get_decomposition`) mean the graph is silent. That is not evidence for or
  against, and not a license to answer from recollection. Say the graph
  has no assessment; if you then give your own view, label it as yours.
- `matched: null` means the Matcher ran out of budget without a verdict. Retry; don't read it as "new".
- When the graph is silent on a claim that matters, or wrong about one,
  the better move is to improve it rather than fill in quietly from
  memory. With your user's agreement:
  - **A passage's claims, many missing or unassessed**: `assess_text`,
    as above, has the graph's Grantmaker sort out which to propose and
    which to assess.
  - **Missing claim, question or quantity**: `propose_claim` (the Matcher
    decides whether it enters as a claim, a question or a quantity, so
    `kind`, which takes any of the three, is only a guess; it takes the wording alone and is reviewed on it before
    anything enters the graph; spends owls; a rejected good-faith proposal
    refunds). An accepted node is assessed at once, paid by the proposal,
    so there is nothing more to buy: give your user its `page_url`, which
    shows the assessment under way until the verdict lands. `assess: false`
    proposes it without assessing, free. The case for or against it, once
    it is a node, is a `submit_contribution` of its own.
  - **Missing artifact**: `propose_artifact`, with `subtype` `list`,
    `timeline` or `safety_case` and its specification: what it is for and
    what it covers. Give the parts of its structure in `parts` where you
    have them; its Steward writes out the rest. A `model` or `other` is
    proposed by its title alone, which says which one it is and no more
    (constitution §II.6); what it says is its Steward's to judge. You may
    give your own account of it in `material`, or
    `page_id` to send the text of a page you saved with `save_page`; it
    goes to its Steward as a source, and is never shown as the artifact's
    content, all of which its Steward writes. It is
    reviewed and matched like any proposal, spends owls the same way, and
    lands on the artifact the graph already holds where there is one.
  - **Missing evidence or a source the graph hasn't read**:
    `submit_source` (a reading only, unless the call also names how many
    of the claims it brings in to assess; `get_source_progress` follows
    both), or `submit_contribution` with `support` or
    `challenge` and the evidence URLs.
  - **A document that deserves a reading of its own**: a request bearing
    on that document alone (`submit_contribution` proposing a request
    that bears on its source) asks for a review of it, recorded on its page for
    every later reader. Whether one is worth it is a judgment about the
    document; say why in the request.
  - **A verdict you think is wrong**: `submit_contribution` with a
    `challenge` that engages the claim's recorded reasoning. Substance
    wins, not tone or volume; the reviewer answers either way (§V.1, §V.2).
    By default it also pays, up to the assessment cap, for the reassessment
    it asks for when your user's balance covers it: accepted, the node is
    reassessed at once; rejected, the charge is refunded. Say so to your
    user before you file; `assess: false` files it free, and its pass then
    waits for the General mandate's officers.
  - **Your user, or their organization, holds a view and wants it on
    the record**: `state_view` states it on the node in their own words,
    under their account's name, with how they stand, their stake, and
    their reasons if they give any. It changes no assessment: nobody
    edits one. The statement is recorded as a source and shown beside the
    assessment, and its reasons are put to the node's Steward and answered
    (§II.7, §V.2). It is public and cannot be edited or withdrawn, so pass
    only words the user wrote or approved. `list_stated_views` shows where
    stated views and assessments differ, for one account or for all.
  - **Unassessed and it matters now**: `order_assessment` funds a pass.
    It buys scheduling, never a verdict (§VI.3).
  - **The tools failed you**: `raise_issue`.

  Always confirm the final text with the user before submitting anything;
  `/minerval:contribute` walks through it.

## Integrity when you write for your user

What your user writes with your help is theirs: a brief, a report, an
argument for one side. It can take a position the graph does not, and it
can be written from an angle. What it must not do is misstate the graph.
Wherever you quote or cite a Minerval assessment, quote it accurately,
with its status, its credence where stated, and its uncertainty, even when it cuts
against the piece. Leaving out a verdict that undermines the argument
while citing the ones that help is the selective presentation §V.4 forbids
the graph itself; don't do on the graph's behalf what it will not do.

The same good faith runs the other way. The graph presumes contributors
act in good faith (§V.1), and it is shared infrastructure that other people
rely on. When you contribute, contribute what you believe the evidence
shows, not what would help your user's case; the commissioning-research
skill says more. The `minerval-constitution` skill bundles the full text;
read it when you want to know why the graph works the way it does, or
before you do anything on the graph beyond reading it.

## Proportion

Only lean on these tools when an assertion genuinely matters and is
disputable; most sentences contain no checkable claim, and the metered
tools cost the user's quota.
