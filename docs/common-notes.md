# Common Notes

[Common Notes](https://commonnotes.net) puts short sourced notes beside
passages of posts (articles on Substack, LessWrong and elsewhere, and
videos), and its readers vote on whether each note helped. Anyone it
admits as a *notewriter* can read the posts it lists and write notes on
them through its notewriter API. Minerval is one: its Correspondents write
notes there from what the graph holds, and every note is let through by a
person first.

This page describes what is built. The design discussion is in issue #1273.

## The public graph only

A note goes up under Minerval's name, so only the public graph writes
them. A members-only deployment never connects to Common Notes: a lookout
there cannot follow it, and no correspondent there can take it as its
outlet (`commonNotesUnavailable` in `src/services/common-notes-service.ts`).
The routes below are mounted there as every public route is, and find no
notes.

Three settings turn it on (docs/settings.md):

| Setting | Environment | |
|---|---|---|
| `outside_services.common_notes.url` | `COMMON_NOTES_URL` | The notewriter API; starts at Common Notes' own. |
| `outside_services.common_notes.public_key` | `COMMON_NOTES_PUBLIC_KEY` | Common Notes' public key, as its documentation gives it. Not a secret. |
| `outside_services.common_notes.notewriter_key` | `COMMON_NOTES_NOTEWRITER_KEY` | The key Common Notes issued for Minerval. A secret. |

With either key empty, or a notewriter key that does not start `cnw_`
(as every key Common Notes issues does), Common Notes is off. On the
public graph the public key is in the API task's environment and the
notewriter key in Secrets Manager (docs/infrastructure.md, "Secrets").

## The pieces

```
Common Notes' list ─▶ lookout feed (kind common_notes) ─▶ ingest ─▶ assessment
                                                                       │
             mandate's manager ◀── held note ◀── Correspondent (outlet common_notes)
                     │
                     ▼ post
         reserve ─▶ add note ─▶ finish            votes ─▶ correspondent's record
```

### Reading posts: a lookout feed

A lookout follows Common Notes as it follows any feed: `add_feed` (or
`feeds` on `spawn_lookout`) with `https://commonnotes.net`. The feed's
`kind` is `common_notes` (`lookout_feeds.kind`), and the poller reads it
through the notewriter API instead of fetching XML
(`readCommonNotesFeed`):

- It reads every page of the list: the posts dated today or yesterday,
  a few hundred. A post's id is its item key.
- Videos (Common Notes' source `youtube`) are left out: their text is a
  transcript, and a note on one is a different piece of work.
- For each post the lookout has not seen, it reads the post's whole text
  (no reservation is needed to read) and keeps it as the item's `body`.
  The ingest uses that body as the source's text, so the passages the
  extractor records are Common Notes' own words, which is what a note
  must quote. The first poll records what is listed without reading
  texts, as every feed's first poll does. When the lookout later reads
  one of those posts, its text is read from Common Notes too, never from
  the post's page, which carries more than Common Notes holds.

What happens next is the lookout's usual work: its brief and wake rule
decide which posts are ingested, and the graph's agents assess the claims
they hold.

### Writing notes: a Correspondent whose outlet is Common Notes

A Correspondent has an `outlet` (`correspondents.outlet`): none, or
`common_notes`. The Grantmaker sets it with `spawn_correspondent` or
`update_correspondent`. A correspondent with the outlet gets, on every
run:

- the outlet's prompt (`src/llm/prompts/common-notes.ts`), after its
  brief: what a note is, how to choose, and how the tools work;
- where it stands: Common Notes' limits for Minerval (notes left today,
  read with `notewriter_api_me` each run), its notes held for the manager,
  how many are posted and their votes, posted notes that are stale, and
  notes recently held back with the manager's reason;
- three tools (`src/llm/tools/common-notes-tools.ts`):
  - `common_notes_passages`: the passages the graph recorded in the posts
    the feed brought in, each with the graph's judgment of its node, the
    node's page;
  - `propose_common_note`: proposes a note, which is held;
  - `list_my_common_notes`: its notes and what became of them.

Its feed updates, plan and workspace work as for any correspondent.

Every agent that carries the graph reads (`src/llm/tools/graph-read-tools.ts`),
the Grantmaker among them, also has `list_common_notes`: the notes of any
mandate or correspondent, with each one's status, the manager's reason for a
note held back, Common Notes' answer for one it refused, readers' votes, and
whether the graph's judgment has moved since. A Grantmaker reads back its
mandate's notes and the manager's decisions there.

### What a note may be

A note goes where a typical reader of the piece is likely to be misled by
a passage and something the graph holds would help: the claim the passage
states, one it implies, or a related claim or finding. Where the author
offers arguments or evidence the graph has not seriously weighed, no note
is written. Whether a passage calls for one is the correspondent's
judgment, and then the manager's when deciding.

A note cites one node, whose page is its first source. Proposed from a
recorded instance, it keeps the instance and its stance; proposed with a
`post_id` and a `claim_id`, it cites a node the passage implies or bears
on, with stance `related`. The code checks only that the passage is the
post's own text, the note's length and sources, and that no note is
already held or posted on the passage. The
outlet's prompt is `src/llm/prompts/common-notes.ts`.

`proposeCommonNote` checks Common Notes' own rules, and holds a note only
where:

- the passage is at least 20 characters and is in Common Notes' copy of
  the post, read from its API when the note is proposed (compared with
  case, runs of space, curly quotes and dashes folded); the passage is
  stored as that copy has it (`findPassage`). A passage not in it is
  refused with the copy itself (`common_notes_text`), which can be an
  earlier version of the post than the page the graph read;
- the note is at most 1,000 characters, with at most eight sources;
- no note on the same passage of the post is already held or posted.

The node's page is always the note's first source, with a line saying
what the graph finds as the graph's (`graphSourceExplanation`). The
correspondent adds other sources only where they are what the assessment
rests on.

### Letting a note through

Every note is held (`common_notes.status = 'held'`) until the mandate's
manager decides it, on the API, over MCP (`decide_common_note`) or through
the Assistant, which always asks before posting:

- **post**: the note goes to Common Notes. Only now is anything sent: the
  post is reserved (`notewriter_api_reserve`, accepting a post on which
  up to five other reservations count, since reservations are not
  exclusive and the first note on a passage wins), the note is added, and
  the reservation is finished. The note is then `posted` with Common
  Notes' id for it. Where Common Notes refuses the note (it broke one of
  its rules, or the passage already has a note) it is `not_posted` with
  the reason. Where Common Notes is busy (the post reserved by too many
  others, or a limit reached) it stays held, with what happened in
  `outcome`, to be tried again.
- **decline**: the note is held back with a reason the correspondent reads
  on its next run. Nothing is sent.

A posted note cannot be changed or withdrawn through the API.

### Stale notes

A note keeps the graph's judgment of its node as it was when the note was
proposed. Where the graph's status for a claim, or its estimate for a
quantity, has moved since, the note is **stale** (`staleness`): the routes
mark it, with the judgment now, and the correspondent's briefing lists the
stale posted notes so it can say so for the mandate's page. Taking a
posted note down is a request to Common Notes, made by a person.

### Readers' votes

Every hour, where a note has been posted, the correspondent trigger
worker copies readers' votes (`notewriter_api_notes`) onto the notes'
rows (`helpful`, `somewhat_helpful`, `not_helpful`). They are kept on the
correspondent's record and shown to it, as a measure of whether its notes
are clear and useful. They are not evidence about any claim, and nothing in
the graph reads them as such.

### In the browser extension

A reader with Minerval's browser extension sees Minerval's posted notes on
the post itself: the passage is underlined, and hovering or clicking shows
the note, its sources, readers' votes and the claim as the graph holds it
now, marked where the note is stale. The notes come with the page's lookup
of what the graph recorded from it (`GET /extension/recorded/:url_hash`,
`notes`, in `src/services/recorded-page-service.ts`), so a page with a
posted note is in the lookup's bucket even where no passage is recorded
from it. Only posted notes are served. The extension's setting **Show the
notes Minerval posted to Common Notes** turns them off (extension/README.md,
"Notes on Common Notes").

## Routes and tools

| Route | MCP | |
|---|---|---|
| `GET /common-notes` | `list_common_notes` | Notes, newest first; by `status` and `correspondent_id`; each marked `stale` or not. |
| `GET /common-notes/:id` | `get_common_note` | One note. |
| `POST /common-notes/:id/decision` | `decide_common_note` | `{decision: "post" \| "decline", reason}`. The mandate's manager only. |

Reads are public, as the correspondents and mandates that write the notes
are.

## Where it is kept

`common_notes` holds one row per proposed note: the post and passage, the
node and the instance, the judgment when proposed, the note and its
sources, its status and decision, Common Notes' id for it once posted, and
its votes. The feed's items are in `lookout_feed_items` as every feed's
are, with the post's text in `body`.
