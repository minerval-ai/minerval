# Models

A model (constitution §II.6) is an explicit account of how something works,
or how it is understood to work: it names the moving parts, says how they
interact, and explains or predicts something as a result. The SIR model of
an epidemic, the efficient-market hypothesis, a theory of how a drug acts,
a framework someone uses to decide how much to give: each is one model. A
model is an artifact, so it enters the graph as every artifact does
([artifacts.md](artifacts.md)), and its Steward is the Artifact Steward in
the model role.

## What a model is, in rows

| Row | Holds |
| --- | --- |
| `claims` (kind `artifact`) | The model's node: its title, and the words of its specification as its text |
| `artifact_specs` (subtype `model`) | The specification's words; the `phenomenon` it accounts for with its `orientation` (`descriptive` or `prescriptive`), which come together; `held_by`, who holds it; `not_covered` |
| `artifact_documents` | The neutral description of its gears, markdown with a page's embeds; the body it replaced is kept in `history` |
| `model_components` | One row for each node the model is built from: its `role` (`mechanism`, `assumption`, `prediction`, `scope_condition`) and `statement`, what the model needs of that node |
| `model_relations` | Its relations to other models: `rival`, `refines`, `special_case_of`, `variant_of`, each with a note |
| `artifact_assessments` | Its judgment (below) |

A component is a node the graph holds, with its own Steward and its own
assessment. The model does not restate it; it says what role the node plays
and what the model needs of it. Every component and every node the
description embeds is a `draws_on` edge from the model
(`syncDocumentDrawsOn` in `src/services/artifact-document-service.ts`), so
a change in any of them reaches the model's Steward as a propagation.

Two descriptions are one model when they posit the same gears. The Matcher
decides, as it decides every artifact's identity, searching only models.

## The judgment

The judgment is the Steward's; nothing in it is computed over the graph.
The statuses of a model's components are what its Steward judges with,
not a sum that becomes the model's standing.

- **Fidelity**: whether the description is faithful to the model as its
  holders hold it, neither a strawman nor a sanewash. `faithful`,
  `incomplete`, `misleading`, or `ill_specified` where the specification
  does not pick out one model.
- **Coherence**: whether the gears fit together as held. `coherent`,
  `strained` (a tension, or a premise the model needs and does not state),
  or `incoherent_as_held`, with its basis. A finding of incoherence is a
  finding, not a failure of charity.
- **Adequacy by regime**: for each regime or question the model is used
  for, `reliable`, `useful_approximation`, `contested`, `poor` or
  `untested`, each with its basis. A model good in one regime and poor in
  another is both.
- **Comparison**: how it stands among its rivals, in words.
- **Headline**: only where one is honest, the adequacy of the regime that
  clearly dominates how the model is used, or `superseded` where a better
  model has replaced it in its own domain. Most models have none, and the
  page shows the regimes instead.

A prescriptive model (one that says what to do) is judged on the same
terms. Its adequacy is whether doing what it says achieves what it is for,
in each regime; whether that end is right is not the model's to answer.

## The Steward

A model's Steward is the Artifact Steward with the model role
(`src/llm/prompts/artifact-steward.ts`, `MODEL_ROLE_PROMPT`). Its tools
(`src/llm/tools/document-artifact-tools.ts`):

| Tool | What it does |
| --- | --- |
| `restate_model_spec` | Writes out the specification's parts from its words, once |
| `write_artifact_document` | Replaces the description whole |
| `write_model_component`, `remove_model_component` | Add, change or remove a component |
| `set_model_relation`, `remove_model_relation` | Relate the model to another the graph holds |
| `update_model_assessment` | Records the judgment above |

A model the public graph judges is not judged again here: a deployment's
own pass on a mirrored model is refused, as on any mirrored node.

## Where it is read

- `GET /claims/:id` carries `model`: the specification, the document, the
  components with their nodes' current judgments, the relations, and the
  assessment.
- The page for a model (`/claims/:id`) shows the description with its
  embedded nodes as the graph holds them now, the components by role, the
  regimes, and the rivals.
- `query_sql` reads `artifacts`, `artifact_assessments`,
  `model_components`, `model_relations` and `artifact_documents`
  (skills/sql/SKILL.md).
- The mirror carries all of it, with the specification it belongs to
  (`src/services/mirror-manifest.ts`).
