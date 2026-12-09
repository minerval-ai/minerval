/**
 * A shown page leaves the deployment (docs/published-pages.md, "Inside the
 * deployment").
 *
 * release-service.ts and release-gate-service.ts take a node's page through
 * redaction, Audit's check and the release gate. For a release outside they
 * end with what was released recorded on the destination side, at `public`.
 * This file carries it the rest of the way out:
 *
 *  - It builds the signed package: one node under one release as the
 *    outside is to read it, with the record of how it was made. A package
 *    is built whenever what the outside would read has changed: a page
 *    shown, more of it released, a hold placed or lifted, a later version
 *    opened or held, a node come under the release or left it, the release
 *    ended. A node's packages are numbered and each names the one before.
 *
 *  - It names the node on the public graph where the public graph holds it.
 *    A mirrored node is that node. A node that exists only here is named by
 *    the publisher's reference alone (outside-ref.ts), and its page is published
 *    as the organization's own, on its publisher's record there and
 *    submitted to no node. It may also be proposed to the public graph, as
 *    any contributor would propose it, in words a person who holds `direct`
 *    writes or approves and the parties its wording rests on release; once
 *    the public graph holds it, the next package names it, which submits
 *    the page to it.
 *
 *  - It sends. The deployment is a client of the public graph's ordinary
 *    routes, with the key of the organization's own account there, and
 *    holds no other standing. A send is a person's act, or follows from the
 *    choice a person made when they asked for a standing release. Where the
 *    network does not reach the public graph, a person carries the package
 *    as a file. Every send and every handing over is a row with who and
 *    what.
 *
 * Nothing else crosses. The package is built by work at `public`
 * (runAtLabel), on a connection the database holds to `public` alone, from
 * the rows the gate wrote there. A row at any other label cannot be read
 * by that work, whatever this file asks for.
 *
 * On the public graph none of this runs: it has one label and shows no
 * page outside itself.
 */
import { createHash, createPublicKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { liveConnection, publicGraphFetch } from "./public-graph-client.js";
import { loadConfig } from "../config.js";
import { withSystemClearance } from "../db/clearance.js";
import { rawQuery } from "../db/client.js";
import { publishedLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import { PUBLISHED_PAGE_FORMAT, keyContinuationStatement, packageHash, registrationStatement, type PublishedPagePackage } from "../published-page/verify.js";
import { oneLabelOnly } from "./judgment-version-service.js";
import { keyIdOf, parseSigningKey, publicKeyString } from "./mirror-batch.js";
import { previousSigningKeys, storedSigningKey } from "./publish-signing-key.js";
import { nodeRef } from "./outside-ref.js";
import { canonicalContent } from "./run-log.js";
import { outsideRecord, type GateActor } from "./release-gate-service.js";
import { ownOrganizationParty } from "./release-service.js";

export class OutboundError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
  }
}

const REASON_OUTBOUND =
  "A person's act on what leaves the deployment is recorded at `public`, where the record of a release outside is kept, once the route has checked the person.";
const asOwner = <T>(fn: () => Promise<T>) => withSystemClearance(REASON_OUTBOUND, fn);

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Work at the published label: it reads what anyone may read and nothing else, and what it writes is published. */
const atPublished = <T>(what: string, fn: () => Promise<T>) => runAtLabel(publishedLabel(), what, fn);

// ---- what the person who asks for a standing release is told ---------------------

/**
 * How what is released outside is sent, as the person choosing is told it.
 * It is the setting of the gate to outside (`send_as_released`,
 * gate-settings-service.ts), which an administrator sets and every release
 * across that gate carries. A gate starts with it on.
 */
export const SEND_CHOICES = {
  by_a_person_each_time:
    "Each time a page under this release is released, or more of one is, or a later version is held, a signed " +
    "package waits here until a person who directs the graph sends it. Until then the public graph has the last " +
    "one that was sent.",
  as_released:
    "Each package is sent to the public graph as soon as it is built, with nobody sending it: when a page is " +
    "released, when more of one is, and when a later version is held, in which case the public graph is told that " +
    "it is held, by whom and since when, and none of its text. Outside, this shows when your graph assessed the " +
    "node again and how long each version waited to be released. It is the setting of the gate to outside, " +
    "recorded under the administrator who set it.",
} as const;
export type SendChoice = keyof typeof SEND_CHOICES;

// ---- the key ------------------------------------------------------------------------

interface Signer {
  key: KeyObject;
  publicKey: string;
  keyId: string;
}

let cachedSigner: { pem: string; signer: Signer } | null = null;

/**
 * The deployment's signing key: the machine's PUBLISH_SIGNING_KEY where it
 * sets one, else the key the deployment made for itself when an
 * administrator registered it as a publisher (publish-signing-key.ts).
 */
async function signer(): Promise<Signer> {
  const stored = await storedSigningKey();
  if (!stored) {
    throw new OutboundError(
      "NO_SIGNING_KEY",
      "This deployment has no signing key for pages released outside yet, so no package can be built. It makes one when an administrator " +
        "registers it as a publisher on the public graph, on the Public graph page (POST /outbound/registration/send)."
    );
  }
  const pem = stored.pem;
  if (cachedSigner?.pem === pem) return cachedSigner.signer;
  let key: KeyObject;
  try {
    key = parseSigningKey(pem, stored.source === "machine" ? "PUBLISH_SIGNING_KEY" : "The key this deployment made");
  } catch (err) {
    throw new OutboundError("NO_SIGNING_KEY", `${err instanceof Error ? err.message : String(err)}.`);
  }
  const publicKey = publicKeyString(createPublicKey(key));
  const made = { key, publicKey, keyId: keyIdOf(publicKey) };
  cachedSigner = { pem, signer: made };
  return made;
}

/**
 * Where this deployment says it runs: the operator's DEPLOYMENT_HOSTING,
 * which fixes it, or else the answer an administrator gave when connecting
 * it to minerval.ai (docs/organizations.md, "Connecting").
 */
export async function statedHosting(): Promise<"own_machines" | "minerval" | "third_party" | null> {
  const config = loadConfig();
  if (config.minervalHostingToken) return "minerval";
  const fixed = config.deploymentHosting;
  if (fixed) return fixed;
  const { readConnection } = await import("./public-graph-client.js");
  return (await readConnection())?.hosting ?? null;
}

async function hosting(): Promise<"own_machines" | "minerval" | "third_party"> {
  const where = await statedHosting();
  if (!where) {
    throw new OutboundError(
      "HOSTING_NOT_STATED",
      "This deployment has not said where it runs. Every package states it, because a reader weighs a page by who controlled the " +
        "machine it was made on. An administrator answers it when connecting to minerval.ai, on the Public graph page; where the " +
        "deployment is not connected, the operator sets DEPLOYMENT_HOSTING (own_machines, third_party or minerval)."
    );
  }
  return where;
}

/**
 * The deployment's key as anything that leaves under it is signed: the
 * key's public half and short name, where the deployment says it runs, and
 * the signature over a hash. A node's page and a published mandate
 * (gate-outside.ts) are signed with the same key.
 */
export async function outsideSigner(): Promise<{ key_id: string; public_key: string; hosting: string; sign: (hashHex: string) => string }> {
  const s = await signer();
  return { key_id: s.keyId, public_key: s.publicKey, hosting: await hosting(), sign: (hashHex) => cryptoSign(null, Buffer.from(hashHex, "hex"), s.key).toString("base64") };
}

/** The key's public half and where the deployment says it runs: what the organization registers on the public graph. */
export async function publisherIdentity(): Promise<{ public_key: string; key_id: string; hosting: string }> {
  const s = await signer();
  return { public_key: s.publicKey, key_id: s.keyId, hosting: await hosting() };
}

/** The short name of the deployment's signing key (its fingerprint), or null where it has none that parses. */
export async function signingKeyId(): Promise<string | null> {
  try {
    return (await signer()).keyId;
  } catch (err) {
    if (err instanceof OutboundError) return null;
    throw err;
  }
}

/** The keys the deployment signed with before this one and still holds, parsed; one that does not parse is passed over. */
async function previousSigners(current: Signer): Promise<Signer[]> {
  const out: Signer[] = [];
  for (const pem of await previousSigningKeys()) {
    try {
      const key = parseSigningKey(pem, "PUBLISH_SIGNING_KEY_PREVIOUS");
      const publicKey = publicKeyString(createPublicKey(key));
      if (publicKey !== current.publicKey) out.push({ key, publicKey, keyId: keyIdOf(publicKey) });
    } catch {
      // A key that does not parse signs nothing; the preflight says so.
    }
  }
  return out;
}

/**
 * The registration the organization's account presents on the public graph,
 * signed with the deployment's key. Sent over the deployment's connection, it
 * names the deployment too (`deploymentId`), as the public graph then checks.
 * Where the deployment still holds a key it signed with before, each such key
 * signs that this one continues its record (`continues`), and the public
 * graph takes the first it has registered to the account
 * (docs/published-pages.md, "A new key").
 */
export async function signedRegistration(
  account: string,
  deploymentId: string | null = null
): Promise<{ public_key: string; hosting: string; account: string; signature: string; continues?: Array<{ public_key: string; signature: string }> }> {
  const s = await signer();
  const where = await hosting();
  const statement = registrationStatement({ account, publicKey: s.publicKey, hosting: where, deploymentId });
  const before = await previousSigners(s);
  return {
    public_key: s.publicKey,
    hosting: where,
    account,
    signature: cryptoSign(null, Buffer.from(statement, "utf8"), s.key).toString("base64"),
    ...(before.length > 0
      ? {
          continues: before.map((old) => ({
            public_key: old.publicKey,
            signature: cryptoSign(null, Buffer.from(keyContinuationStatement({ account, oldPublicKey: old.publicKey, newPublicKey: s.publicKey }), "utf8"), old.key).toString(
              "base64"
            ),
          })),
        }
      : {}),
  };
}

// ---- which node on the public graph ---------------------------------------------------

interface ProposalRow {
  id: string;
  release_id: string;
  node_id: string;
  node_kind: string;
  text: string;
  written_at: Date;
  needs: string[];
  consents: Array<{ party_id: string; by: string | null; holding: string[]; at: string }>;
  state: "waiting_for_consent" | "ready" | "sent" | "on_the_public_graph" | "not_admitted" | "replaced";
  public_contribution_id: string | null;
  public_node_id: string | null;
  sent_at: Date | null;
  settled_at: Date | null;
}

const PROPOSAL_COLUMNS = `id, release_id, node_id, node_kind, text, written_at, needs, consents, state, public_contribution_id, public_node_id, sent_at, settled_at`;

async function latestProposal(releaseId: string, nodeId: string): Promise<ProposalRow | null> {
  const [row] = await rawQuery<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM outbound_proposals
      WHERE release_id = $1 AND node_id = $2 AND state <> 'replaced' ORDER BY written_at DESC LIMIT 1`,
    [releaseId, nodeId]
  );
  return row ?? null;
}

/**
 * The node's id on the public graph, or null while it has none. A mirrored
 * node is the public graph's own. Any other node is on the public graph
 * once a proposal of it has been admitted there, at the node the proposal
 * became.
 */
async function publicNodeOf(releaseId: string, nodeId: string): Promise<string | null> {
  const [mirrored] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND origin = 'mirror'`, [nodeId]);
  if (mirrored) return mirrored.id;
  const proposal = await latestProposal(releaseId, nodeId);
  return proposal?.state === "on_the_public_graph" ? proposal.public_node_id : null;
}

/** What a member is told about a node the public graph does not hold, and its proposal there if one was written. */
export function waitingWords(proposal: ProposalRow | null, parties: Map<string, string>, published: boolean): string {
  // Whether the page is out yet: the public graph has admitted a package of it, or nothing has reached it so far.
  const only = published
    ? "This node exists only in this deployment. Its page is published at minerval.ai as this organization's own, on its " +
      "publisher's record there, beside the public graph and not part of it, and is submitted to no node, since the public graph " +
      "holds none for it."
    : "This node exists only in this deployment. Its page is not published yet: once it is released and a package of it is sent " +
      "to minerval.ai and admitted there, it is published as this organization's own, on its publisher's record, beside the public " +
      "graph and not part of it, and submitted to no node, since the public graph holds none for it.";
  if (!proposal) {
    return (
      `${only} Proposing the node there, as anyone may propose a node, in words a person who directs this graph writes or ` +
      `approves, is how its page can also be submitted to the public graph's own node and weighed in its assessment. Nothing has been proposed.`
    );
  }
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "a date not recorded");
  switch (proposal.state) {
    case "waiting_for_consent": {
      const consented = new Set(proposal.consents.map((r) => r.party_id));
      const waiting = proposal.needs.filter((p) => !consented.has(p)).map((p) => parties.get(p) ?? "a party");
      return `${only} The words it is to be proposed in were written on ${day(proposal.written_at)} and are at the gate to outside, where they rest on the material of ${waiting.join(" and ") || "the parties the node's wording rests on"}. Nothing has been proposed.`;
    }
    case "ready":
      return `${only} The words it is to be proposed in are written and released, and wait for a person who directs this graph to send them.`;
    case "sent":
      return `${only} It was proposed to the public graph on ${day(proposal.sent_at)}, in the words below, and the review of the proposal there has not finished. Once the public graph holds the node, the next package names it, which submits the page to it.`;
    case "not_admitted":
      return `${only} It was proposed to the public graph on ${day(proposal.sent_at)} and the proposal was not admitted there (${day(proposal.settled_at)}). The proposal and the reasons given are public on the public graph${published ? ", and the page stays published at minerval.ai as this organization's own" : ""}. A person who directs this graph may propose it in other words.`;
    default:
      return "";
  }
}

/**
 * Write, or approve, the words a node is proposed to the public graph in.
 * The route has checked that the person holds `direct` and reads the node.
 * With no text given, the words are the node's own. They then go to the
 * gate to outside as an item of their own, unless they are word for word a
 * wording that has already been through it with the node's page.
 */
export async function writeProposal(input: { releaseId: string; nodeId: string; text?: string; actor: GateActor }): Promise<{ proposal_id: string; state: string; in_words: string }> {
  // Read as the person: someone who cannot read the node is told it does not exist.
  const [node] = await rawQuery<{ text: string; kind: string; origin: string }>(`SELECT text, kind, origin FROM claims WHERE id = $1`, [input.nodeId]);
  if (!node) throw new OutboundError("NODE_NOT_FOUND", "No node with that id is one you read.");
  if (node.origin === "mirror") {
    throw new OutboundError("ALREADY_PUBLIC", "This node is the public graph's own, so there is nothing to propose: its page is sent to that node.");
  }
  const text = (input.text ?? node.text).trim();
  if (text.length === 0 || text.length > 2000) {
    throw new OutboundError("BAD_TEXT", "A proposal is the node's wording: between 1 and 2,000 characters, which is what the public graph takes.");
  }
  return asOwner(async () => {
    const [covered] = await rawQuery<{ id: string }>(
      `SELECT n.id FROM received_nodes n JOIN received_releases s ON s.id = n.release_id
        WHERE n.release_id = $1 AND n.node_id = $2 AND s.to_outside AND n.left_at IS NULL`,
      [input.releaseId, input.nodeId]
    );
    if (!covered) throw new OutboundError("NOT_RELEASED_OUTSIDE", "No release outside with that id covers this node.");
    const existing = await latestProposal(input.releaseId, input.nodeId);
    if (existing && (existing.state === "sent" || existing.state === "on_the_public_graph")) {
      throw new OutboundError(
        "ALREADY_PROPOSED",
        existing.state === "sent"
          ? "This node has been proposed to the public graph and the review there has not finished. What was sent cannot be reworded here."
          : "The public graph already holds this node."
      );
    }
    // Whose consent these words take: the parties the node's wording rests on in its latest page.
    const [wording] = await rawQuery<{ needs: string[]; text: string | null }>(
      `SELECT sp.needs, sp.text FROM received_parts sp JOIN received_pages p ON p.id = sp.page_id
        WHERE p.release_id = $1 AND p.node_id = $2 AND sp.kind = 'wording' AND p.stage <> 'overtaken'
        ORDER BY p.judged_at DESC LIMIT 1`,
      [input.releaseId, input.nodeId]
    );
    const [page] = await rawQuery<{ needs: string[] }>(
      `SELECT needs FROM received_pages WHERE release_id = $1 AND node_id = $2 AND stage <> 'overtaken' ORDER BY judged_at DESC LIMIT 1`,
      [input.releaseId, input.nodeId]
    );
    const own = await ownOrganizationParty();
    const needs = wording?.needs ?? page?.needs ?? (own ? [own.id] : []);
    const alreadyReleased = wording?.text !== null && wording?.text !== undefined && wording.text === text;
    const state = alreadyReleased || needs.length === 0 ? "ready" : "waiting_for_consent";
    if (existing) await rawQuery(`UPDATE outbound_proposals SET state = 'replaced' WHERE id = $1`, [existing.id]);
    const [row] = await rawQuery<{ id: string }>(
      `INSERT INTO outbound_proposals (release_id, node_id, node_kind, text, written_by, written_holding, needs, state, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8, $9) RETURNING id`,
      [input.releaseId, input.nodeId, node.kind, text, input.actor.id, input.actor.holding, needs, state, publishedLabel()]
    );
    // Words that have not been through the gate go to it now, as anything written for readers outside does: an
    // item of the kind `proposal`, resting on the parties the node's wording rests on, under the gate's setting.
    // When it is through, the proposal is ready to send (gate-outside.ts).
    if (state === "waiting_for_consent") {
      const [release] = await rawQuery<{ label: string }>(`SELECT sensitivity_label AS label FROM releases WHERE id = $1`, [input.releaseId]);
      const { offerToGate } = await import("./gate-service.js");
      await offerToGate({ kind: "proposal", fromLabel: release!.label, toLabel: null, subject: { proposalId: row!.id } });
    }
    const [now] = await rawQuery<{ state: string }>(`SELECT state FROM outbound_proposals WHERE id = $1`, [row!.id]);
    return {
      proposal_id: row!.id,
      state: now!.state,
      in_words: alreadyReleased
        ? "These are the node's words as they went through the gate with its page, so they are ready to send."
        : state === "ready"
          ? "These words rest on no party's material, so they are ready to send."
          : now!.state === "ready"
            ? "These words went through the gate to outside as it is set, and are ready to send."
            : "These words are at the gate to outside, as an item of the kind proposal, and go under its setting. Until they are through, nothing of this node is proposed.",
    };
  });
}

// ---- building packages -------------------------------------------------------------------


interface BuiltPackage {
  id: string;
  release_id: string;
  node_id: string;
  /** Null where the public graph does not hold the node. */
  public_node_id: string | null;
  sequence: number;
  hash: string;
  package: PublishedPagePackage;
  built_at: Date;
}

const PACKAGE_COLUMNS = `id, release_id, node_id, public_node_id, sequence, hash, package, built_at`;

/**
 * Bring the packages of the releases outside up to what the outside would
 * read now, and return how many were built. Runs as work at `public`.
 */
export async function buildOutboundPackages(opts: { releaseId?: string } = {}): Promise<number> {
  if (oneLabelOnly()) return 0;
  const s = await signer();
  const where = await hosting();
  // Stamped on every package: whether the gate the page leaves by asks the public graph for a fresh public
  // assessment when a version here changes (keep-current.ts).
  const { keepCurrentStamp } = await import("./keep-current.js");
  const { saidBackFor } = await import("./inbound-service.js");
  return atPublished("building the packages of pages released outside", async () => {
    const nodes = await rawQuery<{ release_id: string; node_id: string; boundary_id: string }>(
      `SELECT DISTINCT n.release_id, n.node_id, s.boundary_id FROM received_nodes n JOIN received_releases s ON s.id = n.release_id
        WHERE s.to_outside AND ($1::uuid IS NULL OR s.id = $1) ORDER BY n.release_id, n.node_id`,
      [opts.releaseId ?? null]
    );
    const stamps = new Map<string, Awaited<ReturnType<typeof keepCurrentStamp>>>();
    let built = 0;
    for (const n of nodes) {
      // Null where the public graph does not hold the node: the package names it by the publisher's reference alone,
      // and its page is published as the organization's own, submitted to no node.
      const publicNodeId = await publicNodeOf(n.release_id, n.node_id);
      const record = await outsideRecord(n.release_id, n.node_id);
      if (!record) continue;
      const saidBack = await saidBackFor(n.release_id, n.node_id);
      if (!stamps.has(n.boundary_id)) stamps.set(n.boundary_id, await keepCurrentStamp(n.boundary_id));
      const keepsCurrent = stamps.get(n.boundary_id)!;
      const content = {
        format: PUBLISHED_PAGE_FORMAT,
        publisher: { key_id: s.keyId, public_key: s.publicKey },
        deployment: { hosting: where, attested_by: "nothing" as const, keeps_public_versions_current: keepsCurrent },
        release: record.release,
        node: { public_id: publicNodeId, ref: await nodeRef(n.node_id), ...record.node },
        state: record.state,
        page: record.page,
        policy: record.policy,
        record: { made: record.made, acts: record.acts, versions: record.versions, ...(saidBack.length > 0 ? { said_back: saidBack } : {}) },
      };
      const contentHash = sha256(canonicalContent(JSON.parse(JSON.stringify(content))));
      // A node's packages are one chain whatever key signs them. Under a new key the public graph decides whether the
      // chain continues the old key's record, by the statement the new key's registration carries (docs/published-pages.md,
      // "A new key").
      const [last] = await rawQuery<{ sequence: number; hash: string; content_hash: string }>(
        `SELECT sequence, hash, content_hash FROM outbound_packages WHERE release_id = $1 AND node_id = $2 ORDER BY sequence DESC LIMIT 1`,
        [n.release_id, n.node_id]
      );
      if (last?.content_hash === contentHash) continue;
      const body = { ...content, sequence: (last?.sequence ?? 0) + 1, previous_hash: last?.hash ?? null, built_at: new Date().toISOString() };
      const hash = await packageHash(body as unknown as Record<string, unknown>);
      const signed = { ...body, hash, signature: cryptoSign(null, Buffer.from(hash, "hex"), s.key).toString("base64") };
      const size = Buffer.byteLength(JSON.stringify(signed), "utf8");
      if (size > loadConfig().publishedPageMaxBytes) {
        console.error(`[outbound] the package for node ${n.node_id} is ${size} bytes, more than a graph admits (${loadConfig().publishedPageMaxBytes}); it was not built.`);
        continue;
      }
      await rawQuery(
        `INSERT INTO outbound_packages (release_id, node_id, public_node_id, sequence, content_hash, hash, package, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [n.release_id, n.node_id, publicNodeId, body.sequence, contentHash, hash, JSON.stringify(signed), publishedLabel()]
      );
      built++;
    }
    return built;
  });
}

// ---- sending ---------------------------------------------------------------------------------

/** Who is sending: a person, or the standing choice a person made when they asked for the release. */
export type Sender = { actor: GateActor } | { standing: true };

export interface PublicGraph {
  url: string;
  /** The account key from the settings, where the deployment is not connected; empty where it signs instead. */
  key: string;
  /** True where requests are signed with the deployment's connection key (services/public-graph-client.ts). */
  signed: boolean;
}

/**
 * Where this deployment reaches the public graph: over its connection,
 * signed with its own key (docs/organizations.md, "Connecting"), and only
 * so. PUBLIC_GRAPH_API_URL, where set, overrides the connection's address.
 */
export async function publicGraph(): Promise<PublicGraph> {
  const { publicGraphApiUrl } = loadConfig();
  const connection = await liveConnection();
  if (connection) {
    return { url: (publicGraphApiUrl || connection.apiUrl).replace(/\/+$/, ""), key: "", signed: true };
  }
  throw new OutboundError(
    "NO_ROUTE_OUT",
    "This deployment is not connected to minerval.ai, so it sends nothing itself. An administrator connects it on the public " +
      "graph's Overview; where the network does not join them, by hand, and then a member of the organization submits each " +
      "package as a file on minerval.ai."
  );
}

/** Whether anything can be sent to the public graph from here: a connection. */
export async function hasRouteOut(): Promise<boolean> {
  return Boolean(await liveConnection());
}

export async function call(
  graph: PublicGraph,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await publicGraphFetch(`${graph.url}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(headers ? { headers } : {}),
    fallbackKey: graph.key,
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    json = { error: { message: text.slice(0, 500) } };
  }
  return { status: res.status, json };
}

/** What the public graph said, in one line. Its answers are public words about a public record; nothing of the deployment's is in them. */
export function answerOf(json: Record<string, any>): string {
  const error = json.error;
  const said = typeof error === "string" ? error : (error?.message ?? json.message ?? json.status ?? "");
  return String(said).slice(0, 1000);
}

async function logSend(row: { packageId?: string; proposalId?: string; sender: Sender; how: "https" | "file"; result: string; detail: string | null; publicPageId?: string | null }): Promise<void> {
  const actor = "actor" in row.sender ? row.sender.actor : null;
  await rawQuery(
    `INSERT INTO outbound_sends (package_id, proposal_id, sent_by, holding, under_standing_choice, how, result, detail, public_page_id, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [row.packageId ?? null, row.proposalId ?? null, actor?.id ?? null, actor?.holding ?? [], actor === null, row.how, row.result, row.detail, row.publicPageId ?? null, publishedLabel()]
  );
}

/** Send the proposals that are ready, and ask after the ones already sent. */
async function advanceProposals(graph: PublicGraph, releaseId: string, sender: Sender): Promise<void> {
  const proposals = await rawQuery<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM outbound_proposals WHERE release_id = $1 AND state IN ('ready', 'sent') ORDER BY written_at`,
    [releaseId]
  );
  for (const p of proposals) {
    try {
      if (p.state === "ready") {
        const res = await call(graph, "POST", "/claims/propose", { claim: p.text, kind: p.node_kind });
        if (res.status === 202 && res.json.contribution?.id) {
          await rawQuery(`UPDATE outbound_proposals SET state = 'sent', public_contribution_id = $2, sent_at = now() WHERE id = $1`, [p.id, res.json.contribution.id]);
          await logSend({ proposalId: p.id, sender, how: "https", result: "admitted", detail: "The public graph took the proposal for review." });
        } else if (res.status === 201 && res.json.claim?.id) {
          await rawQuery(`UPDATE outbound_proposals SET state = 'on_the_public_graph', public_node_id = $2, sent_at = now(), settled_at = now() WHERE id = $1`, [p.id, res.json.claim.id]);
          await logSend({ proposalId: p.id, sender, how: "https", result: "admitted", detail: "The public graph holds the node." });
        } else {
          await logSend({ proposalId: p.id, sender, how: "https", result: "refused", detail: `${res.status}: ${answerOf(res.json)}` });
        }
        continue;
      }
      const res = await call(graph, "GET", `/contributions/${p.public_contribution_id}`);
      const c = (res.json.contribution ?? res.json) as { review_status?: string; claim_id?: string | null };
      if (res.status !== 200) continue;
      if (c.review_status === "accepted" && c.claim_id) {
        await rawQuery(`UPDATE outbound_proposals SET state = 'on_the_public_graph', public_node_id = $2, settled_at = now() WHERE id = $1`, [p.id, c.claim_id]);
      } else if (c.review_status === "rejected") {
        await rawQuery(`UPDATE outbound_proposals SET state = 'not_admitted', settled_at = now() WHERE id = $1`, [p.id]);
      }
    } catch (err) {
      await logSend({ proposalId: p.id, sender, how: "https", result: "failed", detail: err instanceof Error ? err.message.slice(0, 500) : "The public graph could not be reached." });
    }
  }
}

export interface SendReport {
  proposals: Array<{ node_id: string; state: string }>;
  built: number;
  sent: Array<{ package_id: string; node_id: string; sequence: number; result: string; detail: string | null }>;
}

/**
 * Send what waits under one release outside: its proposals first, then each
 * node's packages in order. A node's packages stop at the first one the
 * public graph does not take, since each names the one before.
 */
export async function sendOutbound(input: { releaseId: string; sender: Sender }): Promise<SendReport> {
  if (oneLabelOnly()) throw new OutboundError("ONE_LABEL", "This graph holds everything at one label and shows no page outside itself.");
  const graph = await publicGraph();
  return asOwner(async () => {
    const [release] = await rawQuery<{ id: string; send_as_released: boolean; kind: string }>(`SELECT id, send_as_released, kind FROM received_releases WHERE id = $1 AND to_outside`, [input.releaseId]);
    if (!release) throw new OutboundError("RELEASE_NOT_FOUND", "No release outside has that id.");
    // Anything but a node's page leaves by its own kind's way out (gate-outside.ts): a person sends what the gate let through.
    if (release.kind !== "page") {
      const { sendThroughOutside } = await import("./gate-outside.js");
      const through = await sendThroughOutside({ releaseId: release.id, sender: input.sender });
      return {
        proposals: [],
        built: 0,
        sent: through.items.map((i) => ({ package_id: i.item_id, node_id: i.item_id, sequence: 1, result: i.result === "sent" ? "admitted" : i.result, detail: i.detail })),
      };
    }
    if ("standing" in input.sender && !release.send_as_released) {
      throw new OutboundError("NO_STANDING_CHOICE", "The gate to outside is set for a person to send each package, so nothing goes without one. An administrator changes that with the gate's send_as_released.");
    }
    await advanceProposals(graph, release.id, input.sender);
    const built = await buildOutboundPackages({ releaseId: release.id });
    const waiting = await rawQuery<BuiltPackage>(
      `SELECT ${PACKAGE_COLUMNS} FROM outbound_packages p
        WHERE p.release_id = $1
          AND NOT EXISTS (SELECT 1 FROM outbound_sends s WHERE s.package_id = p.id AND s.how = 'https' AND s.result = 'admitted')
        ORDER BY p.node_id, p.sequence`,
      [release.id]
    );
    const sent: SendReport["sent"] = [];
    const stopped = new Set<string>();
    for (const p of waiting) {
      if (stopped.has(p.node_id)) continue;
      let result = "failed";
      let detail: string | null = null;
      let publicPageId: string | null = null;
      try {
        const res = await call(graph, "POST", "/published-pages", { package: p.package });
        result = res.status === 200 || res.status === 201 ? "admitted" : "refused";
        detail = result === "admitted" ? String(res.json.in_words ?? "") : `${res.status}: ${answerOf(res.json)}`;
        const said = res.json.published_page_id;
        if (result === "admitted" && typeof said === "string" && /^[0-9a-f-]{36}$/i.test(said)) publicPageId = said;
      } catch (err) {
        detail = err instanceof Error ? err.message.slice(0, 500) : "The public graph could not be reached.";
      }
      await logSend({ packageId: p.id, sender: input.sender, how: "https", result, detail, publicPageId });
      sent.push({ package_id: p.id, node_id: p.node_id, sequence: p.sequence, result, detail });
      if (result !== "admitted") stopped.add(p.node_id);
    }
    const proposals = await rawQuery<{ node_id: string; state: string }>(
      `SELECT node_id, state FROM outbound_proposals WHERE release_id = $1 AND state <> 'replaced' ORDER BY written_at`,
      [release.id]
    );
    return { proposals, built, sent };
  });
}

/**
 * The scheduler's work: build what has changed, and send for each release
 * whose asker chose that its packages go as they are released. A deployment
 * with no key, or that has not said where it runs, builds nothing; one with
 * no route out sends nothing.
 */
export async function followOutbound(): Promise<{ built: number; sent: number }> {
  if (oneLabelOnly()) return { built: 0, sent: 0 };
  // The key it signs with: the machine's, or the one the deployment made when an administrator registered it as a publisher.
  if (!(await storedSigningKey()) || !(await statedHosting())) return { built: 0, sent: 0 };
  const built = await buildOutboundPackages();
  if (!(await hasRouteOut())) return { built, sent: 0 };
  const standing = await asOwner(() =>
    rawQuery<{ id: string }>(`SELECT id FROM received_releases WHERE to_outside AND send_as_released AND kind = 'page' ORDER BY asked_at`)
  );
  let sent = 0;
  for (const s of standing) {
    try {
      sent += (await sendOutbound({ releaseId: s.id, sender: { standing: true } })).sent.filter((x) => x.result === "admitted").length;
    } catch (err) {
      console.error(`[outbound] could not send for release ${s.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { built, sent };
}

/** The releases outside whose packages are being brought up to date in this process, so two sends for one release wait for each other. */
const followingRelease = new Map<string, Promise<void>>();

/**
 * A page under a release outside was released, or more of it was. Where the
 * gate to outside is set to send what it lets through (send_as_released)
 * and the deployment has a route to the public graph, its package is built
 * and sent now, as that setting says; without this it waited for the
 * scheduler's next look. Where a person sends each package, nothing is
 * hurried: the scheduler builds it, and sending builds it too. The
 * scheduler's followOutbound stays the backstop for a send that failed and
 * for a later version held.
 */
export function followReleaseOutside(releaseId: string): Promise<void> {
  const work = async (): Promise<void> => {
    if (oneLabelOnly()) return;
    if (!(await storedSigningKey()) || !(await statedHosting()) || !(await hasRouteOut())) return;
    const [release] = await asOwner(() =>
      rawQuery<{ send_as_released: boolean }>(`SELECT send_as_released FROM received_releases WHERE id = $1 AND to_outside AND kind = 'page'`, [releaseId])
    );
    if (release?.send_as_released) await sendOutbound({ releaseId, sender: { standing: true } });
  };
  const next = (followingRelease.get(releaseId) ?? Promise.resolve()).then(work, work);
  const settled = next.finally(() => {
    if (followingRelease.get(releaseId) === settled) followingRelease.delete(releaseId);
  });
  followingRelease.set(releaseId, settled);
  return settled;
}

/**
 * One package as a file, for a person to carry where the network does not
 * reach: the package exactly as signed. Handing it over is recorded with
 * who took it.
 */
export async function packageFile(input: { packageId: string; actor: GateActor }): Promise<{ file_name: string; package: PublishedPagePackage }> {
  return asOwner(async () => {
    const [p] = await rawQuery<BuiltPackage>(`SELECT ${PACKAGE_COLUMNS} FROM outbound_packages WHERE id = $1`, [input.packageId]);
    if (!p) throw new OutboundError("PACKAGE_NOT_FOUND", "No package has that id.");
    await logSend({ packageId: p.id, sender: { actor: input.actor }, how: "file", result: "handed_over", detail: null });
    return { file_name: `published-page-${p.public_node_id ?? p.package.node.ref?.slice(0, 16) ?? p.id}-${String(p.sequence).padStart(6, "0")}.json`, package: p.package };
  });
}

// ---- what a member reads ------------------------------------------------------------------------

/**
 * Where each node under the releases outside stands on its way out: whether
 * the public graph holds the node, the proposal if it does not, each
 * package built and each time one was sent or handed over, with who did
 * it. Read with the caller's own clearance: every row is at `public`.
 */
export async function outboundOverview(opts: { releaseId?: string } = {}): Promise<Record<string, unknown>> {
  const nodes = await rawQuery<{ release_id: string; node_id: string; send_as_released: boolean; text: string | null; origin: string | null }>(
    `SELECT DISTINCT n.release_id, n.node_id, s.send_as_released, c.text, c.origin, s.asked_at
       FROM received_nodes n JOIN received_releases s ON s.id = n.release_id LEFT JOIN claims c ON c.id = n.node_id
      WHERE s.to_outside AND ($1::uuid IS NULL OR s.id = $1) ORDER BY s.asked_at DESC, n.node_id`,
    [opts.releaseId ?? null]
  );
  const parties = new Map((await rawQuery<{ id: string; name: string }>(`SELECT id, name FROM parties`)).map((p) => [p.id, p.name]));
  // Where the public graph's pages are read, as its feed names it, so that each published page can be linked to.
  const [feed] = await rawQuery<{ web: string | null }>(`SELECT publisher_web_base_url AS web FROM mirror_applied_batches ORDER BY sequence DESC LIMIT 1`).catch(() => []);
  const publicWeb = feed?.web ? feed.web.replace(/\/+$/, "") : null;
  const out: Array<Record<string, unknown>> = [];
  for (const n of nodes) {
    const proposal = n.origin === "mirror" ? null : await latestProposal(n.release_id, n.node_id);
    const publicNodeId = n.origin === "mirror" ? n.node_id : proposal?.state === "on_the_public_graph" ? proposal.public_node_id : null;
    const packages = await rawQuery<{ id: string; sequence: number; state: string; built_at: Date }>(
      `SELECT id, sequence, package->>'state' AS state, built_at FROM outbound_packages WHERE release_id = $1 AND node_id = $2 ORDER BY sequence`,
      [n.release_id, n.node_id]
    );
    const sends = await rawQuery<{
      package_id: string; how: string; result: string; detail: string | null; at: Date; by: string | null; holding: string[]; under_standing_choice: boolean; public_page_id: string | null;
    }>(
      `SELECT s.package_id, s.how, s.result, s.detail, s.at, c.display_name AS by, s.holding, s.under_standing_choice, s.public_page_id
         FROM outbound_sends s LEFT JOIN contributors c ON c.id = s.sent_by
        WHERE s.package_id = ANY($1::uuid[]) ORDER BY s.at`,
      [packages.map((p) => p.id)]
    );
    // The page on the public graph: the publication its packages were admitted to there, public as the organization's own.
    const published = sends.filter((x) => x.result === "admitted" && x.public_page_id).pop();
    out.push({
      release_id: n.release_id,
      node_id: n.node_id,
      node: n.text,
      public_node_id: publicNodeId,
      public_page: published
        ? { published_page_id: published.public_page_id, url: publicWeb ? `${publicWeb}/published/${published.public_page_id}` : null }
        : null,
      ...(publicNodeId
        ? {}
        : { waiting: waitingWords(proposal, parties, Boolean(published)) }),
      ...(proposal
        ? {
            proposal: {
              proposal_id: proposal.id,
              state: proposal.state,
              text: proposal.text,
              written_at: proposal.written_at.toISOString(),
              waits_on: proposal.needs.filter((p) => !proposal.consents.some((r) => r.party_id === p)).map((p) => ({ id: p, name: parties.get(p) ?? "" })),
              public_contribution_id: proposal.public_contribution_id,
            },
          }
        : {}),
      sent: n.send_as_released ? "as_released" : "by_a_person_each_time",
      packages: packages.map((p) => ({
        package_id: p.id,
        sequence: p.sequence,
        state: p.state,
        built_at: p.built_at.toISOString(),
        sends: sends
          .filter((s) => s.package_id === p.id)
          .map((s) => ({
            at: s.at.toISOString(),
            how: s.how === "file" ? "handed to a person as a file" : "sent to the public graph",
            result: s.result,
            ...(s.detail ? { the_public_graph_said: s.detail } : {}),
            by: s.under_standing_choice ? "the gate's setting to send what is released" : s.by,
            holding: s.holding,
          })),
      })),
    });
  }
  return { nodes: out, how_sending_works: SEND_CHOICES };
}
