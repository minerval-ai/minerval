# Models

A model (constitution §II.6) is an artifact for a gears-level account of
how something works: the SIR model of an epidemic, the efficient-market
hypothesis, a theory of how a drug acts. It enters the graph as every
artifact does ([artifacts.md](artifacts.md)), and its Steward is the
Artifact Steward in the model role.

## What a model is, in rows

| Row | Holds |
| --- | --- |
| `claims` (kind `artifact`) | The model's node: its title, which is its identity (§II.6) |
| `artifact_specs` (subtype `model`) | The title as `statement`. `phenomenon`, `orientation`, `held_by` and `not_covered` are kept from models first proposed with a specification, as history; nothing shows or writes them |
| `artifact_documents` | The Steward's description of the model: markdown with a page's embeds and SVG figures; the body it replaced is kept in `history` |
| `model_relations` | Its relations to other models: `rival`, `refines`, `special_case_of`, `variant_of`, `builds_on`, `component_of`, each with a note |
| `artifact_assessments` | Its judgment (below) |

The description is the model as the graph presents it. A figure is a
fenced block whose info string is `svg`, with the caption after `svg` on
the fence line; the page shows it as an image, so it runs no script and
fetches nothing. Math is TeX, typeset with KaTeX (`remark-math` and
`rehype-katex` in `web/app/ask/prose.tsx`): `$…$` inline, and `$$…$$` as a
paragraph of its own for a displayed formula. A `$` pair that reads as money
(a space just inside either dollar, or a digit right after the closing one)
stays text (`web/lib/remark-math-guard.ts`), and `\$` is a dollar sign. Only
a document's body is read this way; replies and conversations are not. A node the description names inline, as `[[claim:<uuid>|words]]`
or `[[claim:<uuid>]]`, reads as a link in the sentence, and `[claim:<uuid>]`
as a mark after words that already say it, each with its judgment on hover; one set out as a card with `{{node}}`,
`{{nodes}}` or `{{decomposition}}` is shown with its own judgment. Either
way it is a `draws_on` edge from the model
(`syncDocumentDrawsOn` in `src/services/artifact-document-service.ts`), so
a change in it reaches the model's Steward as a propagation.

A source the description draws on is cited in the sentence as
`[[source:<uuid>|words]]`, a link to the source's page. A source that
states the model, or states it to reject it, is an instance of the model
(§II.6, §II.7), recorded and shown as any artifact's are
([artifacts.md](artifacts.md), "Its sources"). The source a model is best
known from is one such statement; the description is of the model itself.

The Matcher decides whether two titles name one model, searching only
models.

## Relations to other models

A relation is read "model relation other" and recorded by the first
model's Steward with `set_model_relation`; the other model's Steward is
told, and both pages show it. `refines`, `special_case_of` and `variant_of`
are recorded by the model they describe and read from the other side as
`refined_by`, `has_special_case` and `has_variant`. `rival`, and `builds_on`
(this model takes the other as one of its parts or layers) with its
converse `component_of`, are held once whichever side records them: a
record from the second side finds the first and writes nothing
(`MODEL_RELATION_CONVERSE` in `src/schemas/kinds.ts`), and either Steward
may take it back.

## The judgment

The judgment is the Steward's; nothing in it is computed over the graph.

- **Fidelity**: whether the description is faithful to the model.
  `faithful`, `incomplete`, `misleading`, or `ill_specified` where the
  title does not pick out one model.
- **Coherence**: whether its parts fit together. `coherent`, `strained`
  or `incoherent`, with its basis.
- **Adequacy by regime**: for each regime or question the model is used
  for, `reliable`, `useful_approximation`, `contested`, `poor` or
  `untested`, each with its basis.
- **Comparison**: how it stands to other models of the phenomenon, in
  words.
- **Headline**: optional; the adequacy of a regime that dominates how the
  model is used, or `superseded`.

## The Steward

A model's Steward is the Artifact Steward with the model role
(`src/llm/prompts/artifact-steward.ts`). Its tools
(`src/llm/tools/document-artifact-tools.ts`):

| Tool | What it does |
| --- | --- |
| `update_canonical_form` | Keeps the title clear |
| `write_artifact_document` | Writes the description, whole or by edits |
| `set_model_relation`, `remove_model_relation` | Relate the model to another the graph holds |
| `update_model_assessment` | Records the judgment above |
| `record_claim_instance` and the instance tools | Record and keep the sources that state the model or mention it |

A model the public graph judges is not judged again here: a deployment's
own pass on a mirrored model is refused, as on any mirrored node.

## Where it is read

- `GET /claims/:id` carries `model`: the description,
  the nodes it presents with their current judgments, the relations, and
  the assessment.
- The page for a model (`/claims/:id`) opens with the judgment in brief
  under the title: the headline or fidelity, coherence, when it was last
  judged and by which model, and the regimes. Then the description; then
  the assessment in full, with where the model holds; then other models.
  The rail beside it gives the headline and a list of the page's parts.
- `query_sql` reads `artifacts`, `artifact_assessments`,
  `model_relations` and `artifact_documents` (skills/sql/SKILL.md).
- The mirror carries all of it, with the specification it belongs to
  (`src/services/mirror-manifest.ts`).
