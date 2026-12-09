/**
 * A node's ref outside (docs/published-pages.md, "The node's ref").
 *
 * Every package of a node's page carries the publisher's own reference for
 * the node (`node.ref`), and a page that cites a node the public graph does
 * not hold cites it by the same ref (#1334). The ref is made from the node's
 * id here and a secret the deployment makes once and keeps:
 *
 *   ref = hex SHA-256 of "minerval-outside-node/2\n" + salt + "\n" + node id
 *
 * The salt is what keeps the deployment's own id for the node from being
 * read off the ref, or tested against it by anyone who guesses an id. It is
 * not the signing key and does not change with it, so a node keeps its ref
 * under a new key; and it exists before any key does, since a page's parts
 * are fingerprinted with the refs they cite when the page is recorded,
 * before anyone registers a key. It is made the first time it is needed and
 * never replaced: a new salt would give every node a new ref. Nobody reads
 * it: the table is the owner's alone, and no route, view or tool returns it.
 *
 * The format before it made the ref from the signing key
 * ("minerval-outside-node/1", nodeRefUnderKey), so a new key gave every node
 * a new one. A package signed then carries that ref and keeps it.
 */
import { createHash, randomBytes } from "node:crypto";
import { withSystemClearance } from "../db/clearance.js";
import { rawQuery } from "../db/client.js";

const REASON =
  "The secret a node's ref outside is made from is the owner's alone; it is made once, the first time a page is recorded for outside or a node is named there, and read to make refs.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

let salt: string | null = null;

/** The deployment's salt for refs outside, made here first where there is none. Two first callers make one between them. */
export async function outsideRefSalt(): Promise<string> {
  if (salt) return salt;
  const read = async () => (await asOwner(() => rawQuery<{ salt: string }>(`SELECT salt FROM outside_ref_salt WHERE id = 'this'`)))[0]?.salt ?? null;
  let found = await read();
  if (!found) {
    await asOwner(() =>
      rawQuery(`INSERT INTO outside_ref_salt (id, salt) VALUES ('this', $1) ON CONFLICT (id) DO NOTHING`, [randomBytes(32).toString("hex")])
    );
    found = await read();
  }
  // Once made it never changes, so this process keeps it.
  salt = found!;
  return salt;
}

/** The ref of a node outside under a given salt. */
export function nodeRefWith(saltHex: string, nodeId: string): string {
  return sha256(`minerval-outside-node/2\n${saltHex}\n${nodeId}`);
}

/** The ref outside of a node of this deployment's graph. */
export async function nodeRef(nodeId: string): Promise<string> {
  return nodeRefWith(await outsideRefSalt(), nodeId);
}

/** The refs outside of several nodes, in order. */
export async function nodeRefs(nodeIds: readonly string[]): Promise<string[]> {
  if (nodeIds.length === 0) return [];
  const s = await outsideRefSalt();
  return nodeIds.map((id) => nodeRefWith(s, id));
}

/** The ref a package in the format before carried (minerval-published-page/3): made from the key, so it changed with the key. */
export function nodeRefUnderKey(keyId: string, nodeId: string): string {
  return sha256(`minerval-outside-node/1\n${keyId}\n${nodeId}`);
}

/** For tests: forget the salt this process read. */
export function forgetOutsideRefSalt(): void {
  salt = null;
}
