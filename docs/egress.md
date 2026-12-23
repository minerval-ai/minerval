# Egress: where agents' requests may go

An agent reads text other people wrote, and some of what it reads is not
public. An instruction planted in that text can ask the agent to send what
it has read to a host the planter runs: in an address it fetches, or, where
the agent runs code, in any request at all. A deployment can hold its
agents to a list of hosts it trusts. There are three lists, one for the
agents' fetches, one for eval sessions' containers and one for experiment
sessions' containers. The first is an administrator's to turn on; the other
two are on by default where the sessions work beside private material.

The code: `src/services/egress-hosts.ts` (matching, when the fetch list is
in force, the refusal), `src/egress-lists.ts` (the lists a deployment
starts with), `src/services/url-guard.ts` (where fetches are held),
`src/llm/host-list-note.ts` (what a run is told), and, for eval sessions,
`src/services/session-gateway.ts`, `src/services/session-launcher.ts` and
`eval-session/runner.mjs`. Experiment sessions' containers are held the same
way, by their own settings (`experiment_sessions.egress`,
`experiment_sessions.allowed_hosts`) and `experiment-session/runner.mjs`
(docs/experiment-sessions.md, "Its network").

## What an entry admits

An entry names a host and every host under it: `arxiv.org` admits
`arxiv.org` and `export.arxiv.org`, and not `notarxiv.org`. `gov` admits
every host under `gov`. A leading `*.` or `.` is the same as none, and case
and a trailing dot do not count. An entry is a host name only, with no
scheme, port or path.

## The agents' fetches

Every page, document, feed or file an agent's run fetches goes through one
function, `fetchPublicBytes`. Where the list is in force, each hop of each
fetch, a redirect included, goes to a host on the list or is refused with
`HostNotListedError` before anything is sent. The host is checked before it
is looked up, because a DNS lookup sends the name out too. The refusal
names the host and says what the run can do instead.

| Setting | | Environment variable |
|---|---|---|
| `fetches.allowlist` | `"auto"`, the starting value: agents' fetches may go to any host, at every label, and a session's container (below) is held to the list where it works beside private material. `"on"`: both are held to it, whatever the deployment holds. `"off"`: neither is. | `FETCH_ALLOWLIST` |
| `fetches.allowed_hosts` | The list. Left unset, the starter list: scholarly resolvers and indexes, preprint servers, the large publishers (a DOI redirects to its publisher), reference works, the Internet Archive, and official statistics and publications. Set to nothing, no host. | `FETCH_ALLOWED_HOSTS` |

Both are the administrators' to change on the Settings page, and both
apply within seconds.

**What it holds.** It holds a call made in an agent's run: an agent on the
usage context. A person's own request, such as a source they submit, is
theirs to send and is not held to the list. It holds every caller in a run,
including those whose address the run did not write (an identifier
resolved at a fixed host, a feed's item, a recorded source), because what
matters is where the request goes. The starter list holds every host the
identifier tool resolves to.

**What a run is told.** A run held to the list that has a tool taking an
address is told, in its first message, that the list exists, why, what it
costs, and which hosts are on it.

**What it costs, and why it is off to start with.** Most of what an agent
goes out for is on hosts nobody listed ahead of time: a company's own
announcement, a news report, a blog, the feed a lookout is asked to follow.
Under the starter list a lookout at a private graph's label can search for
these and open none of them. With the list off, an instruction planted in
something a run reads can ask it to fetch an address with private text
written into it, to a host the planter runs. `private_runs.fetches` =
`"given"` (below) narrows that way out and leaves the web readable. A
deployment whose material calls for more turns the list on and adds the
hosts its work needs.

**Beside the rule on addresses.** `private_runs.fetches` = `"given"`
([architecture.md](architecture.md), "The addresses a tool takes") says
which addresses a run may use: only ones the deployment was given from
outside. The list says where those addresses may lead. The two are
independent, and a deployment may hold either or both.

**What it does not close.** A listed host that stores what is sent to it
(a site with search or a form on a listed domain) still receives what is
sent. A search query is text sent to the search provider. Connections and
the model providers are not held to it: each is a host an administrator
chose for its own purpose ([connections.md](connections.md), and
`[provider_labels]` in [deployment.md](deployment.md)).

## Roles kept off the open web

Every agent is offered `web_search` and the tools that read the open web
(`read_page`, `view_image`, `read_arxiv_source`, `read_listing`,
`check_doi`, `recent_retractions`). A deployment can keep a role's runs off
the open web altogether, so that nothing they read leaves in a search or a
fetch: whatever the lists above admit, those runs are offered none of these
tools, and any other tool's fetch is refused. A tool that fetches as part of
something else stays: `provenance_read_source` still reads a source whose
text the graph holds, and is refused one it would have to fetch; `add_feed`
and `read_item` are refused their fetches the same way.

| Setting | | Environment variable |
|---|---|---|
| `fetches.web_tools_off_for` | The roles, by agent key (the key a run is recorded under: `redactor`, `steward` for every Steward, `audit`, `curator`, ...). Empty, the starting value: every role has the open web. | `WEB_TOOLS_OFF_FOR` |

It is the administrators' to change on the Settings page, and is read at
each run's start. The toolset is filtered in the LLM client
(`src/llm/web-tools-off.ts`, called from `src/llm/client.ts`), as for a
service not cleared for a run's label, and every fetch is refused at the one
place they all pass (`fetchPublicBytes` in `src/services/url-guard.ts`), so
no agent's code has to know. A run of a role named here is told, in its
first message, which tools it lacks, that other tools' fetches are refused,
and why.

## Eval sessions' containers

An eval session runs code its own model writes, so a list on its fetches
alone would not be enough: the container's network is what is held
([eval-sessions.md](eval-sessions.md), "Its network").

| Setting | | Environment variable |
|---|---|---|
| `eval_sessions.egress` | `"allowlist"`, the starting value: the container reaches nothing outside but the gateway, which opens HTTP and HTTPS only to the hosts the session may reach (below). `"open"`: whatever its network reaches. | `EVAL_SESSION_EGRESS` |
| `eval_sessions.allowed_hosts` | Hosts a session may reach besides those the deployment's agents may fetch from. Starts at the npm and Python package registries: the checkout, the model calls and the graph come through the gateway itself. | `EVAL_SESSION_ALLOWED_HOSTS` |
| `fetches.proxy_checks_addresses` | Set on the machine where every fetch goes through a proxy that resolves each host and refuses a non-public address, so a fetch leaves the name to it. The runner sets it in a session's copy of Minerval, whose network resolves no outside name. Off, the starting value. | `FETCH_PROXY_CHECKS_ADDRESSES` |

A session held to the list reaches the hosts on it and on
`eval_sessions.allowed_hosts`. It is held where `fetches.allowlist` is
`"on"`, and under `"auto"` where the session works beside private material:
in a deployment that defines a label of its own besides `public`, and on an
open graph at a private graph's label. Elsewhere, as at `public` on the
public graph, it reaches any public host. The agents in the copy of Minerval
it runs are then held to the list too, and told so.

Held to the list, a session that cannot be confined does not run: the
launcher refuses to start a container it can see would reach more than the
gateway, and the container's own probe catches what the launcher cannot
see. Either way it is given nothing first.

**What it does not close.** Where a session may reach any public host, code it
writes can send what the container holds (its checkout, and what it read from the
graph at its label) to any public host. That is the deployment's own
choice for its agents, where it holds nothing but public material, and the
session is held to it. A listed registry accepts uploads from anyone
with an account, so a session that holds a registry's credentials could
publish to it; the container is given none. DNS queries to the network's
resolver are not proxied, and a name can carry a little text.
