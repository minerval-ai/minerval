/**
 * The key a deployment signs what it releases outside with
 * (docs/published-pages.md, "The key").
 *
 * Where the machine sets PUBLISH_SIGNING_KEY, that key is the one, and
 * nothing here is read. Where it does not, the deployment makes its own the
 * first time an administrator registers it as a publisher on the public
 * graph (outward-acts-service.ts, registerPublisherOutside), and keeps it in
 * publish_signing_key, as it keeps the key of its connection to the public
 * graph (public-graph-connection.ts). Nobody chooses it and nobody reads it:
 * the table is the owner's alone, no route, view or tool returns the
 * private half, and nothing in the app replaces or removes it, since a new
 * key starts the record of every page already published again.
 */
import { withSystemClearance } from "../db/clearance.js";
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import { generateSigningKey } from "./mirror-batch.js";

const REASON =
  "The deployment's own signing key is the owner's alone; it is made once when an administrator registers the deployment as a publisher, and read to sign what is released outside.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** Where the key the deployment signs with comes from. */
export type SigningKeySource = "machine" | "made_here";

export interface StoredSigningKey {
  pem: string;
  source: SigningKeySource;
  /** When the deployment made it; null for the machine's. */
  madeAt: Date | null;
}

let made: { pem: string; madeAt: Date } | null = null;

/** The key made here, as this process last read it; read again until one exists. */
async function madeKey(): Promise<{ pem: string; madeAt: Date } | null> {
  if (made) return made;
  const [row] = await asOwner(() =>
    rawQuery<{ private_key_pem: string; made_at: Date }>(`SELECT private_key_pem, made_at FROM publish_signing_key WHERE id = 'this'`)
  );
  // Once made it never changes, so this process keeps it.
  if (row) made = { pem: row.private_key_pem, madeAt: row.made_at };
  return made;
}

/** The key the deployment signs with: the machine's where it sets one, else the one made here, else none. */
export async function storedSigningKey(): Promise<StoredSigningKey | null> {
  const machine = loadConfig().publishSigningKey?.trim();
  if (machine) return { pem: machine, source: "machine", madeAt: null };
  const here = await madeKey();
  return here ? { pem: here.pem, source: "made_here", madeAt: here.madeAt } : null;
}

/**
 * The key the deployment signs with, made here first where there is none.
 * Two administrators registering at once make one key between them: the
 * first insert stands, and both sign with it.
 */
export async function signingKeyMadeIfNone(madeBy: string | null): Promise<StoredSigningKey> {
  const now = await storedSigningKey();
  if (now) return now;
  const fresh = generateSigningKey();
  await asOwner(() =>
    rawQuery(
      `INSERT INTO publish_signing_key (id, private_key_pem, key_id, made_by) VALUES ('this', $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [fresh.privateKeyPem, fresh.keyId, madeBy]
    )
  );
  made = null;
  return (await storedSigningKey())!;
}

/**
 * The keys the deployment signed with before the one it signs with now, that
 * it still holds: the key the machine set before (PUBLISH_SIGNING_KEY_PREVIOUS),
 * and the key the deployment made for itself, where the machine now sets
 * another. Each can sign that the key now continues its record
 * (outbound-service.ts, signedRegistration).
 */
export async function previousSigningKeys(): Promise<string[]> {
  const config = loadConfig();
  const machine = config.publishSigningKey?.trim();
  const out: string[] = [];
  const before = config.publishSigningKeyPrevious?.trim();
  if (before && before !== machine) out.push(before);
  if (machine) {
    const here = await madeKey();
    if (here && here.pem.trim() !== machine) out.push(here.pem);
  }
  return out;
}

/** For tests: forget the key this process read. */
export function forgetMadeSigningKey(): void {
  made = null;
}
