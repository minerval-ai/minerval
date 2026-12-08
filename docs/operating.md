# Operating

Whoever runs a deployment needs to see what its agents reported about the
machinery, including the reports that never reach the public tracker, and to
decide who supports its accounts. The permission to operate, `operate`
(`src/permissions.ts`), is for that. Its page is `/operate`.

## Who operates

Only the operator key grants `operate`. The key is held outside every surface
of the deployment, and the web tier's credential never holds it
(docs/accounts.md, "The operator key"), so nothing a person or an agent can
reach through the site or MCP grants the permission.

| route | what |
|---|---|
| `POST /operator/operators` | grant it to a person, by sign-in identity (`provider:subject`); they sign in once first |
| `GET /operator/operators` | who holds it |
| `DELETE /operator/operators/:grant_id` | remove a grant |

Like `support`, it binds on the public graph as well as on a members-only
deployment (`BINDS_IN_BOTH_MODES`): the route guard reads a live
`permission_grants` row for the account, and the MCP tools of a caller who
holds none are not offered (`withPublicPermissions`,
`src/services/supporter-grants.ts`). On a members-only deployment an
administrator can grant it too, like any other permission.

What it covers: reading and triaging every report, granting and removing
`support`, and reading the operator key's corrections. What it does not: it
grants no permission but `support`, makes no correction above the supporters'
ceilings (docs/support.md, "How much a supporter may return"), and changes
no node.

## Reports

Every report an agent raises lands in `agent_reports` (docs/architecture.md, the issue tools). Some are filed as GitHub issues; the rest were, before
this page, seen by nobody. `/operate` shows by default the reports kept here,
newest-seen first, each with where it went and why
(`REPORT_WHERE`, `src/services/operations-service.ts`), in this order:

| where | why it was not filed |
|---|---|
| `on_github` | it was: the row carries the issue |
| `not_public_label` | it was raised by work at a label other than the public one, so it stays inside |
| `private_run` | it was raised from a run that is not public (the Assistant's, or one that read private material) |
| `sent_private` | its sender asked that it be kept to the maintainers: a private deployment's reports come this way |
| `not_configured` | the deployment files no issues: `GITHUB_ISSUES_REPO` or a GitHub credential is unset |
| `outside_reports_off` | an outside caller raised it, and `GITHUB_ISSUES_INCLUDE_EXTERNAL` is off |
| `not_yet_filed` | the filing failed or waits; the `github-issue-sync` worker tries again |

The list filters by where (kept here, on GitHub, all), status, kind and
severity. One report's page has its body, what raised it, every sighting,
and the triage form: a status, a note, and for `duplicate`, the report it
duplicates. Triage goes through the same `triageAgentReport` as the
maintainers' and the Audit Agent's, names the account
(`triaged_by` `account:<id>`), and closes or comments on the GitHub issue
where there is one.

Reports are read at the caller's clearance: `agent_reports` carries its
`sensitivity_label`, which row security enforces.

## Supporters

The Supporters tab lists every grant of `support`, live first, with who
granted it (the operator key, or the holder of `operate` who did) and what
each supporter did in the last 30 days: acts, owls returned, and how many an
agent made with their credential. A holder of `operate` grants `support` by
sign-in identity and removes it; the grant names them (`granted_by`, with
`granted_via` `administrator`), and a removal names them too (`removed_by`).
The tab also lists the operator key's corrections above the ceilings, which
the key made and nobody else can.

## Routes

| route | MCP tool |
|---|---|
| `GET /operate/overview` | `operate_get_overview` |
| `GET /operate/reports` | `operate_list_reports` |
| `GET /operate/reports/:id` | `operate_get_report` |
| `PATCH /operate/reports/:id` | `operate_triage_report` |
| `GET /operate/supporters` | `operate_list_supporters` |
| `POST /operate/supporters` | `operate_grant_support` |
| `DELETE /operate/supporters/:grant_id` | `operate_remove_support` |
| `GET /operate/corrections` | `operate_list_operator_corrections` |

The operator key's routes are not MCP tools. In the Assistant, triage,
granting and removing are held; granting and removing always ask for the
user's press, whatever they have allowed (`ALWAYS_ASKS`,
`src/llm/tools/assistant-tools.ts`), since they decide who may act on other
people's accounts.
