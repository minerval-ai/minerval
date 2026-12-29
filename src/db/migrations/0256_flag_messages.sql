-- A message that carries a flag names it in sender_ref (inbox-service.ts,
-- flagWaitsSql), so whether the flag waits, and what its Steward answered,
-- are read from the message.
CREATE INDEX "idx_node_messages_sender_ref" ON "node_messages" USING btree ("sender_ref") WHERE sender_ref IS NOT NULL;--> statement-breakpoint
-- Messages sent before this: each held its flag's rationale word for word
-- and was written just before the flag was. Where the same words were
-- flagged on a node more than once, the flag nearest in time is the one.
UPDATE "node_messages" m SET "sender_ref" = matched.flag_id::text
  FROM (SELECT DISTINCT ON (n.id) n.id AS message_id, f.id AS flag_id
          FROM node_messages n
          JOIN (SELECT id, 'consistency_flag' AS trigger, primary_claim_id AS node_id, rationale, sensitivity_label, created_at
                  FROM consistency_flags
                UNION ALL
                SELECT id, 'lookout_flag', claim_id, rationale, sensitivity_label, created_at
                  FROM lookout_flags WHERE kind = 'reassess') f
            ON f.trigger = n.trigger AND f.node_id = n.node_id AND f.sensitivity_label = n.sensitivity_label
           AND strpos(n.body, f.rationale) > 0
         WHERE n.sender_ref IS NULL AND n.trigger IN ('consistency_flag', 'lookout_flag')
         ORDER BY n.id, abs(extract(epoch FROM f.created_at - n.created_at))) matched
 WHERE m.id = matched.message_id;
