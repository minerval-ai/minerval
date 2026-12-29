/**
 * What changed in a view since a reader last looked (docs/events.md,
 * `view.changed`; #1807), for a program that shows it and needs to know when
 * to read it again.
 *
 * What GET /claims/:id/view serves changes when the view's Steward writes
 * the content, replaces the schema or judges the view, and also when a node
 * the content presents is judged again, merged or retired, because each node
 * is filled in as the graph holds it at the moment of reading. All of these
 * are read here from the rows that hold them, so nothing is logged a second
 * time. A row holds the latest of its kind: content written twice between
 * two reads is one entry, the later, which is all there is to read again.
 */
import { rawQuery } from "../db/client.js";
import { DRAWS_ON } from "../schemas/kinds.js";

export const VIEW_CHANGES = {
  schema: "The view has a new schema version. The one before it is still served by its number.",
  content: "The content was written again, under the schema version named.",
  judgment: "The view's Steward judged it: fidelity is how far it can be relied on.",
  node: "A node the content presents was judged again, or was merged, retired or restored (node_id).",
  state: "The view itself was merged, retired or restored.",
} as const;
export type ViewChangeKind = keyof typeof VIEW_CHANGES;

export interface ViewChange {
  id: string;
  at: string;
  change: ViewChangeKind;
  schema_version: number | null;
  revision: number | null;
  fidelity: string | null;
  node_id: string | null;
}

/**
 * Changes to one view after a position, oldest first. An id is the judgment
 * or state change that made the entry, or, for the schema and the content,
 * which are held on one row a version, an id made from the version and the
 * revision, so that it is the same however often it is read.
 */
export async function viewChangesAfter(viewId: string, after: { at: string; id: string }, limit: number): Promise<ViewChange[]> {
  return rawQuery<ViewChange>(
    `WITH named AS (
       SELECT DISTINCT r.child_claim_id AS id FROM claim_relationships r
        WHERE r.parent_claim_id = $1 AND r.relation_type = '${DRAWS_ON}'
     ),
     nodes AS (
       -- A node merged since is served as the one it was merged into.
       SELECT id FROM named
       UNION SELECT c.merged_into FROM claims c JOIN named n ON n.id = c.id WHERE c.merged_into IS NOT NULL
     ),
     judged AS (
       SELECT id, claim_id, assessed_at FROM assessments_in_force WHERE claim_id IN (SELECT id FROM nodes)
       UNION ALL
       SELECT id, claim_id, assessed_at FROM question_assessments_in_force WHERE claim_id IN (SELECT id FROM nodes)
       UNION ALL
       SELECT id, claim_id, assessed_at FROM quantity_estimates_in_force WHERE claim_id IN (SELECT id FROM nodes)
       UNION ALL
       SELECT id, claim_id, assessed_at FROM artifact_assessments_in_force WHERE claim_id IN (SELECT id FROM nodes)
     ),
     ev AS (
       SELECT md5(concat('schema:', v.claim_id, ':', v.version))::uuid AS id, v.created_at AS at, 'schema' AS change,
              v.version AS schema_version, NULL::int AS revision, NULL::text AS fidelity, NULL::uuid AS node_id
         FROM view_versions v WHERE v.claim_id = $1
       UNION ALL
       SELECT md5(concat('content:', v.claim_id, ':', v.version, ':', v.revision))::uuid, v.content_at, 'content',
              v.version, v.revision, NULL, NULL
         FROM view_versions v WHERE v.claim_id = $1 AND v.content_at IS NOT NULL
       UNION ALL
       SELECT a.id, a.assessed_at, 'judgment', NULL, NULL, a.fidelity, NULL
         FROM artifact_assessments_in_force a WHERE a.claim_id = $1
       UNION ALL
       SELECT j.id, j.assessed_at, 'node', NULL, NULL, NULL, j.claim_id FROM judged j
       UNION ALL
       SELECT s.id, s.created_at, CASE WHEN s.claim_id = $1 THEN 'state' ELSE 'node' END, NULL, NULL, NULL,
              CASE WHEN s.claim_id = $1 THEN NULL ELSE s.claim_id END
         FROM claim_state_changes s
        WHERE s.claim_id = $1 OR s.claim_id IN (SELECT id FROM nodes)
           -- One the content names whose link was moved to its survivor.
           OR (s.to_state = 'merged' AND EXISTS (
                 SELECT 1 FROM view_versions v
                  WHERE v.claim_id = $1 AND v.superseded_at IS NULL AND strpos(v.content::text, s.claim_id::text) > 0))
     )
     SELECT DISTINCT ON (ev.at, ev.id) ev.id, to_char(ev.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
            ev.change, ev.schema_version, ev.revision, ev.fidelity, ev.node_id
       FROM ev
      WHERE (ev.at, ev.id) > ($2::timestamptz, $3::uuid)
      ORDER BY ev.at, ev.id LIMIT $4`,
    [viewId, after.at, after.id, limit]
  );
}
