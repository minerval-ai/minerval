# Infrastructure: domains, hosting & traffic flow

How the production deployment is wired across Vercel, AWS, and Cloudflare.

## Domains

| Domain | Role | Hosting |
| --- | --- | --- |
| `minerval.ai` (+ `www`) | Public Next.js app | Vercel project `minerval` (team `Minerval`) |
| `api.claimgraph.io` | Backend API | AWS ALB → ECS Fargate (`infra/`) |
| `claimgraph.io` (+ `www`) | 301 redirect → `https://minerval.ai` | Cloudflare Redirect Rule (no origin) |
| `episteme.wiki` (+ `www`) | 301 redirect → `https://minerval.ai` | Cloudflare Redirect Rule (no origin) |

DNS for all three zones is hosted on **Cloudflare**. `minerval.ai` is registered with
Cloudflare Registrar; `claimgraph.io` is registered elsewhere with nameservers pointed at
Cloudflare. Both redirect rules keep the path, so an old claim link such as
`episteme.wiki/claims/<id>` lands on `minerval.ai/claims/<id>`.

### The `episteme.wiki` → `minerval.ai` cutover (done)

The site, the API's links, and the redirects are all on `minerval.ai` (#306, #307, #311).
Confirmed 2026-10-23: `episteme.wiki`, `claimgraph.io`, and their `www` hosts 301 to the
same path on `minerval.ai`; the deployed API task has no `PUBLIC_WEB_BASE_URL` pin and
rides its `https://minerval.ai` code default; the live pages carry no "Episteme". The
Vercel project is renamed `minerval`, and it holds only the `MINERVAL_API_URL` /
`MINERVAL_API_KEY` names; the app no longer reads the old `EPISTEME_*` ones.

### The API hostname stays `api.claimgraph.io`

The API is not moving to `api.minerval.ai` for now (#311). The hostname is the OAuth
issuer for the remote MCP server (`PUBLIC_API_BASE_URL`, baked into `/.well-known`
metadata and every registered client), the extension's and the Claude plugin's default,
and the address the Terms of Service name. Changing it would break existing MCP
connections and installed extensions for a cosmetic gain. Readers never see it: the
browser only talks to `minerval.ai`.

If it does move, the order is: an ACM certificate for `api.minerval.ai` added to the ALB
:443 listener alongside the current one; a proxied `CNAME api → <ALB DNS name>` in the
`minerval.ai` zone; the API serving both hostnames; then the defaults (extension,
plugin, docs, `MINERVAL_API_URL`) switched over, with `api.claimgraph.io` kept alive
indefinitely for existing consumers. The OAuth issuer is the last thing to change, since
clients registered against the old issuer would have to reconnect.

### Pre-rebrand identifiers kept on purpose

These still say "episteme" and are meant to. None is seen by readers, users, or agents,
and renaming any of them means replacing a deployed resource or migrating state for no
visible gain.

| Identifier | Where | Why it stays |
| --- | --- | --- |
| CDK stack names `EpistemeNetwork`, `EpistemeDatabase`, `EpistemeQueues`, `EpistemeSecrets`, `EpistemeLeanChecker`, `EpistemeApi`, `EpistemeSolver` | `infra/bin/app.ts` | A new stack name is a new stack: CloudFormation would create everything again, the database included, and orphan the old one. |
| Construct IDs `EpistemeVpc`, `EpistemeDb`, `EpistemeDbSecret`, `EpistemeCluster` | `infra/lib/*-stack.ts` | The ID is the CloudFormation logical ID; changing it replaces the VPC, the RDS instance, the DB secret, or the cluster. Generated physical names (the ALB `Episte-ApiAl-…`, log groups) follow from these. |
| RDS database and user `episteme` | `infra/lib/database-stack.ts`, `DB_NAME` in the API and solver stacks, defaults in `src/config.ts` | Renaming a live Postgres database and role means downtime and a credential rotation. |
| Local and CI Postgres `episteme` / `episteme_dev`, test DB `episteme_dbtest`, corpus DBs `episteme_corpus*` | `docker-compose.yml`, `.env.example`, `drizzle.config.ts`, `.github/workflows/*`, `tests/db/`, `scripts/corpus/` | They mirror production, so the scripts' and tests' guard (refuse any database named `episteme`) protects dev and prod by the same name. Renaming would also strand every existing local Docker volume, which keeps its original role. |
| Recorded database names in eval scorecards and replays | `corpus/`, `web/content/evals/` | Historical records of what each run read from; rewriting them would falsify the record. |
| SQS queues `episteme-url-extraction`, `episteme-claim-pipeline` (+ `-dlq`) | `infra/lib/queue-stack.ts` | Physical names: renaming replaces the queues and drops anything in flight. |
| Secrets Manager entries `episteme/*` | `infra/lib/secrets-stack.ts`, `infra/lib/lean-checker-stack.ts`, docs | Renaming means a new secret, a copied value, and a coordinated deploy; `episteme/operator-key` is imported by name. Their descriptions say "Episteme" too; they are left alone so the secrets are not touched by a deploy. |
| Log stream prefixes `episteme-api`, `episteme-solver` | `infra/lib/api-stack.ts`, `infra/lib/solver-stack.ts` | Changing them splits the log history across two prefixes. |
| RDS snapshot prefix `episteme-epoch-` | `docs/graph-epochs.md` | Matches the existing snapshot `episteme-epoch-legacy-20260713`, so epoch snapshots list together. |
| Extension storage key `episteme-settings` | `extension/lib/settings.ts` | Read only as a fallback so existing installs keep their settings; the first save moves them to `minerval-settings`. |

### Persistent citation URLs (w3id.org)

"Cite this claim" (#290) mints citations whose URL is the claim page under
`minerval.ai`. The load-bearing identifier is the claim id + assessment
version, not the domain — but for institution-grade permanence (citations
outliving any future rebrand, the way `episteme.wiki`-era links now depend on
a redirect rule), the scholarly mechanism is a
[w3id.org](https://w3id.org) namespace: a community-guaranteed redirect
service configured via PR to
[perma-id/w3id.org](https://github.com/perma-id/w3id.org).

The namespace is **registered** (perma-id/w3id.org PR merged 2026-08-03,
submitted from Jackson's fork; the submitted files live in `infra/w3id/`):
`https://w3id.org/minerval/claim/<claim-id>` → `minerval.ai/claims/<claim-id>`,
and `https://w3id.org/minerval/vocab` → the `mv:` vocabulary docs.
The cutover is done (#322):
`CITATION_URL_BASE=https://w3id.org/minerval/claim` is set in
`infra/lib/deployment-settings.ts` and `infra/lib/solver-stack.ts`, and the deployed API
serves the permanent form. Confirmed in prod on 2026-09-09:
`curl -sI https://w3id.org/minerval/claim/test` 302s to the claim page, and
`GET /claims/:id/citation` returns `w3id.org` URLs in `citation.url` and in the
text, BibTeX, and CSL renderings.

The nanopublication export (#292, `GET /claims/:id/nanopub`) mints its `mv:`
vocabulary IRIs under `https://w3id.org/minerval/vocab#` (see `docs/vocab.md`),
and its claim, assertion, argument, and instance IRIs follow
`CITATION_URL_BASE`. Only `dct:source` in pubinfo stays on the `minerval.ai`
claim page, which is what it should point at: the human-readable source
document, not the permanent identifier.

### Email on `minerval.ai` (Google Workspace)

Email is independent of the web cutover above — MX/TXT records don't touch the `A` records
Vercel needs, so this can happen before, after, or during it. The zone already exists in
Cloudflare (Cloudflare Registrar requires it), so it's purely additive:

1. Sign up at workspace.google.com for **Business Starter** (one seat) with domain
   `minerval.ai`, admin `jackson@minerval.ai`. Verify ownership with the
   `google-site-verification` TXT record the wizard hands out.
2. DNS records in Cloudflare (MX/TXT are never proxied, so no grey/orange decisions):
   - `MX @ 1 smtp.google.com` (Google's current single-record setup)
   - `TXT @ "v=spf1 include:_spf.google.com ~all"`
   - `TXT google._domainkey <value>` — generate under Admin console → Gmail →
     Authenticate email, then hit "Start authentication"
   - `TXT _dmarc "v=DMARC1; p=none; rua=mailto:jackson@minerval.ai"` — tighten `p=` once
     DKIM/SPF have soaked
3. Chrome Web Store (issue #135): register the developer account ($5 one-time) **signed in
   as `jackson@minerval.ai`**, not a personal account — listings are effectively pinned to
   the registering account (transfers are a support-ticket process). Verify the contact
   email, then verify the `minerval.ai` domain property in Google Search Console (DNS TXT,
   instant from the same Cloudflare zone) so the listing shows a verified publisher site.

The store's privacy questionnaire will ask about data handling — the extension sends page
text to the API on user action, so answer accordingly and link the site's privacy policy.

## Request flow

```
Browser ──HTTPS──> minerval.ai (Vercel, Next.js)
                        │  server-side only (BFF)
                        └──HTTPS──> api.claimgraph.io (Cloudflare proxy)
                                        └──> AWS ALB :443 ──> ECS Fargate :3000
```

The **web app's** browser traffic never talks to the API directly. `web/lib/api.ts` is
`server-only`; React Server Components / route handlers call the API from Vercel's servers
with a service key, so no API credential ever reaches a page.

The API's **public reads** are a second, deliberate browser-facing surface: any site may
embed claim data by calling `https://api.claimgraph.io` straight from the page.

```
Any browser, any site ──HTTPS──> api.claimgraph.io (Cloudflare: cache)
                                     └──> AWS ALB :443 ──> ECS Fargate :3000 (anonymous rate limit)
```

- **CORS** (`src/server/plugins/cors.ts`): every response answers
  `access-control-allow-origin: *`. It is `*` and not the caller's origin reflected back
  because Cloudflare does not key its cache on `Vary: Origin`: a reflected origin stored at
  the edge would be served to the next site and its browser would refuse the response. `*`
  is safe because no route reads a cookie; credentials travel only in the `x-api-key` and
  `Authorization` headers. Setting `CORS_ORIGINS` (comma-separated, production only)
  restricts the API to those origins; public reads then go out as `private` so no shared
  cache keeps a reflected origin.
- **Cache policy** (`src/server/plugins/public-read.ts`): a GET on an open route, asked
  without credentials and answered 200, carries
  `cache-control: public, max-age=60, stale-while-revalidate=300`
  (`PUBLIC_READ_MAX_AGE_SECONDS`, `PUBLIC_READ_STALE_WHILE_REVALIDATE_SECONDS`) and a weak
  `ETag`, and answers a matching `If-None-Match` with `304`. Every authenticated route, and
  every response to a request that carried a credential, is `private, no-store`. A route is
  open only if it has no gating hook; when in doubt it is not cached. `/health`, `/mcp`,
  `/oauth/*` and `/.well-known/*` are left as their routes set them.

- **Anonymous rate limit** (`src/server/plugins/anonymous-rate-limit.ts`): requests with
  no credential the API recognises are limited to 300 requests per minute per IP address,
  counted by each API instance.

The cache policy needs the Cloudflare rule in "Caching and the anonymous rate limit" below
to take effect at the edge; the rate limit needs nothing outside the API.

## Configuration that makes it work

- **Vercel → API binding**: project env var `MINERVAL_API_URL = https://api.claimgraph.io`
  (Production + Preview). This is the *only* place the API base URL lives — it is not
  hardcoded anywhere in the codebase (`web/lib/api.ts` reads `process.env.MINERVAL_API_URL`).
  Changing the backend endpoint is purely a Vercel env change + redeploy.
- **minerval.ai DNS** (Cloudflare, both records **DNS-only / grey cloud** so Vercel can
  issue TLS): `A @ 76.76.21.21`, `A www 76.76.21.21`.
- **claimgraph.io DNS** (Cloudflare): `CNAME api → <ALB DNS name>` (proxied),
  `AAAA @ 100::` + `CNAME www → claimgraph.io` (proxied, placeholders for the redirect rule).
- **Redirect rules** (Cloudflare → Rules → Redirect Rules), one per zone: host
  `claimgraph.io`/`www` and host `episteme.wiki`/`www` →
  301 `concat("https://minerval.ai", http.request.uri.path)`.
- **TLS to the origin**: the ALB has an HTTPS:443 listener with an ACM certificate for
  `api.claimgraph.io` (see `infra/lib/api-stack.ts`). Cloudflare SSL/TLS mode for the
  claimgraph.io zone should be **Full (Strict)** so the Cloudflare→ALB leg is encrypted and
  validated. (It runs on Flexible only as a temporary fallback if the origin cert is absent.)

## Caching and the anonymous rate limit

### The Cloudflare cache rule

One rule on the `claimgraph.io` zone, set by hand in the Cloudflare dashboard (Cloudflare
configuration is not in this repo; `infra/` is AWS only). Cloudflare does not cache JSON by
default, so without it the origin's headers still reach browsers but the edge reports
`cf-cache-status: DYNAMIC` on every read.

**Cache Rule** (Caching → Cache Rules), "API public reads". It makes the API's GET
responses eligible and leaves the decision to the origin's headers.

- *When* (as an expression):

  ```
  (http.host eq "api.claimgraph.io"
   and http.request.method eq "GET"
   and not any(http.request.headers.names[*] in {"x-api-key" "authorization" "x-operator-key" "x-acting-user" "cookie"}))
  ```

- *Then*: Cache eligibility **Eligible for cache**; Edge TTL **Use cache-control header if
  present, bypass cache if not**; Browser TTL **Respect origin TTL**. Leave the cache key at
  its default (the query string is part of it, which the reads need).
- The "no credential header" condition is not optional. Cloudflare keys the cache on the
  URL alone, and some open routes answer a keyed caller differently (`/runs/:id`,
  `/contributions?mine=true`, `/mandates/:id`, the prize reads). Without it a caller with a
  key would be handed the anonymous copy. Credentialed responses are `private, no-store`,
  so they are never stored either way; the condition is what keeps them from being *served*
  from the store. The header list is the origin's own test for "carries a credential"
  (`carriesCredential` in `src/server/plugins/public-read.ts`); keep the two the same.
- Check, with GET requests (`curl -I` would send HEAD):

  ```sh
  curl -s -D - -o /dev/null https://api.claimgraph.io/prizes/rules | grep -iE 'cf-cache-status|cache-control'
  curl -s -D - -o /dev/null -H 'x-api-key: anything' https://api.claimgraph.io/prizes/rules | grep -iE 'cf-cache-status|cache-control'
  ```

  The first, run twice, should show `cf-cache-status: MISS` then `HIT`. The second should
  show `BYPASS` or `DYNAMIC` and `cache-control: private, no-store`.

### The anonymous rate limit

Enforced by the API itself (`src/server/plugins/anonymous-rate-limit.ts`), not at
Cloudflare: 300 requests per minute per IP address for requests that present no credential
the API recognises.

- **Why a count.** Everything else on the platform is bounded by an account's budget. An
  anonymous caller has no account or budget for money to bound, so a count per address
  stands in for one. It is generous on purpose: it exists to stop one address from
  monopolising the origin, not to shape ordinary embedding.
- **Who is counted.** A request is exempt only when its credential is recognised: a live
  API key, an env key, the operator key, a live OAuth token, or an in-process MCP dispatch.
  A made-up key is counted like no key, so adding a header does not switch the limit off.
  CORS preflights and `/health` are not counted, and neither is keyless local development.
- **How callers are told.** Every counted response carries `RateLimit-Policy: 300;w=60`.
  Past the limit the answer is `429` with `Retry-After`, `cache-control: no-store`, and the
  error code `ANONYMOUS_RATE_LIMITED` with a message that restates the limit and the
  reason. The OpenAPI description at `/docs` and `docs/architecture.md` ("The API") state
  the same figure, all from `ANONYMOUS_RATE_LIMIT_PER_MINUTE` (default in `src/config.ts`);
  `tests/unit/server/public-read.test.ts` fails if the docs and the default disagree.
- **Per instance.** Each API task counts on its own, in memory, so with several tasks
  behind the load balancer an address can reach each one's limit: the effective ceiling is
  300 times the task count (1 to 4 today). Reads the edge answers from its cache never
  reach the API and are not counted. The limit is a floor on what one address may ask, not
  an exact quota.
- **The address** is Cloudflare's `cf-connecting-ip`, which Cloudflare sets itself. A
  caller that reached the load balancer directly, around Cloudflare, could forge it.
- **Why not at Cloudflare.** Exempting recognised credentials needs the request headers,
  and Cloudflare's rate limiting rules only read headers with Advanced Rate Limiting, which
  this zone's plan does not include. A rule without that exemption would count the web
  app's own server-side calls (a few Vercel addresses) and keyed API and MCP traffic. If
  the plan ever includes it, an edge rule can sit in front of this one; the two do not
  conflict.

The web app is unaffected by both: its server-side calls carry the service key
(`MINERVAL_API_KEY` on Vercel), so they bypass the cache and are not counted. If that key
were ever unset, the whole site would read anonymously from Vercel's few addresses and
share one allowance.

## Known drift: the ALB :443 listener

The HTTPS:443 listener was first created via the AWS CLI to bring `api.claimgraph.io` online,
then codified in `infra/lib/api-stack.ts`. CloudFormation does not yet own that listener, so
the **next `cdk deploy` will fail** with "a listener already exists on port 443" until the
manual listener is deleted once:

```sh
ALB_ARN=$(aws elbv2 describe-load-balancers --region us-east-1 \
  --names Episte-ApiAl-uTjpMpVSb3vy --query 'LoadBalancers[0].LoadBalancerArn' --output text)
LISTENER_ARN=$(aws elbv2 describe-listeners --region us-east-1 --load-balancer-arn "$ALB_ARN" \
  --query "Listeners[?Port==\`443\`].ListenerArn" --output text)
aws elbv2 delete-listener --listener-arn "$LISTENER_ARN"   # one-time, then cdk deploy
```

There is a brief HTTPS gap for `api.claimgraph.io` between the delete and the deploy; do it in
a low-traffic window (or flip Cloudflare SSL to Flexible during it).

## Reference values

- AWS account `702111526219`, region `us-east-1`.
- ALB DNS: `Episte-ApiAl-uTjpMpVSb3vy-704224970.us-east-1.elb.amazonaws.com`.
- ACM cert (api.claimgraph.io):
  `arn:aws:acm:us-east-1:702111526219:certificate/49ad38f0-d695-468b-9424-f69bd3c8769b`.
- Health check: `GET /health` → `{"status":"healthy",...}`.

## Optional hardening (not yet done)

Restrict the ALB security group (`sg-09f4949edb92c3bfe`) ingress on 80/443 to Cloudflare's
published IP ranges so the origin is only reachable through Cloudflare.
</content>

## The Lean checker

The checker (docs/architecture.md, "The Lean checker") is a separate CDK
stack, `EpistemeLeanChecker` (`infra/lib/lean-checker-stack.ts`): an ECR
repository whose lifecycle rule expires untagged layers only, so every pin
referenced by a statement or a bounty stays pullable; a Secrets Manager
entry for the bearer token; the warm-lane Fargate service (2 vCPU, 16 GB,
60 GB ephemeral) in the isolated subnets; the cold-lane task definition
(4 vCPU, 16 GB) that the API launches per check with `RunTask`; interface
endpoints for ECR API, ECR DKR, CloudWatch Logs, and Secrets Manager plus
a gateway endpoint for S3; and the checker security group, whose only
egress is to those endpoints. `infra/bin/app.ts` passes the service URL,
the secret, and the cold-lane launch parameters to the API stack, which
sets `LEAN_CHECKER_URL`, `LEAN_CHECKER_TOKEN`, and the
`LEAN_CHECKER_COLD_*` variables on the API task and grants it
`ecs:RunTask`. The `LEAN_CHECKER_COLD_*` variables and the `RunTask` grant
are reserved for a future path in which the API launches one cold-lane
task per prize check itself; nothing in `src/` reads them today, and prize
checks go to the checker service's `POST /v1/check` and are polled. The
API reaches the checker over private addressing; the checker reaches
nothing, and a synth-level test asserts the no-callback rule.

The endpoints, every one but the first behind the bearer token:

| Route | Lane | Purpose |
| --- | --- | --- |
| `GET /health` | both | pin, lane, queue depth, CPU spent today |
| `GET /v1/pins` | both | the live pin and its image digest |
| `POST /v1/elaborate` | warm | type-check a statement file; returns the elaborated form and hashes, or errors with positions |
| `POST /v1/scratch` | warm | semi-trusted iteration for the Steward and the solver; diagnostics only, never a verdict |
| `POST /v1/search` | warm | proxy to the pinned Loogle mirror (`LOOGLE_URL`) |
| `POST /v1/check` | cold for `prize` mode | static policy, then a queued job: `202 {check_id}` |
| `GET /v1/checks/:id` | both | the record: status, verdict, failed gate, per-gate checks, diagnostics, resource use, pin, hashes |

The warm lane refuses `mode: "prize"`; prize verdicts come only from a
cold-lane task, which exits on its own once its finished record has been
fetched. The service carries a daily CPU-hour cap and per-job limits of its
own. The image build, the first-deployment checklist, the golden fixture
that is the acceptance test for a pin, the first measurements nobody has
made yet (image size, cache-fetch duration, `import Mathlib` warm start,
peak memory, replay runtime, cold-lane start), and the single-instance v0
mode are in `lean-checker/README.md`; record the measurements there on the
first build. A weekly scheduled CI job pulls the pinned image and runs the
golden fixture and the checker's integration tests, since Lean and the
Mathlib cache are too large for the per-push jobs.

## The solver worker

The solver (docs/architecture.md, "The solver") runs as a second ECS
service in the API stack, `npm run worker:solver`, `desiredCount` 1, with
its own task definition carrying more memory than the API's 1 GiB, the same
secrets as the API, and `SOLVER_ENABLED` as an environment variable. It is
stopped in one of three ways: `SOLVER_ENABLED=false` and a deploy (the
worker exits its loop); a `solver_paused` row in `platform_flags`, which
every running attempt polls each turn, so no deploy is needed; or
`POST /admin/attempts/:id/cancel` for one attempt. Its daily spend is
bounded by `SOLVER_DAILY_CAP_OWLS` (`SOLVER_CALIBRATION_DAILY_CAP_OWLS`
during calibration) independently of any mandate. Solver attempts and
prize checks are DB-backed jobs with their own workers, never SQS messages:
the two queues' 120-second visibility timeout (`infra/lib/queue-stack.ts`)
is unsuitable for either.

## The eval session worker

Eval sessions (docs/eval-sessions.md) run in a stack of their own,
`MinervalEvalSessions` (`infra/lib/eval-session-stack.ts`), deployed only
with `cdk deploy -c evalSessions=true`: one Fargate service running
`npm run worker:eval`, which serves the model gateway under the private
name `eval-gateway.minerval-eval.internal:8790`, and the task definition
each session is started from with `RunTask` (2 vCPU, 8 GB, 60 GB of
ephemeral storage). The session's security group reaches the gateway's port
and HTTPS out, and nothing else; its task role holds no permission and it is
given no secret. The worker holds the model providers' keys, the database, the
GitHub credential it pushes a session's branch with, and the Elicit key and
the Lean checker's address and token, since its gateway relays those
services to a session's copy of Minerval; it reaches the checker as the API
does, being in the API's security group. It is given the
deployment's settings as the API is (`infra/lib/deployment-settings.ts`,
held together by `infra/test/deployment-settings.test.ts`). It is off unless the
deploy passes `-c evalSessionsEnabled=true`, and a session's spend, hours
included, is bounded by the budget its commissioner paid.

## The mirror feed

A private deployment holds the public graph as a read-only copy, kept from
a feed of signed batches the public graph publishes (docs/mirror.md). It is
published when `mirrorPublish` in `infra/cdk.json` is `"true"`: the API then
serves `/mirror/feed`, and a service of its own, `MirrorPublisherService`
(one 2 GB task running `npm run worker:mirror-publisher`), makes the cuts.
Both run with `MIRROR_PUBLISH=true` and `MIRROR_PUBLISHER_WORKER=true` and
read `MIRROR_SIGNING_KEY` from the Secrets Manager entry
`episteme/mirror-signing-key`. The cuts are kept out of the API because the
first snapshot does not fit beside it: turned on in November 2026 with the
cuts in the 1 GB API task, every API task was killed for memory within
minutes (docs/mirror.md, "What a cut costs"). It starts
`"false"`, and while it is, `/mirror/feed` is not mounted and a private
deployment cannot mirror the public graph, which also means it cannot
publish a page to it (a page goes to the node the mirror gave it).

To turn it on:

1. Make the key, on a machine with the repository:
   `npx tsx scripts/mirror.ts keygen`. It prints a private key (PEM) and
   its public half. Keep a copy of the private key in the password
   manager: a new key starts a feed every mirror has to be told about.
2. Create the entry by hand, so the key never passes through
   CloudFormation: `aws secretsmanager create-secret --name
   episteme/mirror-signing-key --secret-string file://mirror-key.pem`.
3. Set `"mirrorPublish": "true"` in `infra/cdk.json` and merge. The API
   refuses to start with the feed on and no key, so the entry must exist
   before this deploys.
4. Check: `GET https://api.claimgraph.io/mirror/feed/key` answers with the
   public key, and the mirror publisher service's log (`episteme-mirror-publisher`) shows `Mirror feed publisher started` and
   then the first cut, a snapshot of every public row in batches of at most
   `MIRROR_BATCH_MAX_BYTES`.

Each cut reads and hashes the replicated tables, every
`MIRROR_PUBLISH_INTERVAL_SECONDS` (900 by default), so the feed costs the
primary database that read. Batches are kept in the database. A deployment
that mirrors fetches them with an ordinary account's API key; nothing
charges for the feed yet.

To stop publishing, set it back to `"false"` and merge. Mirrors keep what
they applied and stop moving.

## The extraction lane

Reading a source (an ingest) is a message on the URL extraction queue,
consumed by the API service (`desiredCount` 1). One extraction is an
Extractor run and then a Matcher run for each claim it proposed, one after
another, which for a news article is about five minutes of mostly waiting on
a model. Until 2026-11-13 the poller ran the messages it received strictly
one at a time, with no limit on how long one could take; on that day one
hung handler stopped all ingestion for twenty hours, until a deploy
restarted the process, and the ingest rows behind it read `running` all the
while. The lane now works like this.

**The poller** (`src/workers/poller.ts`, started in `src/index.ts`) runs up
to `URL_EXTRACTION_CONCURRENCY` extractions at once (default 3; every other
queue keeps one at a time) and receives only as many messages as it has free
places, so none waits out its visibility in the process's hands behind
another. While a handler runs, the poller extends its message's visibility
every forty seconds (the receive asks for 120, as the queue's default
does), so a long extraction is never delivered to a second worker. A handler
that goes `URL_EXTRACTION_STALL_MINUTES` (default 15; `QUEUE_STALL_MINUTES`,
default 30, for the other queues) without progress is given up on: its
signal aborts, its place is freed, and its message is made visible again
after thirty seconds, to be tried again or, after the queue's three
receives, to go to its dead-letter queue. Progress is any metered model call
finishing (the usage context's `onProgress`, fed by the metering
chokepoint) or a step the handler reports, so a long document reads for as
long as it keeps moving; the window is not a limit on the work. It is
there because a call that never returns spends nothing, so no budget can
stop it. A budget stop (`LlmBudgetExceededError`) pauses receiving for a
minute and returns that message after the pause, as before.

**The job.** An extraction's job (`jobs`) records the ledger row it executes
(`action_id`), when a worker took it up (`started_at`; null while it is
queued), how many times one has (`attempts`) and when its run last made
progress (`heartbeat_at`, stamped at most every thirty seconds as model
calls finish, and at every step). The attempt number is the run's hold on
the job: before the Extractor's result is used, before each Matcher run and
before the job is completed, the run checks it still holds it, and a run
the poller gave up on, or that a later delivery of the same message has
taken over, stops there and writes nothing more
(`ExtractionAbandonedError` in `src/workers/url-extraction.ts`). A job that
completed, or that the sweep below abandoned, is never taken up again: a
second delivery of its message is dropped.

**Queued or being read.** The executor sets an ingest row `running` when
it submits the source, not when a worker takes it up, so the row alone
cannot say which. The public `ledger` view says it for a running ingest:
`extraction` is `queued` or `extracting`, `extraction_started_at` is when
the current extraction was taken up, and `queued_ahead` is, for a queued
one, how many extraction jobs submitted before it are still unstarted (a
count over `jobs`; approximate, as an SQS standard queue does not promise
its order). A mandate's pipeline (`get_mandate`'s `pipeline`, the
Grantmaker's `ingestion_report`, a review pass's `pipeline_report`) gives
each source `extraction_stage` (queued, extracting, done, failed),
`extraction_started_at` and `extraction_queued_ahead`, computed the same way.

The Extractor reads a web page as its text (`htmlToText`), the text the
source page shows and quotations are checked against, with the title and the
date where they are known; `sources.raw_content` keeps the page as fetched.
A comment thread is part of a page's text, and is read. A document too long
even so is cancelled with its length and the model's limit in the reason
(#1821).

**The sweep** (`sweepStalledIngests` in `src/workers/recovery-sweep.ts`, in
the recovery sweep that runs every minute) gives up on an extraction whose
ledger row is still `running` and whose job has shown no progress for twice
the stall window, and never less than thirty minutes
(`ingestStallMinutes()`): by then no attempt holds it, and none is about to
(the process died, the message went to the dead-letter queue, or, with
in-memory queues, a restart lost a job that was still queued). In one
guarded write the job is marked failed with `result.abandoned`, and the row
is released to open with its allocations, so the engine executor submits
the source again under a new job. Only that extraction's metered cost is
consumed when it completes, so its funders are not charged twice; what the
stopped run spent stays metered to its own job. After the sweep has given up
on a row's extraction three times it cancels the row instead: a source that
hangs every time would otherwise be resubmitted forever, and a hang spends
nothing.

Whichever path cancels an ingest row (an extraction that failed for a reason
other than a platform fault, or the sweep giving up), it goes through
`cancelActionGroup` (`src/services/action-service.ts`, #1045): the row records
why in `actions.closed_reason`, in the platform's words
(`ingestFailureReason` in `src/workers/url-extraction.ts`: a site that refused
the fetch, a page that is not there, a document too long to read, or a failure
on the platform's side, never the error's own text), which the public ledger
and the plan item that asked for it both read; and every allocation still live
on the group is released, a person's unspent owls refunded, so a mandate's
escrow and pace stop holding money for work that will not run. What the
stopped extraction had metered is paid from its commission, like a finished
run's (the worker keeps its meter through the failure), and the rest comes
back. `cancelActionGroup` is `cancelActions` in
`src/services/action-settlement.ts`, which every path that closes a ledger
row goes through; the reconcile pass (`settleDeadGroups`) returns money still
held on a closed row or group, which covers rows cancelled before this and
any path that closes without settling (docs/allocation.md, "A commission ends
with its row"). With SQS a job that was never taken up is left alone, since the
queue keeps its message for four days; the ledger's reconcile
(`INGEST_JOB_LOST_DAYS` in `src/services/action-service.ts`) reopens such a
row after that.

## Attachments and the S3 path

Uploaded files live in Postgres (`attachments`, `bytea` bodies) at v1
volumes. Nothing exists for object storage today: no bucket in
`infra/lib/`, no S3 client in `package.json`. The migration path needs no
schema change, because the row already carries `storage` and
`storage_key`: a bucket, the S3 gateway endpoint the checker stack already
creates, presigned PUT and GET routes, and a backfill that moves bodies and
flips `storage` to `s3`. Its triggers are files over 10 MiB, attachment
storage past about 5 GB, or a second region.

## Secrets

- `episteme/lean-checker-token`: the checker's bearer token, generated by
  the checker stack and read by the API task and the checker tasks. It is
  the only secret the checker ever sees, and it is never in the web tier.
- `MINERVAL_OPERATOR_KEY`: the operator key (docs/accounts.md, "The
  operator key") for the eight operator routes: the fund deposit, the
  bounty confirmation, the prize-claim sign-off, the void, the sanctions
  screening, the owl grant, the release of a `check_error` hold, and the
  operator page, plus the platform-mandate routes (#529) and the
  deployment's preflight (`GET /setup/preflight`, docs/deployment.md). The API task
  reads it from the Secrets Manager entry `episteme/operator-key`, which
  the operator creates by hand before deploying (the secrets stack imports
  it by name, so its value never passes through CloudFormation). The web
  task cannot read it, it is never set on the Vercel project, and the
  operator keeps their own copy in a password manager. One copy is held in the repository's GitHub secrets
  (`MINERVAL_OPERATOR_KEY`) for the Platform mandates workflow, which
  presents it only to `POST /operator/platform-mandates/fund`, to fund a
  draft that a merged pull request pinned (#529).
- `episteme/mirror-signing-key`: the Ed25519 key the mirror feed is signed
  with, read by the API task only while `mirrorPublish` is on. Created by
  hand and imported by name, like the operator key ("The mirror feed",
  above).
- `episteme/common-notes-notewriter-key`: the notewriter key Common Notes
  issued for the public graph (docs/common-notes.md), read by the API task
  as `COMMON_NOTES_NOTEWRITER_KEY`. Created by hand and imported by name,
  like the operator key, so its value never passes through CloudFormation.
  To replace it (Common Notes issues a new one if it leaks): `aws
  secretsmanager put-secret-value --secret-id
  episteme/common-notes-notewriter-key --secret-string 'cnw_...'`, then
  force a new deployment of the API service, since a running task reads
  its secrets only when it starts. Common Notes' public key is not a
  secret and is set in the task's environment (`infra/lib/deployment-settings.ts`).
- Nothing else is baked into the checker image or its environment, because
  the cold lane runs a claimant's code.
- A payout provider's key arrives only with cash payouts, in its own entry,
  never a widening of the Stripe Checkout key.

## Deploy credentials

`.github/workflows/deploy.yml` reaches AWS through GitHub's OIDC provider:
each run gets a session of about an hour for the role in the repository
secret `AWS_DEPLOY_ROLE_ARN`, and no AWS key is stored in GitHub. The role
trusts only workflow runs on this repository's `main` branch, and its one
permission is assuming the CDK bootstrap roles, which do the deploy itself.
A package that runs in a CI job, or a stolen copy of the repository's
secrets, gets nothing usable in AWS.

The repository uses GitHub's immutable OIDC subject, which names the owner
and repository by ID as well as by name, so a renamed or re-created
repository can't take over the role. The trust policy's `sub` must match it
exactly; `gh api repos/minerval-ai/minerval/actions/oidc/customization/sub`
shows the prefix.

One-time setup, as an AWS admin (`702111526219`, `us-east-1`):

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com

cat > trust.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::702111526219:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:minerval-ai@257872689/minerval@1140703112:ref:refs/heads/main"
      }
    }
  }]
}
JSON

cat > permissions.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["sts:AssumeRole", "sts:TagSession"],
    "Resource": "arn:aws:iam::702111526219:role/cdk-hnb659fds-*-702111526219-us-east-1"
  }]
}
JSON

aws iam create-role --role-name github-deploy \
  --assume-role-policy-document file://trust.json --max-session-duration 3600
aws iam put-role-policy --role-name github-deploy \
  --policy-name assume-cdk-bootstrap-roles --policy-document file://permissions.json
```

Then set the repository secret `AWS_DEPLOY_ROLE_ARN` to
`arn:aws:iam::702111526219:role/github-deploy`, run Deploy once from the
Actions tab to confirm it, and only then delete the `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` secrets and deactivate that access key in IAM. If
the old key belonged to a person's IAM user, that user's other keys are
worth a look too.

## Security upkeep

No one on the project works on security full time, so upkeep is automated
in three layers, using what GitHub provides rather than anything bespoke.

**GitHub's scanners**, all free on a public repository and all on
(Settings → Code security):

- **Dependabot alerts** flag a dependency with a published vulnerability,
  and **Dependabot security updates** open a PR that fixes it, without the
  cooldown. From the command line:
  `gh api -X PUT repos/minerval-ai/minerval/vulnerability-alerts` and
  `gh api -X PUT repos/minerval-ai/minerval/automated-security-fixes`.
- **Secret scanning** flags credentials committed to the repository, and
  **push protection** rejects a push that contains one. A flagged secret is
  already public: rotate it at its provider; deleting the commit doesn't
  help.
- **Code scanning** (CodeQL default setup) reviews our own code for
  vulnerabilities on every PR and weekly.

**Dependabot auto-merge.** `.github/dependabot.yml` asks for weekly version
updates; each waits out a 7-day cooldown, since a hijacked release is
usually pulled within days. `.github/workflows/dependabot-auto-merge.yml`
then turns on auto-merge for any Dependabot PR, security fix or version
update, that is a patch or minor bump with no maintainer change, in `/`,
`/infra`, `/web` or `/extension`. Once the required checks pass it merges,
then dispatches Deploy (a merge by the built-in token doesn't fire Deploy's
push trigger). The Vercel deploy of `web/` follows from the merge on its
own. This is the pattern GitHub documents for Dependabot; the
maintainer-change refusal is ours, because security updates skip the
cooldown. It needs Settings → General → **Allow auto-merge** and a ruleset
on `main` (Settings → Rules → Rulesets, not classic branch protection,
since the workflow reads the ruleset API) requiring the status checks
`check`, `db-tests`, `web` and `extension`; the workflow refuses to act
without the ruleset.

**Migration renumbering.** Two open PRs that each add a migration take the
same number, so whichever merges second conflicts in `src/db/migrations`
(CLAUDE.md). Two that change the same prompt, skill or document conflict in
`web/content` as well, which `scripts/sync-frontend-content.ts` generates.
`.github/workflows/renumber-migrations.yml` runs on every push to `main`.
For each open PR from this repository whose conflicts with main are all
inside those two folders, it merges main, takes main's side of the
generated files and regenerates them from the merged source, runs
`npm run db:renumber` if the migrations conflicted, and pushes the merge to
the PR's branch. CI then
runs on the result as it would on any push. A PR that also conflicts
elsewhere is left alone and named in the run's summary; so is one where
`db:renumber` cannot reconcile the schema, such as when main changed a
default that a table new on the branch was created without. It never
rebases or force-pushes: a push that loses a race is rejected and the next
run tries again.

It pushes with the repository secret `MIGRATION_RENUMBER_TOKEN`, because a
push made with the built-in token starts no workflows, so CI would never run
on the renumbered branch. Use a fine-grained personal access token for this
repository only, with **Contents: read and write** and nothing else (listing
PRs uses the built-in token). Without the secret every run fails and says
why.

Both fixes run each branch's own code (its `renumber-migrations.ts`, its
`schema.ts` through drizzle-kit, and its content sync), and an admin's token can push to
`main` past the ruleset, so the two never share a runner. The `prepare` job
merges and renumbers holding no secret, and hands each merge to the `push`
job as a git bundle. `push` runs no branch code. It pushes a merge only if
it is a merge of main into the branch's current tip, the PR's only
conflicts with main are in those two folders, it differs from git's own
merge only inside them, and every `.sql` file in the migrations folder is
one main or the branch already has. The regenerated `web/content` is the
site's copy of text, not code anything runs, and CI's drift test checks it
as it would on any push. Anything else is refused and named in the run's
summary.

A PR that still conflicts after that gets one comment from the workflow's
`notify` job, naming the files, and the `merge-conflict` label, which is
removed once it merges cleanly. GitHub sends no event when a PR starts to
conflict, so without the comment nobody watching the PR (its author, or the
Claude session that opened it and is subscribed to its activity) would hear
of it. A PR is told once per head commit, so it is not told again on every
push to main, only when it conflicts again after someone has pushed to it.

**The weekly maintenance pass** takes what the workflow leaves: major
bumps, maintainer changes (check the release's npm provenance:
`npm view <pkg>@<version> _npmUser dist.attestations`, then the attestation's
source repository and tag), `lean-checker/server` (CI doesn't build it, and
a merged bump takes effect at the next image build), and any open code
scanning or secret scanning alert. It merges what checks out, opens a PR
for anything that needs a code change, and closes what shouldn't land.

What none of this covers: a malicious release is not a vulnerability, and
upgrading fast doesn't help with it. The defense there is the cooldown, and
if a poisoned version did reach CI or production, the response is rotating
every credential that machine could read, not merging anything.

## Runbooks

**Pin advance and statement migration.** Follow "Advancing the pin" in
`lean-checker/README.md`: edit `pin.json`, `lean-toolchain`, and the
lakefile; resolve the revision; build; run the golden fixture; record the
measurements; push under the new tag; deploy the checker stack with the new
digest. Then run the migration job, which re-elaborates every open
statement under the new pin and carries forward without a new version only
a statement whose elaborated body and constant closure hash the same. A
statement with a live bounty never changes pin without a new version and
the 30-day amendment notice, whatever the hash says; a renamed or
deprecated Mathlib name means the Steward republishes (new version, same
claim, a migration note in the correspondence) and the old pin stays
accepted for a 30-day grace window; a statement that no longer elaborates
and cannot be migrated mechanically is the Steward's decision, never the
script's. At most three pins are live at once, and the cold-lane launcher
passes a statement's own pin as the image tag until every open statement is
on the new one.

**Pausing the solver.** Without a deploy: set the `solver_paused` row in
`platform_flags`; running attempts stop at their next turn, complete their
action with the metered amount, keep their notebook and transcript, and
record `cancelled`. With a deploy: set `SOLVER_ENABLED=false` on the solver
service. Clear the flag or the variable to resume; the cooldown and the
daily cap apply as usual.

**Cancelling an attempt.** `POST /admin/attempts/:id/cancel` (service key)
sets `proof_attempts.status = 'cancelling'`; the attempt polls it each turn
and closes as above. An attempt whose worker died is found by the reopen
sweep after three hours without a heartbeat and marked `orphaned`; its
spend to that point is already on the meter.

**Re-queuing a `check_error`.** A prize claim reaches `check_error` after
`PRIZE_CHECK_MAX_ATTEMPTS` checker errors, and it holds the statement's
queue: no later claim on that statement is checked until it is resolved, so
an infrastructure failure never costs a claimant their priority. From the
operator page, first fix the cause (a cold-lane task that cannot pull its
image, a daily CPU cap spent, a warm lane that lost its Mathlib), then
re-queue the claim (`POST /prize-claims/:id/retry-check`, operator key,
written to `audit_log` as `prize_route:retry_check`); it returns to
`queued` with its original `submitted_at`, and the worker's next
submission forces a fresh run rather than the checker's deduplicated error
record. A claim is never rejected from `check_error`.

**A prize claim stuck in review.** The prize-check worker re-invokes the
Steward on `prize_claim` for an `in_review` claim with no decision after 24
hours, at most once a day per claim, and again at once when the Audit
agent sends an acceptance back (the claim returns to `in_review` with its
window cleared). The operator page lists every claim in review for over 24
hours under `in_review_over_24h`, keyed on when it entered review, so a
claim the Steward keeps failing to decide stays visible until someone
looks at the run.

**Voiding and signing off a prize claim.** Both need the operator key and
are written to `audit_log` with the credential kind and the acting person,
as are the screening (`POST /prize-claims/:id/screening`), the owl grant
(`POST /prize-claims/:id/pay`), and the check retry. There is no deposit
route: a prize is owls held against the escrow of the mandate that posted
it, and a platform mandate's escrow is funded by the seed.
Sign-off (`POST /prize-claims/:id/sign-off {note}`) is required before
`payable` when the bounty is at or above `PRIZE_HUMAN_SIGNOFF_OWLS`, the
claim's importance is at or above `PRIZE_HUMAN_SIGNOFF_IMPORTANCE`, the
contribution is in `human_review`, an Arbitrator outcome on a challenge was
`human_review`, a second-opinion checker disagreed with the verdict, the
Steward's decision was served by a fallback model, or the screening
returned anything but clear; the operator page lists claims awaiting it
with the full record, and the checklist requires identity, tax form, and
screening to be recorded first. A void (`POST /prize-claims/:id/void
{ground, note}`) names one of the enumerated challenge grounds; its note is
public and it is appealable on the ordinary route like any rejection. A
void after payout is recorded on the payout row as `reversed` and clawed
back as a negative `prize_award`.

**Withdrawing a bounty with notice.** Withdrawal is prospective only. The
Grantmaker's `withdraw_bounty` (or the operator) sets
`withdraw_effective_at` to `BOUNTY_NOTICE_DAYS` (30) from now; the notice
appears on the claim page and the prize listing at once; submissions
received before the effective time are judged under the prior terms; the
timer is suspended while any prize claim on the bounty is non-terminal, so
a live claim never loses its reservation. At the effective time the bounty
becomes `withdrawn` and the reservation returns to the fund. A rebinding
after a statement defect may instead be answered with the same notice, in
which case the bounty does not rebind.

**A checker image rebuild.** For the same pin: rebuild, run the golden
fixture, confirm the digest changed only where intended, push under the
same tag, and deploy with the new digest; bump `checker_version` in
`pin.json` if `Minerval/Check.lean` or the server changed, since the
`lean_checks` dedupe key includes it. Never delete an old tag: retired
images stay in the registry so any historical verdict can be re-run.

**Reconciling the prize escrows.** Monthly, and before any bounty at or
above the sign-off threshold opens: for each mandate with a live or paid
bounty, confirm that its prize numbers (`GET /prizes`, and the mandate
page) agree with the rows they are derived from (each bounty in a holding
status is held at its amount; each `prize_payouts` row not `reversed`
matches one `prize_award` grant net of its `withholding_micro_usd`, and is
counted gross against the mandate; each prize-review reserve job names its
bounty in its checkpoint), that the mandate's headroom is never negative,
and that when every bounty of the mandate is terminal nothing is held.
When a cash rail exists the same job compares the provider's ledger. A
discrepancy is an `admin_adjust` entry with a note, never an edit of an
existing row.

**A deployment fault (a provider account out of credits, a rejected key).**
The signs: an error line `[deployment-fault] OPENED credits_fault on
<provider>` (or `credentials_fault`) in the API task's log, one report on
the agents' channel titled `deployment fault: the <provider> account is out
of credits` at severity blocking, and `deploymentFaults` non-empty in
`GET /monitors/queue_health`, with the count of ledger rows waiting on it.
The fix is outside the code: add credits to the deployment's account with
that provider (or raise the key's limit), or rotate the key in Secrets
Manager and redeploy. A nearly empty account refuses large requests while
small ones still pass, so some calls succeeding does not mean it is funded.
Nothing needs requeueing afterwards: rows that waited are retried on their
own, at most ten minutes apart, an ingest included, and the fault closes
(`[deployment-fault] CLEARED`) once the provider has served a call and
refused none for ten minutes. Work on other providers is not held up
meanwhile. A third class, `request_fault`, titled `deployment fault: <provider>
refuses every Steward pass as an invalid request`, is fixed by a deploy: the
report carries the provider's words, and the change to look for is in the
Steward's tools, prompt, model or settings. It closes once a Steward pass is
served, and the nodes it had parked go back to the queue by themselves. The cheap tier (the Matcher, the tagger, program
officers, consistency sweeps) runs on OpenRouter and the Stewards on
Anthropic, so the two accounts fail separately (docs/architecture.md, "A
platform fault makes the ledger row wait").

## Monitoring

- `deploymentFaults` in `GET /monitors/queue_health`: empty when healthy.
  Anything in it means paid work is waiting on the operator. Worth an alarm
  on the `[deployment-fault] OPENED` log line.
- Checker queue depth and per-check wall time, from `/health` and
  `lean_checks.resource`.
- The solver's daily spend against its cap, and attempts `running` past
  their heartbeat.
- Prize claims in `checking` past `PRIZE_CHECK_RECLAIM_MINUTES`, and any
  claim in `check_error`.
- Claims in `in_challenge_window` approaching `window_ends_at` without an
  audit outcome.
- Bounties in `house_result_pending` older than seven days without a
  Steward decision.
- Winners whose payee steps are incomplete past 60 days of the 90.
- Fund balance against open bounties: `available` must never be negative.
- The money triggers' latency: the Steward's `prize_claim` run should start
  within an hour of `in_review`.

## Retention

- Prize records (the submission and its hashes, the checker record,
  timestamps, screening, tax forms, the grant, the rules version) and the
  transcripts of attempts on bounty-bearing claims: at least seven years.
- Other solver transcripts: the operator's trace retention.
- Retired checker images: kept in the registry.
- Failed submissions' Lean sources: restricted until the bounty closes,
  then public with the record; an erasure request is answered by
  pseudonymizing the credit name, never by deleting the record.
