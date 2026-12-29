/**
 * Host allowlists: where the requests an agent's work sends out may go.
 *
 * Two lists, each the deployment's choice (docs/egress.md):
 *
 *  - The fetch list. Every page, document, feed or file an agent's run
 *    fetches goes through one chokepoint (url-guard.ts, fetchPublicBytes),
 *    and where the list is in force each hop of each fetch, redirects
 *    included, must be to a host on it. `fetches.allowlist` is "auto" (the
 *    default: agents read any host, and a session's container is held to
 *    the list where private material is held), "on" or "off".
 *  - The eval session list. An eval session's container reaches the open
 *    internet only through the worker's gateway, which acts as its proxy
 *    and opens a tunnel only to a host on the list
 *    (session-gateway.ts, eval-sessions.md, "Its network").
 *    `eval_sessions.egress` is "allowlist" (the default) or "open".
 *
 * Why. An agent reads text other people wrote, and some of what it reads is
 * private. A planted instruction can ask it to send what it has read to a
 * host the planter runs, in an address or, in a container that runs code,
 * in any request at all. A list of hosts the deployment trusts narrows
 * where that can go. It does not close every way out (a listed host that
 * stores what is sent to it, a search query, DNS), and the docs say so.
 *
 * Matching. An entry names a host and every host under it: "arxiv.org"
 * admits arxiv.org and export.arxiv.org, not notarxiv.org. "gov" admits
 * every host under gov. A leading "*." or "." is the same as none. Case
 * and a trailing dot do not count. An entry may not carry a scheme, a port
 * or a path.
 */
import { loadConfig } from "../config.js";
import { deploymentDefinesLabels, enforcementLastKnown } from "../db/clearance.js";
import { getUsageContext } from "../llm/usage-context.js";

export { STARTER_FETCH_HOSTS, DEFAULT_EVAL_SESSION_HOSTS, DEFAULT_EXPERIMENT_SESSION_HOSTS } from "../egress-lists.js";

/** An entry as it is matched, or null where it is not a host name. */
export function normalizeHostEntry(raw: string): string | null {
  let entry = raw.trim().toLowerCase().replace(/\.$/, "");
  if (entry.startsWith("*.")) entry = entry.slice(2);
  else if (entry.startsWith(".")) entry = entry.slice(1);
  if (!entry || !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(entry)) return null;
  return entry;
}

/** The entries of a list that are not host names, for the settings page and the preflight. */
export function badHostEntries(list: readonly string[]): string[] {
  return list.filter((e) => normalizeHostEntry(e) === null);
}

/** Whether `host` is on `list`: an entry is the host itself or a domain above it. */
export function hostOnList(host: string, list: readonly string[]): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!h) return false;
  for (const raw of list) {
    const entry = normalizeHostEntry(raw);
    if (entry && (h === entry || h.endsWith(`.${entry}`))) return true;
  }
  return false;
}

/** The fetch list as configured: the starter list where none is set. */
export function fetchHosts(): readonly string[] {
  return loadConfig().fetchAllowedHosts;
}

/**
 * Whether agents' fetches are held to the list: where an administrator has
 * set `fetches.allowlist` to "on". Under "auto", the starting value, an
 * agent reads the open web at every label: its work is to find out what is
 * known, and a lookout's is to notice what changed, and most of that is on
 * hosts no list names ahead of time.
 */
export function fetchListInForce(): boolean {
  return loadConfig().fetchAllowlist === "on";
}

/**
 * Whether the container of an eval or experiment session is held to the
 * list (eval-session-executor.ts, experiment-session-executor.ts). "auto"
 * holds it where the session's work is beside private material
 * (label-service.ts, privateMaterialHeld): in a deployment that defines a
 * label of its own besides `public`, and otherwise at a private graph's
 * label. A container runs code its model wrote, over what it was given of
 * the graph, and can send any request at all with nothing read by the tool
 * loop, which is more than an agent's fetch can do. A failure to ask (no
 * database at all) is read as the public graph, as the rule on given
 * addresses reads it (given-addresses.ts): where the database cannot be
 * read, nothing private can have been read from it either.
 */
export async function sessionListInForce(): Promise<boolean> {
  const mode = loadConfig().fetchAllowlist;
  if (mode === "on") return true;
  if (mode === "off") return false;
  if (enforcementLastKnown() === false) return false;
  // A process that knows the deployment defines labels of its own asks nothing.
  if (deploymentDefinesLabels()) return true;
  try {
    const { privateMaterialHeld } = await import("./label-service.js");
    const held = await privateMaterialHeld();
    return held.deployment || held.work;
  } catch {
    return false;
  }
}

/** Whether the list holds for the call in progress: an agent's run, where the list is in force. */
export function fetchListApplies(): boolean {
  return !!getUsageContext().agent && fetchListInForce();
}

/** What an agent reads when a host is refused. */
export function hostNotListedMessage(host: string): string {
  return (
    `Not fetched: ${host} is not on this deployment's list of hosts its agents may fetch from. ` +
    `The list keeps what a run has read from being sent to a host nobody here chose. ` +
    `Look for the same material on a listed host (a DOI, arXiv, PubMed or the publisher's own site often has it), ` +
    `or say in your output that it is on ${host}, so that a person can read it or an administrator can add the host.`
  );
}

export class HostNotListedError extends Error {
  readonly host: string;
  constructor(host: string) {
    super(hostNotListedMessage(host));
    this.name = "HostNotListedError";
    this.host = host;
  }
}

/** Refuse a hop to a host off the list, where the list holds for the call in progress. */
export async function assertHostListed(url: URL): Promise<void> {
  if (!fetchListApplies()) return;
  if (!hostOnList(url.hostname, fetchHosts())) throw new HostNotListedError(url.hostname);
}
