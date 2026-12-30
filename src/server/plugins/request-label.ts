/**
 * Gives each request that writes the label it works at
 * (server/request-labels.ts has the rule for every route and the reasons).
 *
 * How it is wired. Registered only in a members-only deployment, after the
 * route catalog. As each route registers, onRoute looks its rule up and
 *
 *  - adds a `label` field to the body schema of a route where the person
 *    names one (for something new), or may name one (for work on a node
 *    that is already there, at a label that reads the node's), so the
 *    OpenAPI document shows it. The catalog recorded the
 *    route before this hook ran; the MCP tool built from the route is given
 *    the field where it is built (mcp/route-tools.ts, labelInputFor);
 *  - wraps the route's handler. The wrapper runs after every guard the
 *    route lists (sign-in, permission, quota), decides the label, and runs
 *    the handler with that label on the async context, beside the
 *    clearance the members-only hook put there. The database client reads
 *    both (db/clearance.ts): the request then reads what the label and the
 *    person's clearance both read, and adds rows at the label alone.
 *
 * Where the deployment's only label is `public` the wrapper asks one
 * remembered question (is there a second label?) and calls the handler as
 * it was.
 *
 * On an open graph that hosts private graphs (docs/private-graphs.md, "On
 * an open graph") the same routes are wrapped, with a different decision
 * (decideOpenLabel): a request files at `public` unless a signed-in person
 * names a label of a private graph they read, or works on a row that is
 * already at one. Where PRIVATE_GRAPHS leaves graphs off when the API
 * starts, nothing here is registered.
 *
 * Work a handler starts and does not wait for (a Grantmaker's turn, the
 * Assistant's) is started inside the wrapper, so it inherits the label.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from "fastify";
import { deploymentHoldsLabels, rawQuery } from "../../db/client.js";
import { PUBLIC_LABEL, baseLabel, isWorkableLabel, layersAreSplit, workLabelFor, workableLabels } from "../../labels.js";
import { runAtLabel, runWithUsageContext } from "../../llm/usage-context.js";
import { LABEL_DESCRIPTION, VERSIONS_DESCRIPTION } from "../../services/judgment-version-service.js";
import { LEFT_STANDING_DESCRIPTION, NOT_EXAMINED_AT_DESCRIPTION } from "../../services/left-standing-service.js";
import { membersOnly, standingOf } from "../../permissions.js";
import { graphsMayBeMade } from "../../services/private-graph-service.js";
import { CARRIERS, REQUEST_LABELS, takesChosenLabel, type RequestLabelRule } from "../request-labels.js";
import type { CredentialLabel, FixedLabel, RequestAuth } from "./auth.js";
import { routeKey } from "./route-catalog.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `label` field as the OpenAPI document shows it on a route that takes one. */
export const LABEL_FIELD = {
  type: "string",
  description:
    "Which label this is for: who may read it. Required from a signed-in session where the " +
    "deployment holds material at more than one label, and it must be a label the account may " +
    "read (GET /labels/mine lists them and says who reads each). There is no default for a " +
    "signed-in session. A request made with an API key or an access token may name any label " +
    "its key or token reads, and left out, it is the label the key or token was made at.",
} as const;

/** The `label` field on a route that starts work on a node that is already there. */
export const WORK_LABEL_FIELD = {
  type: "string",
  description:
    "Optional. The label the work is done at. Left out, it is the node's own label. A node can " +
    "carry a judgment at each label, so a signed-in person may instead name a label they may read " +
    "that reads the node's label, to have the node worked on at that label: an internal " +
    "assessment of a public claim, say. What that work writes is read only at the label named, and " +
    "the node's own judgment stays as it is. A request made with an API key or an access token " +
    "may name such a label among those its key or token reads; left out, its work is at the label " +
    "the key or token was made at.",
} as const;

/** The `label` field on an open graph, on a route that starts something new. */
export const OPEN_LABEL_FIELD = {
  type: "string",
  description:
    "Optional. Left out, this is public, as everything filed here is by default. A person signed in on " +
    "the site, or an MCP call made as an organization (`acting_as`), may name a label of a private graph they belong to, " +
    "for that call the organization's (GET /private-graphs lists them): " +
    "what is filed is then read only by those who read that label, and the work on it is done there.",
} as const;

/** The `label` field on an open graph, on a route that starts work on a node that is already there. */
export const OPEN_WORK_LABEL_FIELD = {
  type: "string",
  description:
    "Optional. The label the work is done at. Left out, it is the node's own label. A person signed in on " +
    "the site, or an MCP call made as an organization (`acting_as`), may name a label of a private graph they belong to, " +
    "for that call the organization's, that reads the node's label (GET " +
    "/private-graphs lists them), to have the node worked on there: what that work writes is read only " +
    "at the label named, and the node's own judgment stays as it is.",
} as const;

const quoted = (labels: readonly string[]) => labels.map((l) => `"${l}"`).join(", ");


/** What a refusal says, in one place. Each is a sentence a person or an agent reads. */
export const LABEL_MESSAGES = {
  required: (choices: readonly string[]) =>
    `This starts something new, and this deployment holds material at more than one label, so ` +
    `the request has to say which label it is for. Send "label" with one of: ${quoted(choices)}. ` +
    `There is no default, so that nothing is filed as public by omission. GET /labels/mine says ` +
    `who reads each label.`,
  notReadable: (named: string, choices: readonly string[]) =>
    `The request named the label "${named}". This account can add material only at a label it ` +
    `may read: ${quoted(choices)}.`,
  fixed: (fixed: FixedLabel, asked: string) =>
    `This conversation works at the label "${fixed.label}", fixed when it was started, and the ` +
    `request named "${asked}". It does not choose a label for each request. Leave "label" out.`,
  mismatch: (fixed: FixedLabel, noun: string, rowLabel: string) =>
    `This conversation works at the label "${fixed.label}", and the ${noun} this request is about ` +
    `is labeled "${rowLabel}". It can read that ${noun}, and it acts only on what carries its own ` +
    `label, so that nothing read at one label is written where another label's readers see it. ` +
    `Your user can do this themselves from the ${noun}'s page, or in a conversation started at "${rowLabel}".`,
  doesNotRead: (named: string, noun: string, rowLabel: string, choices: readonly string[]) =>
    `The request named the label "${named}", and the ${noun} is labeled "${rowLabel}", which "${named}" ` +
    `does not read. Work on a ${noun} is done at the ${noun}'s own label or at a label that reads it, ` +
    `because the work has to read what it is about. ` +
    (choices.length > 0
      ? `For this ${noun} this account may name: ${quoted(choices)}. `
      : "") +
    `Leave "label" out for the ${noun}'s own label.`,
  notFound: (noun: string) => `${noun.charAt(0).toUpperCase()}${noun.slice(1)} not found`,
  credentialRequired:
    `This endpoint works at the label of the API key or access token that calls it, and this ` +
    `request comes from a signed-in session, which has no label of its own. Call it with a key ` +
    `or a token.`,
  credentialNotReadable: (fixed: FixedLabel | CredentialLabel) =>
    `This ${fixed.of === "Assistant conversation" ? "conversation" : fixed.of} was made at the label "${fixed.label}", which this ` +
    `account may no longer read, so it is refused. A run or a credential never reads more than the person it acts for.`,
  notFiledAt: (named: string, choices: readonly string[]) =>
    `Nothing is filed at "${named}" here. ` +
    (named === PUBLIC_LABEL
      ? `It holds the public graph's own material, which the mirror brings in. `
      : `It holds what this organization released outside, which gets there through the gate to outside. `) +
    (choices.length > 0 ? `Name one of: ${choices.map((c) => `"${c}"`).join(", ")}.` : `This account reads no label it can file at.`),
  madeAt: (made: CredentialLabel, asked: string) =>
    `This ${made.of} was made at the label "${made.label}" of a private graph, and everything it does is done there. ` +
    `The request named "${asked}". Leave "label" out.`,
  madeAtAnother: (made: CredentialLabel, noun: string, rowLabel: string) =>
    `This ${made.of} was made at the label "${made.label}" of a private graph, and the ${noun} this request is about ` +
    `is labeled "${rowLabel}". It can read that ${noun}, and it adds only to what carries its own label, so that ` +
    `nothing read in the private graph is written where "${rowLabel}" is read. Your user can do this themselves ` +
    `on the site, or with a key or a connection made at "${rowLabel}".`,
  notYours: (named: string, choices: readonly string[]) =>
    `The request named the label "${named}". Here a request files at "${PUBLIC_LABEL}", or, from a session ` +
    `signed in on the site or an MCP call made as an organization (acting_as), at a label of a private graph the person belongs to` +
    (choices.length > 0 ? `: ${quoted(choices)}.` : `. GET /private-graphs lists them, and this request reads none.`) +
    ` Leave "label" out to file at "${PUBLIC_LABEL}".`,
  unknownOnOneLabel: (named: string) =>
    `The request named the label "${named}", and this deployment has one label, "${baseLabel()}".`,
} as const;

type Refusal = { status: 400 | 403 | 404 | 409; code: string; error: string } & Record<string, unknown>;
type Decision = { label?: string } | { refusal: Refusal };

/**
 * Send a refusal as written. Routes declare response schemas for their own
 * error shapes, and a body sent as an object would be serialized through
 * them and lose its fields (as in server/require-permission.ts).
 */
function sendRefusal(reply: FastifyReply, refusal: Refusal): FastifyReply {
  const { status, ...body } = refusal;
  return reply.code(status).type("application/json; charset=utf-8").send(JSON.stringify(body));
}

/**
 * The label a person named for something new, checked against what they may
 * read, or the conversation's label for the Assistant. A key or a token
 * names one as a person does, among the labels it reads, and naming none
 * works at the label it was made at. Used by the wrapper below, and by the
 * two routes that make a credential and so take the label it is made at
 * (routes/api-keys.ts, routes/oauth.ts). `held` is whether the deployment
 * holds more than one label.
 */
export function chooseLabel(
  auth: RequestAuth | null | undefined,
  named: unknown,
  held: boolean
): Decision {
  if (!held) {
    // One label: nothing is asked. A name other than the one label there is
    // can only be a mistake, and saying so is kinder than ignoring it.
    if (typeof named === "string" && named !== baseLabel()) {
      return { refusal: { status: 400, code: "UNKNOWN_LABEL", error: LABEL_MESSAGES.unknownOnOneLabel(named) } };
    }
    return {};
  }
  const fixed = auth?.fixedLabel;
  if (fixed) {
    if (named !== undefined && named !== null && named !== fixed.label) {
      return {
        refusal: { status: 400, code: "LABEL_FIXED", error: LABEL_MESSAGES.fixed(fixed, String(named)), label: fixed.label },
      };
    }
    return { label: fixed.label };
  }
  // What a person may file at: the labels they read that work is done at.
  // On a deployment split into its bottom layers that leaves out the two
  // anyone may read, which the mirror and the gate to outside write. A key's
  // or a token's clearance was narrowed to what its label reads.
  const choices = workableLabels(standingOf(auth).clearance);
  const made = auth?.credentialLabel;
  if (made && (named === undefined || named === null || named === "")) {
    // Its own label has the fewest readers of those it reads, so naming
    // none never files anything where more people see it.
    return { label: made.label };
  }
  if (typeof named !== "string" || named.length === 0) {
    return {
      refusal: { status: 400, code: "LABEL_REQUIRED", error: LABEL_MESSAGES.required(choices), labels: [...choices] },
    };
  }
  if (!isWorkableLabel(named)) {
    // Anyone reads it and everyone knows its name, so the refusal can say why.
    return {
      refusal: { status: 400, code: "LABEL_NOT_FILED_AT", error: LABEL_MESSAGES.notFiledAt(named, choices), labels: [...choices] },
    };
  }
  if (!choices.includes(named)) {
    // The same answer whether or not a label of that name exists: the names
    // of labels a person may not read are not theirs to learn.
    return {
      refusal: {
        status: 403,
        code: "LABEL_NOT_READABLE",
        error: LABEL_MESSAGES.notReadable(named, choices),
        labels: [...choices],
      },
    };
  }
  return { label: named };
}

/** The label a request on `rule` works at, or the refusal. */
export async function decideRequestLabel(
  rule: RequestLabelRule,
  request: Pick<FastifyRequest, "auth" | "params" | "body">
): Promise<Decision> {
  const held = await deploymentHoldsLabels();
  const body = (request.body ?? {}) as Record<string, unknown>;
  if (!held) return takesChosenLabel(rule) ? chooseLabel(request.auth, body.label, false) : {};

  const fixed = request.auth?.fixedLabel;
  if (rule.rule === "none") return {};
  if (rule.rule === "credential") {
    if (fixed) return { label: fixed.label };
    if (request.auth?.credentialLabel) return { label: request.auth.credentialLabel.label };
    return {
      refusal: { status: 400, code: "CREDENTIAL_LABEL_REQUIRED", error: LABEL_MESSAGES.credentialRequired },
    };
  }
  if (rule.rule === "chosen") return chooseLabel(request.auth, body.label, true);

  const container = (rule.in === "params" ? request.params : request.body) as Record<string, unknown> | undefined;
  const id = container?.[rule.field];
  if (id === undefined || id === null || id === "") {
    if (rule.otherwise === "chosen") return chooseLabel(request.auth, body.label, true);
    // Every "from" route requires the id in its schema or its URL, so a
    // request without one is answered by the route's own validation.
    return {};
  }
  const carrier = CARRIERS[rule.carrier];
  // Read on the request's own connection, so a row the person may not read
  // is a row that is not there.
  const rows =
    typeof id === "string" && UUID_RE.test(id)
      ? await rawQuery<{ sensitivity_label: string }>(
          `SELECT sensitivity_label FROM ${carrier.table} WHERE id = $1`,
          [id]
        )
      : [];
  const readLabel = rows[0]?.sensitivity_label;
  if (readLabel === undefined) {
    return { refusal: { status: 404, code: "NOT_FOUND", error: LABEL_MESSAGES.notFound(carrier.noun) } };
  }
  // The label of the work a request about this row is: the row's own, or
  // the base label for a row of the public graph, where nothing here works.
  const rowLabel = workLabelFor(readLabel);
  if (rule.orReader) {
    // Work on the row, at the row's own label or at one that reads it. The
    // row was read on the request's own connection, so a credential's label
    // reads it. The Assistant's work is at its conversation's label, and a
    // key's or a token's that names none at the label it was made at.
    if (fixed) {
      if (body.label !== undefined && body.label !== null && body.label !== fixed.label) {
        return {
          refusal: { status: 400, code: "LABEL_FIXED", error: LABEL_MESSAGES.fixed(fixed, String(body.label)), label: fixed.label },
        };
      }
      return { label: fixed.label };
    }
    const made = request.auth?.credentialLabel;
    if (made && (body.label === undefined || body.label === null || body.label === "")) {
      return { label: made.label };
    }
    if (body.label === undefined || body.label === null || body.label === "" || body.label === rowLabel) {
      return { label: rowLabel };
    }
    const held = workableLabels(standingOf(request.auth).clearance);
    const named = String(body.label);
    const readers = await rawQuery<{ name: string }>(
      `SELECT l.name FROM labels l
        WHERE l.name = ANY($1::text[]) AND $2 = ANY (minerval_labels_readable_from(ARRAY[l.name]))`,
      [[...held], readLabel]
    );
    const choices = readers.map((r) => r.name).sort();
    if (!isWorkableLabel(named)) {
      return {
        refusal: { status: 400, code: "LABEL_NOT_FILED_AT", error: LABEL_MESSAGES.notFiledAt(named, choices), labels: choices },
      };
    }
    if (!held.includes(named)) {
      return {
        refusal: { status: 403, code: "LABEL_NOT_READABLE", error: LABEL_MESSAGES.notReadable(named, held), labels: [...held] },
      };
    }
    if (!choices.includes(named)) {
      return {
        refusal: {
          status: 400,
          code: "LABEL_DOES_NOT_READ",
          error: LABEL_MESSAGES.doesNotRead(named, carrier.noun, rowLabel, choices),
          labels: choices,
        },
      };
    }
    return { label: named };
  }
  if (fixed && rowLabel !== fixed.label) {
    return {
      refusal: {
        status: 409,
        code: "LABEL_MISMATCH",
        error: LABEL_MESSAGES.mismatch(fixed, carrier.noun, rowLabel),
        label: fixed.label,
      },
    };
  }
  if (rule.otherwise === "chosen" && body.label !== undefined && body.label !== null && body.label !== rowLabel) {
    // The row decides. A label named beside it that disagrees is refused
    // and not ignored, so nobody believes they filed somewhere they did not.
    return {
      refusal: {
        status: 400,
        code: "LABEL_FOLLOWS_ROW",
        error:
          `The request named the label "${String(body.label)}", and the ${carrier.noun} it is about is ` +
          `labeled "${rowLabel}". What is filed about a ${carrier.noun} carries that ${carrier.noun}'s label. ` +
          `Leave "label" out.`,
      },
    };
  }
  return { label: rowLabel };
}

/**
 * The label a request works at on an open graph, or the refusal.
 *
 * Everything is public unless the request says otherwise, so a request that
 * names nothing and is about nothing private gets no label and runs as it
 * always has. A label is given in two cases, both only to a session signed
 * in on the site whose person reads a private graph's label
 * (plugins/graph-reach.ts put their standing on the request), or to an MCP
 * call made as an organization, which carries the same (mcp/acting-as.ts):
 *
 *  - the request starts something new and names one of those labels;
 *  - the request is about a row already at one of them, or names one of
 *    them for work on a public node.
 *
 * A key or an access token is made at no label here and files at `public`.
 */
export async function decideOpenLabel(
  rule: RequestLabelRule,
  request: Pick<FastifyRequest, "auth" | "params" | "body">
): Promise<Decision> {
  if (rule.rule === "none") return {};
  const body = (request.body ?? {}) as Record<string, unknown>;
  const named = typeof body.label === "string" && body.label !== "" && body.label !== PUBLIC_LABEL ? body.label : null;
  const standing = request.auth?.standing;
  const mine = (standing?.clearance ?? []).filter((l) => l !== PUBLIC_LABEL);
  // The same answer whether or not a label of that name exists.
  const notYours = (): Decision => ({
    refusal: { status: 403, code: "LABEL_NOT_READABLE", error: LABEL_MESSAGES.notYours(named ?? "", mine), labels: [PUBLIC_LABEL, ...mine] },
  });
  const made = request.auth?.credentialLabel;
  if (made && standing) return decideAtCredentialLabel(rule, request, made, standing.clearance);
  if (!standing || mine.length === 0 || rule.rule === "credential") return named ? notYours() : {};
  const chosen = (): Decision => (named === null ? {} : mine.includes(named) ? { label: named } : notYours());
  if (rule.rule === "chosen") return chosen();
  const container = (rule.in === "params" ? request.params : request.body) as Record<string, unknown> | undefined;
  const id = container?.[rule.field];
  if (id === undefined || id === null || id === "") return rule.otherwise === "chosen" ? chosen() : {};
  if (named !== null && !mine.includes(named)) return notYours();
  // The row is read as the person reads it. One they do not read is left
  // to the route, which answers that in its own words.
  return runWithUsageContext({ clearance: standing.clearance }, async () => {
    const decision = await decideRequestLabel(rule, request);
    return "refusal" in decision && decision.refusal.code === "NOT_FOUND" ? {} : decision;
  });
}

/** The `label` field where a key or an MCP connection is made, on an open graph. */
export const OPEN_CREDENTIAL_LABEL_FIELD = {
  type: "string",
  description:
    "Optional. Left out, the key or connection works on the public graph, as every one does by default. " +
    "Naming a label of a private graph you belong to (GET /private-graphs lists them) makes it at that label: " +
    "everything done with it is done there. It reads what that label reads, the public graph included, what it " +
    "files is read only by those who read the label, and it writes nothing to the public graph.",
} as const;

/**
 * The label a key or an MCP connection is made at on an open graph: none
 * (`public`) unless the person, in a signed-in session, names a label of a
 * private graph they read.
 */
export function chooseOpenCredentialLabel(auth: RequestAuth | null | undefined, named: unknown): Decision {
  if (named === undefined || named === null || named === "" || named === PUBLIC_LABEL) return {};
  const mine = (auth?.standing?.clearance ?? []).filter((l) => l !== PUBLIC_LABEL);
  if (typeof named === "string" && mine.includes(named)) return { label: named };
  return {
    refusal: {
      status: 403,
      code: "LABEL_NOT_READABLE",
      error: LABEL_MESSAGES.notYours(String(named), mine),
      labels: [PUBLIC_LABEL, ...mine],
    },
  };
}

/**
 * The label for a request made with a key or an access token that was made
 * at a label of a private graph, on an open graph. Its whole request already
 * runs at that label (plugins/graph-reach.ts), so what it starts is there.
 * It may read a row at a label its own reads (`public`, say) and start work
 * on it at its own label where the route allows that; anything else about
 * such a row would be written at the row's label, where more people read,
 * and is refused.
 */
async function decideAtCredentialLabel(
  rule: RequestLabelRule,
  request: Pick<FastifyRequest, "params" | "body">,
  made: CredentialLabel,
  clearance: readonly string[]
): Promise<Decision> {
  const body = (request.body ?? {}) as Record<string, unknown>;
  const named = body.label;
  if (named !== undefined && named !== null && named !== "" && named !== made.label) {
    return { refusal: { status: 400, code: "LABEL_FIXED", error: LABEL_MESSAGES.madeAt(made, String(named)), label: made.label } };
  }
  if (rule.rule !== "from") return { label: made.label };
  const container = (rule.in === "params" ? request.params : request.body) as Record<string, unknown> | undefined;
  const id = container?.[rule.field];
  if (id === undefined || id === null || id === "" || rule.orReader) return { label: made.label };
  const carrier = CARRIERS[rule.carrier];
  const rows =
    typeof id === "string" && UUID_RE.test(id)
      ? await runWithUsageContext({ clearance: [...clearance], label: made.label }, () =>
          rawQuery<{ sensitivity_label: string }>(`SELECT sensitivity_label FROM ${carrier.table} WHERE id = $1`, [id])
        )
      : [];
  const rowLabel = rows[0]?.sensitivity_label;
  // A row it does not read is left to the route, which answers that in its own words.
  if (rowLabel === undefined || rowLabel === made.label) return { label: made.label };
  return {
    refusal: {
      status: 409,
      code: "LABEL_MISMATCH",
      error: LABEL_MESSAGES.madeAtAnother(made, carrier.noun, rowLabel),
      label: made.label,
    },
  };
}

type Handler = (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) => unknown;

/**
 * A node's read, in a members-only deployment: its response schema gains
 * the node's `label` and the `versions` of its judgment, which the handler
 * serves where the deployment has more than one label
 * (services/judgment-version-service.ts). A response schema lists what is
 * sent, so without this the two would be dropped on the way out. The
 * public graph's schema, and its OpenAPI document, are untouched: this
 * plugin is not registered there.
 */
const BY_LABEL_DESCRIPTION =
  "Present where a label you read holds its own value for the node: each label's value, with the one in effect " +
  "for you marked (it is the value given beside this), and the node's own label's last.";

/** The node's tags, each able to say which label its tagging is recorded at. */
function tagsOf(tags: unknown): Record<string, unknown> | null {
  const t = tags as { items?: { properties?: Record<string, unknown> } } | undefined;
  if (!t?.items?.properties) return null;
  return { ...t, items: { ...t.items, properties: { ...t.items.properties, label: { type: "string" } } } };
}

function showVersions(route: RouteOptions): void {
  const response = (route.schema?.response ?? {}) as Record<string, { properties?: Record<string, unknown> }>;
  const ok = response[200] ?? response["200"];
  if (!ok?.properties) return;
  const claim = (ok.properties.claim ?? { type: "object" }) as { properties?: Record<string, unknown> };
  route.schema = {
    ...route.schema,
    response: {
      ...response,
      200: {
        ...ok,
        properties: {
          ...ok.properties,
          claim: {
            ...claim,
            properties: {
              ...(claim.properties ?? {}),
              label: { type: "string", description: LABEL_DESCRIPTION },
              // Where a label the reader reads holds its own importance or
              // contestation for the node (services/overlay-service.ts).
              importance_by_label: { type: "array", description: BY_LABEL_DESCRIPTION, items: { type: "object", additionalProperties: true } },
              contestation_by_label: { type: "array", description: BY_LABEL_DESCRIPTION, items: { type: "object", additionalProperties: true } },
            },
          },
          ...(tagsOf(ok.properties.tags) ? { tags: tagsOf(ok.properties.tags) } : {}),
          versions: {
            type: "array",
            description: VERSIONS_DESCRIPTION,
            items: { type: "object", additionalProperties: true },
          },
          left_standing: {
            type: "array",
            description: LEFT_STANDING_DESCRIPTION,
            items: { type: "object", additionalProperties: true },
          },
          not_examined_at: { type: "array", description: NOT_EXAMINED_AT_DESCRIPTION, items: { type: "string" } },
        },
      },
    },
  };
}

/**
 * Register before any route and after the route catalog (see the module
 * comment). Registers nothing where the deployment is not members-only.
 */
export async function registerRequestLabel(app: FastifyInstance): Promise<void> {
  if (!membersOnly()) {
    if (graphsMayBeMade()) registerOpenRequestLabel(app);
    return;
  }

  app.addHook("onRoute", (route: RouteOptions) => {
    const methods = (Array.isArray(route.method) ? route.method : [route.method]).map((m) => String(m).toUpperCase());
    // A route the operator key guards acts for no person and so is given no
    // clearance (members-only.ts). It has always read and written the
    // deployment's bottom layer, which was `public`. Where that layer is a
    // label of its own, work with nothing in context reads only what anyone
    // may read, so the operator's request is given the base label: it then
    // reads and writes what it always did. The handler runs only once the
    // guard has checked the key.
    const guards = route.preHandler === undefined || route.preHandler === null ? [] : Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler];
    if (guards.includes(app.requireOperator)) {
      const guarded = route.handler as Handler;
      route.handler = function atTheBaseLabel(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
        if (!layersAreSplit()) return guarded.call(this, request, reply);
        return runAtLabel(baseLabel(), "an operator's request", () => guarded.call(this, request, reply));
      };
    }
    if (methods.includes("GET") && routeKey("GET", route.url) === "GET /claims/:claim_id") showVersions(route);
    const rules = methods
      .filter((m) => m !== "GET" && m !== "HEAD" && m !== "OPTIONS")
      .map((m) => REQUEST_LABELS[routeKey(m, route.url)])
      .filter((r): r is RequestLabelRule => r !== undefined);
    const rule = rules[0];
    if (!rule) return;

    // A route that takes no body today is given no body schema: a schema
    // would refuse the request with no body that the route has always
    // taken. Its `label`, where it may name one, is read from the body all
    // the same (decideRequestLabel).
    const worksAtAReader = rule.rule === "from" && rule.orReader === true && route.schema?.body !== undefined;
    if (takesChosenLabel(rule) || worksAtAReader) {
      const body = (route.schema?.body ?? { type: "object" }) as { properties?: Record<string, unknown> };
      // A new schema object: route schemas are often shared constants, and
      // the catalog keeps the one without the field for the MCP tool.
      route.schema = {
        ...route.schema,
        body: {
          ...body,
          properties: { ...(body.properties ?? {}), label: worksAtAReader ? WORK_LABEL_FIELD : LABEL_FIELD },
        },
      };
    }

    if (rule.rule === "none") return;
    const handler = route.handler as Handler;
    route.handler = async function labelled(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const decision = await decideRequestLabel(rule, request);
      if ("refusal" in decision) return sendRefusal(reply, decision.refusal);
      if (decision.label === undefined) return handler.call(this, request, reply);
      return runWithUsageContext({ label: decision.label }, () => handler.call(this, request, reply));
    };
  });
}

/**
 * The open graph's own wiring (decideOpenLabel): the `label` field on the
 * routes that take one, a node's read able to say its label and versions,
 * and each writing route's handler run at the label decided. A request
 * given no label runs the handler as it was, in the context it arrived in.
 * One given a label runs it with the person's clearance and that label:
 * plugins/graph-reach.ts enters a clearance for reads alone, so a write
 * reads a private graph only once it has a label there to write at.
 */
function registerOpenRequestLabel(app: FastifyInstance): void {
  app.addHook("onRoute", (route: RouteOptions) => {
    const methods = (Array.isArray(route.method) ? route.method : [route.method]).map((m) => String(m).toUpperCase());
    if (methods.includes("GET") && routeKey("GET", route.url) === "GET /claims/:claim_id") showVersions(route);
    const rule = methods
      .filter((m) => m !== "GET" && m !== "HEAD" && m !== "OPTIONS")
      .map((m) => REQUEST_LABELS[routeKey(m, route.url)])
      .find((r): r is RequestLabelRule => r !== undefined);
    if (!rule || rule.rule === "none") return;

    const worksAtAReader = rule.rule === "from" && rule.orReader === true && route.schema?.body !== undefined;
    if (takesChosenLabel(rule) || worksAtAReader) {
      const body = (route.schema?.body ?? { type: "object" }) as { properties?: Record<string, unknown> };
      route.schema = {
        ...route.schema,
        body: {
          ...body,
          properties: { ...(body.properties ?? {}), label: worksAtAReader ? OPEN_WORK_LABEL_FIELD : OPEN_LABEL_FIELD },
        },
      };
    }

    const handler = route.handler as Handler;
    route.handler = async function labelledOnAnOpenGraph(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      // One remembered question, and every request takes the path it always took until a graph exists.
      if (!(await deploymentHoldsLabels())) {
        const named = (request.body as { label?: unknown } | undefined)?.label;
        if (typeof named === "string" && named !== "" && named !== PUBLIC_LABEL) {
          return sendRefusal(reply, {
            status: 403,
            code: "LABEL_NOT_READABLE",
            error: LABEL_MESSAGES.notYours(named, []),
            labels: [PUBLIC_LABEL],
          });
        }
        return handler.call(this, request, reply);
      }
      const decision = await decideOpenLabel(rule, request);
      if ("refusal" in decision) return sendRefusal(reply, decision.refusal);
      const standing = request.auth?.standing;
      if (decision.label === undefined || decision.label === PUBLIC_LABEL || !standing) return handler.call(this, request, reply);
      return runWithUsageContext({ clearance: standing.clearance, label: decision.label }, () => handler.call(this, request, reply));
    };
  });
}
