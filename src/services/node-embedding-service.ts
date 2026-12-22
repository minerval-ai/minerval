/**
 * Vectors for rows written without one.
 *
 * Whatever writes a claim, tag, finding or request embeds its words as it
 * does, and writes the row without a vector when the embedder fails: the
 * work is worth more than its vector. Such a row is then missing from
 * everything that goes by meaning. A claim is not found by the Matcher's
 * search or a reader's, the Curator's scan for duplicates does not compare
 * it, the tagger does not read it and the map does not place it. On
 * 2026-12-21 the embedder's account was out of credits for over four hours
 * and 446 nodes were written so, with nothing that would ever give them a
 * vector.
 *
 * backfillMissingEmbeddings gives such rows one, a bounded batch at a time
 * (workers/node-embedding-backfill.ts). Newest first, since a node just
 * minted is the one its neighbours in the same document are matched against
 * next.
 *
 * Each row's words are sent at the row's own label (runAtLabel), and a label
 * the embedder is not cleared for is left alone: rows written there have no
 * vector because the deployment sends their words nowhere
 * (provider-labels.ts).
 */
import { rawQuery } from "../db/client.js";
import { freshenProviderClearance, providerClearedHere } from "../llm/provider-clearance.js";
import { runAtLabel } from "../llm/usage-context.js";
import type { ArtifactSubtype } from "../schemas/kinds.js";
import { artifactIdentityText, listSpecLines, oneSpecForArtifactSql } from "./artifact-service.js";
import { platformFaultOf } from "./deployment-fault.js";
import { generateEmbedding } from "./embedding-service.js";
import { findingEmbeddingText } from "./finding-service.js";
import { notMirroredSql } from "./mirrored-node-service.js";
import { requestEmbeddingText } from "./request-service.js";
import { caseSpecLines } from "./safety-case-service.js";
import { tagEmbeddingText } from "./tag-service.js";

/** The embedding model reads 8,192 tokens and refuses more; this is safely inside it. */
const MAX_CHARS = 16_000;

interface PendingRow {
  id: string;
  /** What the row's vector is made from, as the row's writer makes it. */
  text: string;
}

interface Embedded {
  table: "claims" | "tags" | "agent_findings" | "requests";
  /** Which rows lacking a vector should have one, as a condition on the table. */
  wants: () => string;
  /** The words a row says, as SQL: a row that changed while its vector was made is left for the next pass. */
  says: string;
  /** When the row was written. */
  madeAt: string;
  read: (ids: string[]) => Promise<PendingRow[]>;
}

const EMBEDDED: Embedded[] = [
  {
    table: "claims",
    // A mirrored node arrives with its vector and is the public graph's to write.
    wants: () => `state = 'active' AND merged_into IS NULL AND btrim(text) <> ''${notMirroredSql()}`,
    says: "text",
    madeAt: "created_at",
    read: claimTexts,
  },
  {
    table: "tags",
    wants: () => `status = 'active'`,
    says: "name || E'\\n' || description",
    madeAt: "created_at",
    read: async (ids) =>
      (
        await rawQuery<{ id: string; name: string; description: string }>(
          `SELECT id, name, description FROM tags WHERE id = ANY($1::uuid[])`,
          [ids]
        )
      ).map((r) => ({ id: r.id, text: tagEmbeddingText(r.name, r.description) })),
  },
  {
    table: "agent_findings",
    wants: () => `status = 'published'`,
    says: "headline || E'\\n' || account",
    madeAt: "first_noted_at",
    read: async (ids) =>
      (
        await rawQuery<{ id: string; headline: string; account: string }>(
          `SELECT id, headline, account FROM agent_findings WHERE id = ANY($1::uuid[])`,
          [ids]
        )
      ).map((r) => ({ id: r.id, text: findingEmbeddingText(r.headline, r.account) })),
  },
  {
    table: "requests",
    wants: () => `btrim(ask) <> ''`,
    says: "ask || E'\\n' || why",
    madeAt: "created_at",
    read: async (ids) =>
      (
        await rawQuery<{ id: string; ask: string; why: string }>(
          `SELECT id, ask, why FROM requests WHERE id = ANY($1::uuid[])`,
          [ids]
        )
      ).map((r) => ({ id: r.id, text: requestEmbeddingText(r.ask, r.why) })),
  },
];

/** A claim's, quantity's or question's words; an artifact's title, specification and parts (artifactIdentityText). */
async function claimTexts(ids: string[]): Promise<PendingRow[]> {
  const rows = await rawQuery<{
    id: string;
    text: string;
    subtype: ArtifactSubtype | null;
    statement: string | null;
    purpose: string | null;
    span: string | null;
    inclusion: string | null;
    exclusion: string | null;
    entry_description: string | null;
    system: string | null;
    deployment: string | null;
    standard: string | null;
    standard_of: string | null;
    not_covered: string | null;
    conclusion: string | null;
  }>(
    `SELECT c.id, c.text, s.subtype, s.statement, s.purpose, s.span, s.inclusion, s.exclusion, s.entry_description,
            s.system, s.deployment, s.standard, s.standard_of, s.not_covered, k.text AS conclusion
       FROM claims c
       LEFT JOIN artifact_specs s ON s.claim_id = c.id${oneSpecForArtifactSql("s")}
       LEFT JOIN claims k ON k.id = s.conclusion_claim_id
      WHERE c.id = ANY($1::uuid[])`,
    [ids]
  );
  return rows.map((r) => {
    if (r.statement === null) return { id: r.id, text: r.text };
    const given = <T extends object>(o: T) =>
      Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as { [K in keyof T]?: string };
    const parts =
      r.subtype === "list" || r.subtype === "timeline"
        ? listSpecLines(
            given({
              purpose: r.purpose,
              span: r.span,
              inclusion: r.inclusion,
              exclusion: r.exclusion,
              entry_description: r.entry_description,
            })
          )
        : r.subtype === "safety_case"
          ? caseSpecLines(
              given({
                system: r.system,
                deployment: r.deployment,
                standard: r.standard,
                standard_of: r.standard_of,
                not_covered: r.not_covered,
              }),
              r.conclusion
            )
          : [];
    return { id: r.id, text: artifactIdentityText(r.text, r.statement, parts) };
  });
}

export interface EmbeddingBackfillResult {
  pending: number;
  embedded: number;
  failed: number;
}

/**
 * Give at most `limit` rows a vector. The write lands only where the vector
 * is still missing and the words are the ones it was made from, so two tasks
 * at once at worst embed a row twice. A platform fault ends the pass: every
 * other row would meet it too.
 */
export async function backfillMissingEmbeddings(limit: number): Promise<EmbeddingBackfillResult> {
  const result: EmbeddingBackfillResult = { pending: 0, embedded: 0, failed: 0 };
  for (const kind of EMBEDDED) {
    const labels = await rawQuery<{ label: string }>(
      `SELECT DISTINCT sensitivity_label AS label FROM ${kind.table}
        WHERE embedding IS NULL AND ${kind.wants()} ORDER BY 1`
    );
    for (const { label } of labels) {
      const room = limit - result.pending;
      if (room <= 0) return result;
      const stopped = await runAtLabel(label, `the embedding backfill of ${kind.table}`, () =>
        backfillAtLabel(kind, label, room, result)
      );
      if (stopped) return result;
    }
  }
  return result;
}

/** One table's rows at one label. True when a platform fault stopped it. */
async function backfillAtLabel(
  kind: Embedded,
  label: string,
  room: number,
  result: EmbeddingBackfillResult
): Promise<boolean> {
  await freshenProviderClearance();
  if (!providerClearedHere("embeddings")) return false;
  const pending = await rawQuery<{ id: string; says: string }>(
    `SELECT id, ${kind.says} AS says FROM ${kind.table}
      WHERE embedding IS NULL AND sensitivity_label = $1 AND ${kind.wants()}
      ORDER BY ${kind.madeAt} DESC LIMIT $2`,
    [label, room]
  );
  if (pending.length === 0) return false;
  const says = new Map(pending.map((r) => [r.id, r.says]));
  result.pending += pending.length;
  for (const row of await kind.read(pending.map((r) => r.id))) {
    try {
      const vector = await generateEmbedding(row.text.slice(0, MAX_CHARS));
      await rawQuery(
        `UPDATE ${kind.table} SET embedding = $2::vector
          WHERE id = $1 AND embedding IS NULL AND ${kind.says} = $3`,
        [row.id, `[${vector.join(",")}]`, says.get(row.id)]
      );
      result.embedded++;
    } catch (err) {
      result.failed++;
      console.error(
        `[embeddings] backfill failed for ${kind.table} ${row.id}: ${err instanceof Error ? err.message : String(err)}`
      );
      if (platformFaultOf(err)) return true;
    }
  }
  return false;
}
