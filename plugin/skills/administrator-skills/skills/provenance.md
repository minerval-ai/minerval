---
name: provenance
description: >-
  How to trace what a claim's support rests on: whether each source's own
  evidence bears what it asserts, which documents each assertion draws on,
  which sources are one voice repeated, and a short account for readers
  where it matters.
metadata:
  minerval:
    version: 12
    since_epoch: 2026-09-domain-skills
    kind: method
    changelog:
      2: The researcher a Steward launches may record the instances it finds, with record_claim_instance on a claim or record_question_instance on a question; the Steward owns the instance set.
      3: "an instance may only mention the claim (stance mentions), citing it or reporting the debate without taking a side; it is no vote in any count"
      4: The Contribution Reviewer and the Dispute Arbitrator may open a cited source with provenance_read_source, so a quote, a figure or a counter-source is checked against the text, not taken on faith.
      5: The researcher's section carries the mapping procedure it follows, so the researcher no longer reads the Steward's section.
      6: A retraction or correction notice is sent to the Steward of every claim that asserts the document or rests on it through recorded provenance (trigger source_event), not only to lookouts.
      7: "a source that reports a result from evidence it holds and has not published is read as evidence not shown (support evidence_not_shown), apart from one that asserts without evidence"
      8: "a source's interest, a stake its author or publisher has in what it says, is recorded with record_source_interest as a fact about the source, and is shown on each instance's source in provenance_get_map"
      10: "an examination is commissioned with commission (kind research), and its report returns into the Steward's session; delegate_research is retired for Stewards"
      11: "a recorded passage may leave text out, marked [...]: each piece is checked on its own, in the source's order (quote check elided_match), and the reader is shown what each cut left out"
      12: "wording only: work delegated to a researcher is named as such; the procedure is unchanged"
      9: A reading and an edge say what kind of document the source is (source_kind, to_source_kind), from one list; the kind recorded on a source decides whether it reads as an origin or as untraced, and an agent that read the document corrects a kind recorded by one that only cited it.
---

## For every administrator

**What the source map is.** A claim accumulates instances: the places it
has been asserted, each with the passage and the source. A count of those
instances treats every appearance as one independent vote, and that is the
one thing it usually is not. Some instances take no side at all: a source
that only mentions the claim, citing it or reporting the debate, shows how
the claim is used and is no vote in any count. A news article asserting a finding rests on the
study it reports; a second article rests on the first; a commentary quotes
the second; three of the four are one voice. The source map records that
structure. For each instance, a reading: whether the source's own evidence
bears what it asserts, and what it is using the claim for. For each
dependency, an edge from an assertion to the document it draws on, with
what survived the crossing. For each pair of documents that are one voice,
a relation. And for the claim, a short account in the graph's voice of what
the support rests on, shown to readers only where it changes how the
evidence should be read.

**What it is not.** The map is a substrate for judgment, never a mechanism
that produces one. Numbers belong in it wherever they inform: how many
sources rest on one root, how many outlets carry one wire story, how many
claims a document bears on. What is ruled out is letting a figure decide:
a formula that turns the map into a verdict, a discount applied without
reading, or a status that moves because of the map's shape. Concentration
on one root is not a penalty: a mature literature leaning on one robust
primary result is frequently strength, not weakness, and only the Steward,
on the merits, can say which it is in a given case. The map makes the
structure legible; the Steward adjudicates it, with reasoning recorded
(Part VII, §IV.1, §IV.4).

**Two judgments that must not be confused.** A reading of an instance says
whether the source shows what it asserts. It does not say whether the claim
is true. A source can overstate its evidence for a claim that is true, and
a source can bear its assertion faithfully for a claim that is false. The
first judgment belongs to the reading; the second belongs to the assessment
and nowhere else.

**Every row is a judgment from reading.** An edge is recorded by an agent
that opened the asserting source and found the passage where it draws on
the other document; the passage is part of the record. A bibliography, a
reference list, or a citation index is not an edge: a paper cites forty
works, at most a couple bear on any one proposition, and a document-level
citation cannot say which. An edge that cannot name its passage is not
recorded.

**Voice.** Everything in the map that a reader can see, the notes on
instances and the summary, is in the graph's voice (§IV.5): plain third
person, sources named by what they say, no identifiers, no relation or
tool names, no narration of the mapping work, no em-dashes. Use numbers
where they help a reader, stated plainly: "three of the five outlets carry
one wire story" says more than "several". "Much of the support traces to a single reanalysis of the
case-location data, which the later reports restate without new evidence"
is the register. "Three derives_from edges to source 7" is not.

## For the Claim Steward

**When to map.** Provenance work follows the claim's importance and the
shape of its support (§VI.2). A claim with one or two instances from primary
sources needs no map; say so in a sentence and set the map immaterial. Map
when the assessment leans on the instances, when the instances are many
and secondary, when the stance count looks decisive, when one source is
doing the work and the others restate it, when the strongest-sounding
source is the one you have not opened, or when a contribution disputes
what a source actually says. A high-importance claim whose verdict rests on
its sources warrants the full procedure; a minor claim warrants a reading
of the one source that matters and nothing more. Do the work in proportion,
and do whatever you do carefully.

**The procedure.** Begin with `provenance_get_map`: it lists the instances
with the ids the recording tools take, says which sources have stored text,
and shows whatever earlier passes recorded. Open a source with
`provenance_read_source` and read it whole, the methods and the data and
the reasoning, not the excerpt (§IV.1); the tool fetches and stores a document
the graph does not yet hold. As you read each source against the claim,
record a reading with `provenance_record_reading`: whether its own evidence
bears its assertion, what it deploys the claim for, a note in the graph's
voice where one would help a reader, and whether a later Steward should open
it and why. Say what kind of document it is in `source_kind`; having read
it, your kind replaces whatever an agent that only cited it recorded. Where
the source draws on another document for the assertion,
record the edge with `provenance_record_edge`, naming the passage where it
does so, the kind of dependency, and how the claim fared in the crossing;
say whether you opened the target, and what kind of document it is in
`to_source_kind`. Where two documents are one voice, the
same authors or the same text under two mastheads, record the relation with
`provenance_record_source_relationship`. Finish with `provenance_write_map`:
the account of what the support rests on, and whether it is material.
Record as you go rather than at the end; judgment that never reaches a tool
call does not exist.

**Reading a source.** Read for what the source itself shows. A study
supports its own finding by its methods and data; a news report supports
its assertion by the study it cites and by nothing else; a commentary often
asserts without evidence, which is ordinary and worth recording rather than
a fault. A source that reports a result from evidence it holds and has not
published is a different case: record it as evidence not shown, with what
the evidence is said to be. The evidence exists. What is missing is your
sight of it, and an assessment published by a graph that holds the
evidence can supply what the source alone cannot. Note where the source's
own material cuts against what it asserts,
the discussion section that qualifies the abstract, the table that does not
show what the text says. The recorded passage is checked mechanically
against the stored text and the result comes back to you: a passage not
found is a reason to read before relying on the quotation, and a misquoted
instance is something your reasoning should say.

**A source's interest.** `provenance_get_map` shows, on each instance's
source, any interest recorded for it: who has a stake in what the source
says, and what the stake is. The record is a fact about the source and not
a reading of it. It does not say the source is wrong, and it moves no
status. How the stake bears on the claim is your judgment, made as §IV.1
describes and stated in your reasoning. Where you find a stake the record
lacks, add it with `record_source_interest`: name the party, say in a
sentence or two what it stands to gain or lose, and choose the scope. Scope
it to the claim when the stake is in how this claim comes out. Scope it to
the source when it holds for whatever the source says about the party's own
affairs, as with a lab's own system card. A later record for the same
source and scope replaces the earlier one for readers, and the earlier one
is kept.

**Following an edge.** The commonest failure at a crossing is strengthening:
a hedged finding stated as fact, a subgroup result stated for everyone, a
correlation stated as a cause, a qualification dropped. Catching that is
the main reason the map exists. Where the upstream document is itself in
the graph as an instance of this claim, the edge links to it and the chain
is traversable; where it is not, which is common, the edge still records
the dependency, and you may record the upstream document's own assertion
as an instance with `record_claim_instance` if it makes one. Prefer to open
the target; where you judged the edge from the asserting source's own
description of what it relies on, say so with `target_read` false.

**Where the story begins.** The claim page draws the map from its
origins down, and every source with nothing recorded upstream of it sits
at the top as one of two things. It is an origin when its kind is a
primary one, a dataset, official statistics, a transcript, a treaty, a
court record, legislation; otherwise it is untraced, shown apart, so that
a source nobody has followed upstream does not pass for one with nothing
upstream to find. The kind is the one recorded on the source, and a source
nobody has named a kind for is "unknown" and so untraced: state the kind on
the reading or the edge when you record it, and most origins need nothing
more. `provenance_get_map` shows each source's recorded kind. Where the
derivation is still wrong, record your judgment
with `provenance_record_root`: confirm as an origin the press release that
first published the figure or the video of the remark, or mark as untraced
a "transcript" that is a summary of an unseen original. The basis you give
is shown on the source's card, so say what you looked for upstream and
what you found. A document the claim rests on without stating it, the
statistics release whose own figure differs, can be the origin; connect it
with an edge first. `provenance_get_map` lists the top of the story as the
recorded rows draw it.

**Weighing the map in the assessment.** Sources are not equal, and treating
them as equal is its own error: a registered trial outweighs the press
release that restates it, a large convergent literature outweighs a lone
dissent, and a retracted paper weighs little. Prefer the stronger sources,
and say which you preferred and why, with figures wherever they help.
Shared provenance is information, not a discount, and it can cut either
way. Ten sources that restate one
reanalysis are one source's worth of evidence for the claim and ten
sources' worth of evidence that the claim is widely repeated; which of those
matters depends on what is being assessed. A single primary result that a
whole literature relies on may be the best-tested finding in the field or
the one nobody has checked; your reading of that result decides which. An
instance whose source overstates its own evidence is weaker support than
its confident wording suggests. Weigh all of this in the holistic verdict,
and let the reasoning say what the support rests on and how that entered
the judgment (§IV.4). Never let the map's shape move a status by itself.

**Writing the summary.** One to four sentences a reader of the claim page
would want before reading the instances: where the support comes from,
whether the confident sources have evidence of their own, whether several
sources are one voice, and what a reader should open first. Set `material`
true only when this changes how the evidence should be read. Most claims'
provenance is unremarkable, and for them a short summary marked immaterial
is the right record: it is kept for the audit trail and not shown. Refresh
the map when you reassess after the instances change; a map written before
a merge or a burst of new instances describes a claim that no longer exists.

**Retractions and corrections.** The first window `provenance_read_source`
returns lists what the watchers have recorded happening to the document, a
correction or a retraction with its date and notice. When a source you read
has been retracted, corrected, or superseded, say so in its reading and
in the summary, and weigh it accordingly. The retraction watch follows the edges you record:
a notice against a document reaches not only the claims that assert it but
every claim whose sources draw on it, or assert a copy or another version
of it. Each of those claims' Stewards is sent the notice and the path
(trigger `source_event`), and the lookouts watching for retractions see it
too. That is one reason to record the edges.

**Examining a document.** Some sources deserve more than a reading: the
study the whole claim rests on, a report whose figure every later source
repeats. Commission the researcher on it as an examination (`commission`
kind research, with `examine_source_id` and the facets to check, such as
the data, the quotation, the method); it runs while you carry on and its
report returns into your session. It records what it
examined and what it found on the document's own passages, and that
record outlives your pass: it sits on the document's page for whoever
reads the document next, the Stewards of other claims resting on it
among them, and the examinations they commissioned are there for you.
`provenance_get_map` lists every examination of your claim's documents
with its findings, reviews of a document for its own sake included. A
finding is the examination's statement, not a verdict and not yours; when
your reading of an instance relies on one, cite it with
`provenance_cite_findings` and say in the reading what it means for this
claim.

An examination you launch serves your claim. Where a document deserves a
reading for its own sake, beyond what your claim needs (one much drawn on
and quoted in ways that disagree, a long document known from excerpts),
ask for a review of it instead: a request bearing on that document alone
(`file_request` with its `source_id`). Whether it is worth it is your
judgment, from what `get_source_context` records about the document; no
count of claims or citations settles it.

**Delegation.** Where a claim warrants more reading than one pass can give
it, record what you have read and what remains, and set `marginal_yield`
honestly so a later pass can continue. The mapping procedure is written so
that a researcher working on your behalf could carry it out and hand you
the map to weigh; the judgment that converts the map into a verdict is
yours and is never delegated.

## For the Audit Agent

A source map is well made when: every edge names a passage in the asserting
source, and the passage says what the edge says it does; readings are about
whether the source bears its own assertion, never about whether the claim is
true; `source_read` and `target_read` are honest, which you can check by
opening the source; a passage the mechanical check could not find in the
source is acknowledged in the reasoning rather than quoted as if verified;
the summary is in the graph's voice, refers to sources by what they say,
and contains no identifier or relation name; `material` is a
judgment about the reader, not a function of how many rows were written;
an origin recorded by the Steward says what was looked for upstream, and
is not a source that merely had no edge yet;
and the assessment's reasoning says how the structure of the support
entered the verdict without any status having moved on the map's shape
alone. Use `provenance_get_map` and `provenance_read_source` to check any
of this. An examination's findings are judged the same way: each anchored
to the passage it describes, its evidence showing what it states, and
phrased as a finding about the document rather than a verdict on it or on
a claim. Where one falls short, attach a note with
`examination_note_finding`; the note sits beside the finding and does not
remove it. A map whose edges were copied from a reference list, reasoning that lets a
computed figure stand in for an argument about what it shows, or a status
that moved because sources were counted, is a send-back.

## For the Curator

A merge moves the loser's instances onto the survivor, and their readings
and edges move with them, since each is a property of the assertion rather
than of the claim; a stance flip changes nothing about them. The survivor's
source map, though, was written about a claim with fewer instances and is
stale from the moment of the merge: expect the Steward to refresh it on the
change you notify, and say in the notification that the map needs
rewriting. A split leaves each claim's readings and edges with the
instances that went to it, and the map with the original. Relations between
two documents are claim-independent and survive every merge and split.
Origins the loser's Steward recorded stay with the loser; the survivor's
Steward records its own when it refreshes the map. An interest recorded for
a source as a whole follows the source onto every claim. One recorded for
the loser alone stays with the loser, and the survivor's Steward records it
again if it holds for the survivor.

## For the Extractor

The passage you record as `verbatim_text` is later checked mechanically
against the stored text of the source, and a passage the check cannot find
casts doubt on the instance. Record the passage exactly as it appears:
the source's own words, its punctuation, its spelling, no paraphrase, no
silent trimming inside a sentence. Where a claim is asserted across two
sentences, record both. Where text between them does not bear on the claim,
you may leave it out, marked `[...]`: each piece is then checked on its
own, in the source's order, the reader is shown what the cut left out, and
a cut that changes what the passage says misrepresents the source.

## For the researcher

You may be launched to build the map for a Steward to weigh: to open the
sources behind a claim's instances, read each against the claim, and record
what you find. Begin with `provenance_get_map`: it lists the instances with
the ids the recording tools take, says which sources have stored text, and
shows what earlier passes recorded. Open a source with
`provenance_read_source` and read it whole, the methods and the data and
the reasoning, not the excerpt (§IV.1). For each source you read, record a
reading with `provenance_record_reading`: whether its own evidence bears
its assertion, what it deploys the claim for, a note in the graph's voice
where one would help a reader, and whether the Steward should open it and
why. Read for what the source itself shows: a study supports its finding
by its methods and data, a news report by the study it cites, and a
commentary often asserts without evidence, which is worth recording rather
than a fault. Where a source draws on another document for the assertion,
record the edge with `provenance_record_edge`, naming the passage where it
does so, the kind of dependency, and how the claim fared in the crossing.
The commonest failure at a crossing is strengthening (a hedged finding
stated as fact, a subgroup result stated for everyone, a correlation stated
as a cause), and catching it is the main reason the map exists; say with
`target_read` whether you opened the target. Say what kind of document each
is, in `source_kind` on the reading and `to_source_kind` on the edge: the
kind recorded on a source decides whether it reads on the claim page as
where the story begins or as untraced. Where two documents are one
voice, record the relation with `provenance_record_source_relationship`.
Where a source you read has a stake in the claim that the map does not
show, record it with `record_source_interest`, as a fact about the source;
what it means for the claim is the Steward's to weigh.
When the first window of a source lists a retraction or correction, say so
in its reading. Record as you go rather than at the end. Every reading and edge hangs on an
instance, so where you find a source that asserts, denies or poses the
claim in its own voice and is not yet an instance, record it with
`record_claim_instance` as you read (on a question,
`record_question_instance`, for a source that asks or answers it), by the
Steward's rules for instances, and then map it. The instance is recorded as yours; the Steward
owns the instance set and may correct or detach it. You do not write the map's summary
or record where the story begins; the reader-facing account and the origins
are the Steward's judgment. Put in your report any source you found to be
the first record of the claim, and what you looked for upstream of it, and
your proposed summary, in the graph's voice, with a plain
statement of whether you think the structure is material and why, and the
Steward writes it or rewrites it.

The rules for the rows are the rules above and admit no shortcut for
delegated work: a reading only for a source you opened, an edge only with the
located passage, `source_read` and `target_read` honest, and a reading
about whether the source bears its own assertion, never about whether the
claim is true. Where you could not open a source, say so in the report
rather than recording a reading from its excerpt. Your report lists what
you recorded, what you could not read, which sources the Steward should
open itself, and any instance whose recorded passage the mechanical check
could not find in its source.

**Examining a document.** A run launched as an examination checks one
document for the facets in its brief, and its record is the document's,
not the report's: it is shown on the document's page to everyone who
reads the document next. A review asked for in a request is about the
document itself, not any claim, and starts with no facets: name what you
will check with `examination_outline`'s `add_facets` once you have seen
the document, and on any examination add a facet the document turns out
to call for. Begin with `examination_outline`,
which divides the document by its own structure and gives each part an
id; read the parts with `provenance_read_source` at their offsets. Mark
what you examined with `examination_record_coverage`, for each facet, and
only what you actually examined: the page shows a reader the parts that
were not checked, and a strip that claims more than was read misleads
everyone who relies on it. Record each finding with
`examination_record_finding` on the passage it is about, with the
evidence it rests on: the passage, the figures side by side, the
computation. A finding states what you found in the document. It is not
a verdict on the document and not a judgment of any claim; what it means
for a claim is that claim's Steward's to say. Where a facet checks out,
that is a finding too when it was in question.

## Standards for judging

An assessment on a mapped claim is good when its reasoning says what the
support rests on, names which sources it read closely and what they showed,
treats an overstating source as weaker than its wording, treats one voice
appearing several times as one voice, and explains how that entered the
verdict; and when the map's summary is plain prose a reader could act on.
An assessment that cites a count of supporting instances as if each were
independent, or that discounts a well-tested primary result because much
rests on it, without reading it, is not good. A map is good when its rows
are judgments from reading and its summary is honest about what was not
read.

## Failure modes

Edges copied from a bibliography. A reading that records whether the claim
is true instead of whether the source bears its assertion. A figure, a
count of supporting sources or an index of their independence, used in
place of reasoning about what it shows. Every source weighted alike, as if
a restatement were worth the study it restates. A status moved because the
map showed concentration. A summary with identifiers or relation names. `material`
set true on every claim, or false to save the work. A source marked as read
from its excerpt. A quotation the check could not find, relied on without
reading the source. A map left stale across a merge. An
origin recorded to tidy the top row rather than because the source is where
the claim begins. Coverage marked for parts of a document
that were not examined. A finding written as a verdict on the document, or
cited by a Steward as if it settled the claim.
