# Models

A model (constitution §II.6) is an artifact for a gears-level account of
how something works: the SIR model of an epidemic, the efficient-market
hypothesis, a theory of how a drug acts. It enters the graph as every
artifact does ([artifacts.md](artifacts.md)), and its Steward is the
Artifact Steward in the model role.

## What a model is, in rows

| Row | Holds |
| --- | --- |
| `claims` (kind `artifact`) | The model's node: its title, and the words of its specification as its text |
| `artifact_specs` (subtype `model`) | The specification's words; the `phenomenon` it accounts for with its `orientation` (`descriptive` or `prescriptive`), which come together; `held_by`, optionally, who uses it; `not_covered` |
| `artifact_documents` | The Steward's description of the model: markdown with a page's embeds and SVG figures; the body it replaced is kept in `history` |
| `model_relations` | Its relations to other models: `rival`, `refines`, `special_case_of`, `variant_of`, each with a note |
| `artifact_assessments` | Its judgment (below) |

The description is the model as the graph presents it. A figure is a
fenced block whose info string is `svg`, with the caption after `svg` on
the fence line; the page shows it as an image, so it runs no script and
fetches nothing. A node the description embeds or links is shown with its
own judgment, and is a `draws_on` edge from the model
(`syncDocumentDrawsOn` in `src/services/artifact-document-service.ts`), so
a change in it reaches the model's Steward as a propagation.

The Matcher decides whether two specifications name one model, as it
decides every artifact's identity, searching only models.

## The judgment

The judgment is the Steward's; nothing in it is computed over the graph.

- **Fidelity**: whether the description is faithful to the model.
  `faithful`, `incomplete`, `misleading`, or `ill_specified` where the
  specification does not pick out one model.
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
| `restate_model_spec` | Writes out the specification's parts from its words, once |
| `write_artifact_document` | Writes the description, whole or by edits |
| `set_model_relation`, `remove_model_relation` | Relate the model to another the graph holds |
| `update_model_assessment` | Records the judgment above |

A model the public graph judges is not judged again here: a deployment's
own pass on a mirrored model is refused, as on any mirrored node.

## Where it is read

- `GET /claims/:id` carries `model`: the specification, the description,
  the nodes it presents with their current judgments, the relations, and
  the assessment.
- The page for a model (`/claims/:id`) shows the description first, under
  the title; then the assessment, with where the model holds; then other
  models. The specification is beside it.
- `query_sql` reads `artifacts`, `artifact_assessments`,
  `model_relations` and `artifact_documents` (skills/sql/SKILL.md).
- The mirror carries all of it, with the specification it belongs to
  (`src/services/mirror-manifest.ts`).
