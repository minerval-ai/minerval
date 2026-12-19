-- Private graphs: labels that belong to an account or an organization (#1535).
--
-- Until now every label was the deployment's: its administrators defined
-- each one, said which read which and granted reading at it. A private
-- graph is a set of labels of its own, owned by one account (a person, or
-- an organization). Its administrators are the person or the organization's
-- admins, and the deployment's administrators have no say inside it.
--
--   private_graphs            one row for a graph: its owner, the key its
--                             labels' names begin with, and its base label.
--   labels.graph_id           the graph a label belongs to, or null for the
--                             deployment's own; local_name is what the
--                             graph's people call it. The name rows carry
--                             is the graph's key and a number, and says
--                             nothing to anyone who is shown it.
--   administrative_events.graph_id
--                             the graph an event is in, so that the
--                             deployment's log does not show it.
--   permission_grants         a grant a graph's administrator made says so
--                             (granted_via 'graph_administrator').
--
-- Three triggers hold what the services also check, for the owner's
-- connection too: a graph's label is named after its graph and stays in it;
-- a label reads labels of its own graph (a graph's label also reads what
-- every account here reads, and a graph's base label reads no other label
-- of the graph, since every member of it reads the base label); a boundary
-- runs between two labels of one graph or from a graph's label to the
-- deployment's base label.
--
-- The enforcement step is replaced, unchanged but for its wall list, which
-- now names private_graphs: a cleared connection reads it and does not
-- write it.
--
-- What it locks: one new, empty table, three nullable columns added, two
-- checks replaced on permission_grants (a scan of a small table), three
-- triggers and the function.
CREATE TABLE "private_graphs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"key" text NOT NULL,
	"base_label" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_private_graphs_key" CHECK ("private_graphs"."key" ~ '^g[0-9a-f]{10}$')
);
--> statement-breakpoint
ALTER TABLE "permission_grants" DROP CONSTRAINT "ck_permission_grants_granted_via";--> statement-breakpoint
ALTER TABLE "permission_grants" DROP CONSTRAINT "ck_permission_grants_granted_by";--> statement-breakpoint
ALTER TABLE "administrative_events" ADD COLUMN "graph_id" uuid;--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "graph_id" uuid;--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "local_name" text;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD CONSTRAINT "private_graphs_owner_id_contributors_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD CONSTRAINT "private_graphs_base_label_labels_name_fk" FOREIGN KEY ("base_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD CONSTRAINT "private_graphs_created_by_contributors_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_private_graphs_owner" ON "private_graphs" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_private_graphs_key" ON "private_graphs" USING btree ("key");--> statement-breakpoint
ALTER TABLE "administrative_events" ADD CONSTRAINT "administrative_events_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_administrative_events_graph" ON "administrative_events" USING btree ("graph_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_labels_graph_local_name" ON "labels" USING btree ("graph_id","local_name") WHERE "labels"."graph_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_labels_graph" ON "labels" USING btree ("graph_id");--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "ck_labels_graph_local_name" CHECK (("labels"."graph_id" IS NULL) = ("labels"."local_name" IS NULL));--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "ck_labels_graph_no_layer" CHECK ("labels"."graph_id" IS NULL OR "labels"."layer" IS NULL);--> statement-breakpoint
ALTER TABLE "permission_grants" ADD CONSTRAINT "ck_permission_grants_granted_via" CHECK ("permission_grants"."granted_via" IN ('administrator', 'first_administrator', 'operator', 'graph_administrator'));--> statement-breakpoint
ALTER TABLE "permission_grants" ADD CONSTRAINT "ck_permission_grants_granted_by" CHECK (("permission_grants"."granted_by" IS NOT NULL) = ("permission_grants"."granted_via" IN ('administrator', 'graph_administrator')));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION minerval_label_graph_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  graph_key text;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.graph_id IS DISTINCT FROM OLD.graph_id OR NEW.local_name IS DISTINCT FROM OLD.local_name) THEN
    RAISE EXCEPTION 'a label stays in the graph it was defined in, under the name it was given there'
      USING ERRCODE = 'MVL20';
  END IF;
  IF NEW.graph_id IS NOT NULL THEN
    SELECT g.key INTO graph_key FROM public.private_graphs g WHERE g.id = NEW.graph_id;
    IF NEW.name !~ ('^' || graph_key || '-[0-9a-f]{1,8}$') THEN
      RAISE EXCEPTION 'a label of a private graph is named by the graph''s key and a number: "%" does not begin "%-"', NEW.name, graph_key
        USING ERRCODE = 'MVL20';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER labels_graph_guard
  BEFORE INSERT OR UPDATE ON labels
  FOR EACH ROW EXECUTE FUNCTION minerval_label_graph_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION minerval_label_reads_graph_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  label_graph uuid;
  reads_graph uuid;
BEGIN
  SELECT l.graph_id INTO label_graph FROM public.labels l WHERE l.name = NEW.label;
  SELECT l.graph_id INTO reads_graph FROM public.labels l WHERE l.name = NEW.reads;
  IF label_graph IS NOT DISTINCT FROM reads_graph THEN
    IF label_graph IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.private_graphs g WHERE g.id = label_graph AND g.base_label = NEW.label) THEN
      RAISE EXCEPTION 'the base label of a private graph reads no other label of the graph: what it read, every member of the graph would read'
        USING ERRCODE = 'MVL21';
    END IF;
    RETURN NEW;
  END IF;
  IF label_graph IS NOT NULL AND reads_graph IS NULL
     AND (NEW.reads = ANY (public.minerval_open_labels()) OR NEW.reads = public.minerval_base_label()) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a label reads labels of its own graph: "%" and "%" are not in one graph', NEW.label, NEW.reads
    USING ERRCODE = 'MVL21',
          HINT = 'A label of a private graph reads labels of that graph and what every account here reads. A label of the deployment reads labels of the deployment.';
END
$$;
--> statement-breakpoint
CREATE TRIGGER label_reads_graph_guard
  BEFORE INSERT OR UPDATE ON label_reads
  FOR EACH ROW EXECUTE FUNCTION minerval_label_reads_graph_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION minerval_boundary_graph_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  from_graph uuid;
  to_graph uuid;
BEGIN
  IF NEW.side <> 'page' THEN
    RETURN NEW;
  END IF;
  SELECT l.graph_id INTO from_graph FROM public.labels l WHERE l.name = NEW.from_label;
  IF NEW.to_label IS NULL THEN
    IF from_graph IS NOT NULL THEN
      RAISE EXCEPTION 'nothing goes from a private graph''s label straight outside the deployment'
        USING ERRCODE = 'MVL22',
              HINT = 'A private graph''s boundaries are between its own labels and to the deployment''s base label.';
    END IF;
    RETURN NEW;
  END IF;
  SELECT l.graph_id INTO to_graph FROM public.labels l WHERE l.name = NEW.to_label;
  IF from_graph IS NOT DISTINCT FROM to_graph
     OR (from_graph IS NOT NULL AND to_graph IS NULL AND NEW.to_label = public.minerval_base_label()) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'there is no boundary between "%" and "%": they are not in one graph', NEW.from_label, NEW.to_label
    USING ERRCODE = 'MVL22',
          HINT = 'A boundary runs between two labels of one graph, or from a private graph''s label to the deployment''s base label.';
END
$$;
--> statement-breakpoint
CREATE TRIGGER redaction_policies_graph_guard
  BEFORE INSERT ON redaction_policies
  FOR EACH ROW EXECUTE FUNCTION minerval_boundary_graph_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION minerval_enforcement_sync(want boolean DEFAULT NULL) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  enforce boolean;
  t record;
  clearance_test constant text :=
    'sensitivity_label = ANY ((SELECT public.minerval_clearance())::text[])';
  sql_test constant text :=
    'sensitivity_label = ANY ((SELECT public.minerval_sql_clearance())::text[])';
  -- What a clearance is made of, and what says who a request is (a key or
  -- a token is as good as the account it names): read by a cleared
  -- connection, written by the owner alone.
  -- The indexes that say a node has one current judgment: table, index and
  -- the node's column. One for each node holds where there is one label and
  -- gives the planner what it has always had there. Where there are more,
  -- it is one for each node and label, in an index of its own name.
  one_per_node constant text[] := ARRAY[
    'assessments', 'idx_assessments_current', 'claim_id',
    'argument_evaluations', 'idx_argument_evaluations_current', 'argument_id',
    'quantity_estimates', 'idx_quantity_estimates_current', 'claim_id',
    'question_assessments', 'idx_question_assessments_current', 'claim_id',
    'artifact_assessments', 'idx_artifact_assessments_current', 'claim_id'];
  n int;
  wall constant text[] := ARRAY['labels', 'label_reads', 'private_graphs', 'permission_grants', 'account_groups', 'account_email_domains', 'sign_in_identities',
                                'api_keys', 'oauth_tokens', 'oauth_clients', 'oauth_authorization_requests',
                                'provider_clearances'];
  -- The administrators' log: read and added to, never changed.
  append_only constant text[] := ARRAY['administrative_events'];
  -- The owner's alone: no cleared connection, no SQL view reads them. The
  -- deployment's private key for its connection to the public graph, the
  -- settings its administrators set in the app (sealed keys among them), the
  -- hash of the code that makes the first administrator, the key the
  -- deployment made to sign what it releases outside, and the secret its
  -- nodes' refs outside are made from.
  owner_only constant text[] := ARRAY['public_graph_connection', 'deployment_settings',
                                      'first_administrator_codes', 'publish_signing_key',
                                      'outside_ref_salt'];
BEGIN
  -- One at a time: several API tasks start together, and each runs this.
  PERFORM pg_advisory_xact_lock(hashtext('minerval:enforcement'));

  enforce := EXISTS (SELECT 1 FROM public.labels WHERE name <> 'public')
          OR want IS TRUE
          OR (want IS NULL AND public.minerval_enforcement_on());

  IF NOT enforce THEN
    FOR t IN
      SELECT c.relname, c.relrowsecurity,
             EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_clearance') AS has_clearance,
             EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_sql_read') AS has_sql,
             EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_own_insert') AS has_own,
             EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'judgment_label_guard') AS has_guard,
             EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'unseen_collision_guard') AS has_collision_guard,
             EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'label_fixed_guard') AS has_fixed_guard,
             EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'own_label_guard') AS has_own_guard
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attname = 'sensitivity_label' AND NOT a.attisdropped)
       ORDER BY c.relname
    LOOP
      IF t.has_clearance THEN
        EXECUTE format('DROP POLICY label_clearance ON public.%I', t.relname);
      END IF;
      IF t.has_sql THEN
        EXECUTE format('DROP POLICY label_sql_read ON public.%I', t.relname);
      END IF;
      IF t.has_own THEN
        EXECUTE format('DROP POLICY label_own_insert ON public.%I', t.relname);
      END IF;
      IF t.has_guard THEN
        EXECUTE format('DROP TRIGGER judgment_label_guard ON public.%I', t.relname);
      END IF;
      IF t.has_collision_guard THEN
        EXECUTE format('DROP TRIGGER unseen_collision_guard ON public.%I', t.relname);
      END IF;
      IF t.has_fixed_guard THEN
        EXECUTE format('DROP TRIGGER label_fixed_guard ON public.%I', t.relname);
      END IF;
      IF t.has_own_guard THEN
        EXECUTE format('DROP TRIGGER own_label_guard ON public.%I', t.relname);
      END IF;
      IF t.relrowsecurity THEN
        EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t.relname);
        RETURN NEXT format('- %s: row-level security off', t.relname);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g
                WHERE g.tgrelid = 'public.contributors'::pg_catalog.regclass AND g.tgname = 'identity_fixed_guard') THEN
      DROP TRIGGER identity_fixed_guard ON public.contributors;
    END IF;
    -- One label, one version of each judgment: a node has one current row
    -- again, and the index that says so is put back in place of the one
    -- that allowed a row for each label.
    FOR n IN 1..cardinality(one_per_node) BY 3 LOOP
      IF to_regclass(format('public.%I', one_per_node[n + 1])) IS NULL THEN
        EXECUTE format('CREATE UNIQUE INDEX %I ON public.%I USING btree (%I) WHERE is_current = true',
                       one_per_node[n + 1], one_per_node[n], one_per_node[n + 2]);
        RETURN NEXT format('- %s: one current judgment for each node again', one_per_node[n]);
      END IF;
      IF to_regclass(format('public.%I', one_per_node[n + 1] || '_at_label')) IS NOT NULL THEN
        EXECUTE format('DROP INDEX public.%I', one_per_node[n + 1] || '_at_label');
      END IF;
    END LOOP;
    -- And the views' test is the constant true again, folded into every
    -- query that reads them.
    IF (SELECT p.prosrc FROM pg_catalog.pg_proc p
         WHERE p.oid = 'public.minerval_version_gone_by(text, uuid, text)'::pg_catalog.regprocedure) !~ '^\s*SELECT true\s*$' THEN
      CREATE OR REPLACE FUNCTION public.minerval_version_gone_by(judgments text, node uuid, version_label text) RETURNS boolean
        LANGUAGE sql STABLE AS 'SELECT true';
      CREATE OR REPLACE FUNCTION public.minerval_version_in_force(judgments text, node uuid, version_label text) RETURNS boolean
        LANGUAGE sql STABLE AS 'SELECT true';
      RETURN NEXT '- versions in force: one label, so every current version is in force';
    END IF;
    RETURN;
  END IF;

  -- More than one label: a node may carry a current judgment at each, so
  -- the index is one for each node and label, and the one that allowed one
  -- for each node goes. This is done before the tables are covered below,
  -- so that the guard against unseen collisions is built on the index that
  -- is there.
  FOR n IN 1..cardinality(one_per_node) BY 3 LOOP
    IF to_regclass(format('public.%I', one_per_node[n + 1] || '_at_label')) IS NULL THEN
      EXECUTE format('CREATE UNIQUE INDEX %I ON public.%I USING btree (%I, sensitivity_label) WHERE is_current = true',
                     one_per_node[n + 1] || '_at_label', one_per_node[n], one_per_node[n + 2]);
      RETURN NEXT format('+ %s: one current judgment for each node and label', one_per_node[n]);
    END IF;
    IF to_regclass(format('public.%I', one_per_node[n + 1])) IS NOT NULL THEN
      EXECUTE format('DROP INDEX public.%I', one_per_node[n + 1]);
    END IF;
  END LOOP;

  -- Which current versions of a judgment are in force depends on who is
  -- reading (minerval_version_standing).
  IF (SELECT p.prosrc FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.minerval_version_gone_by(text, uuid, text)'::pg_catalog.regprocedure) !~ 'minerval_version_standing' THEN
    CREATE OR REPLACE FUNCTION public.minerval_version_gone_by(judgments text, node uuid, version_label text) RETURNS boolean
      LANGUAGE sql STABLE AS 'SELECT public.minerval_version_standing($1, $2, $3) = 2';
    CREATE OR REPLACE FUNCTION public.minerval_version_in_force(judgments text, node uuid, version_label text) RETURNS boolean
      LANGUAGE sql STABLE AS 'SELECT public.minerval_version_standing($1, $2, $3) >= 1';
    RETURN NEXT '+ versions in force: read by each connection''s clearance';
  END IF;

  IF NOT has_schema_privilege('minerval_cleared', 'public', 'USAGE') THEN
    GRANT USAGE ON SCHEMA public TO minerval_cleared;
  END IF;
  IF NOT has_schema_privilege('minerval_sql_views', 'public', 'USAGE') THEN
    GRANT USAGE ON SCHEMA public TO minerval_sql_views;
  END IF;
  IF NOT has_schema_privilege('minerval_cleared', 'minerval_readable', 'USAGE') THEN
    GRANT USAGE ON SCHEMA minerval_readable TO minerval_cleared;
  END IF;
  IF NOT has_schema_privilege('minerval_cleared', 'minerval_whole', 'USAGE') THEN
    GRANT USAGE ON SCHEMA minerval_whole TO minerval_cleared;
  END IF;

  -- Tables: cover, then grant.
  FOR t IN
    SELECT c.oid, c.relname, c.relrowsecurity,
           EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'sensitivity_label' AND NOT a.attisdropped) AS labelled,
           EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_clearance') AS has_clearance,
           EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_sql_read') AS has_sql,
           EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'label_own_insert') AS has_own,
           EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'judgment_label_guard') AS has_guard,
           EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'label_fixed_guard') AS has_fixed_guard,
           EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'own_label_guard') AS has_own_guard,
           -- The node a judgment is of: the first column of the unique index
           -- over the current rows, which is one for each node and label.
           -- Null on a table that holds no judgments.
           (SELECT a.attname::text
              FROM pg_catalog.pg_index i
              JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
             WHERE i.indrelid = c.oid AND i.indisunique AND i.indnatts = 2 AND i.indpred IS NOT NULL
               AND pg_get_expr(i.indpred, i.indrelid) LIKE '%is_current%'
               AND (SELECT l.attname FROM pg_catalog.pg_attribute l
                     WHERE l.attrelid = i.indrelid AND l.attnum = i.indkey[1]) = 'sensitivity_label'
             ORDER BY i.indexrelid
             LIMIT 1) AS judged_node,
           -- The unique indexes a collision could happen on, as the guard
           -- takes them: columns, then predicate, for each. Indexes over
           -- expressions and a lone id are left out.
           (SELECT array_agg(part ORDER BY ix.relname, ord)
              FROM pg_catalog.pg_index i
              JOIN pg_catalog.pg_class ix ON ix.oid = i.indexrelid
              CROSS JOIN LATERAL (
                VALUES (1, (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
                              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                              JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                             WHERE k.ord <= i.indnkeyatts)),
                       (2, COALESCE(pg_get_expr(i.indpred, i.indrelid), ''))
              ) AS parts(ord, part)
             WHERE i.indrelid = c.oid AND i.indisunique AND i.indisvalid
               AND NOT (0 = ANY (i.indkey::int2[]))
               AND NOT (i.indnkeyatts = 1 AND i.indpred IS NULL
                        AND (SELECT a.attname FROM pg_catalog.pg_attribute a
                              WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) = 'id')
           ) AS collision_keys,
           (SELECT array_remove(string_to_array(encode(g.tgargs, 'escape'), '\000'), NULL)
              FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'unseen_collision_guard') AS guarded_keys
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
     ORDER BY c.relname
  LOOP
    IF t.labelled THEN
      IF NOT t.relrowsecurity THEN
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
        RETURN NEXT format('+ %s: row-level security on', t.relname);
      END IF;
      IF NOT t.has_clearance THEN
        EXECUTE format(
          'CREATE POLICY label_clearance ON public.%I AS PERMISSIVE FOR ALL TO minerval_cleared USING (%s) WITH CHECK (%s)',
          t.relname, clearance_test, clearance_test);
      END IF;
      IF NOT t.has_sql THEN
        EXECUTE format(
          'CREATE POLICY label_sql_read ON public.%I AS PERMISSIVE FOR SELECT TO minerval_sql_views USING (%s)',
          t.relname, sql_test);
      END IF;
      IF NOT t.has_own THEN
        EXECUTE format(
          'CREATE POLICY label_own_insert ON public.%I AS RESTRICTIVE FOR INSERT TO minerval_cleared '
          'WITH CHECK (sensitivity_label = public.minerval_write_label())',
          t.relname);
      END IF;
      IF NOT t.has_fixed_guard THEN
        EXECUTE format(
          'CREATE TRIGGER label_fixed_guard BEFORE UPDATE OF sensitivity_label ON public.%I '
          'FOR EACH ROW WHEN (OLD.sensitivity_label IS DISTINCT FROM NEW.sensitivity_label) '
          'EXECUTE FUNCTION public.minerval_label_fixed_guard()',
          t.relname);
      END IF;
      IF NOT t.has_own_guard THEN
        EXECUTE format(
          'CREATE TRIGGER own_label_guard BEFORE UPDATE OR DELETE ON public.%I '
          'FOR EACH ROW EXECUTE FUNCTION public.minerval_own_label_guard()',
          t.relname);
      END IF;
      IF t.judged_node IS NOT NULL AND NOT t.has_guard THEN
        EXECUTE format(
          'CREATE TRIGGER judgment_label_guard BEFORE INSERT OR UPDATE OF is_current ON public.%I '
          'FOR EACH ROW EXECUTE FUNCTION public.minerval_judgment_label_guard(%L)',
          t.relname, t.judged_node);
      END IF;
      -- The trigger's arguments end with an empty one in the catalog's form.
      IF t.collision_keys IS DISTINCT FROM t.guarded_keys[1:cardinality(t.guarded_keys) - 1] THEN
        IF t.guarded_keys IS NOT NULL THEN
          EXECUTE format('DROP TRIGGER unseen_collision_guard ON public.%I', t.relname);
        END IF;
        IF t.collision_keys IS NOT NULL THEN
          EXECUTE format(
            'CREATE TRIGGER unseen_collision_guard BEFORE INSERT ON public.%I '
            'FOR EACH ROW EXECUTE FUNCTION public.minerval_unseen_collision_guard(%s)',
            t.relname,
            (SELECT string_agg(quote_literal(k), ', ' ORDER BY ord) FROM unnest(t.collision_keys) WITH ORDINALITY AS u(k, ord)));
        END IF;
      END IF;
    END IF;
    IF t.relname = ANY (owner_only) THEN
      IF has_table_privilege('minerval_cleared', t.oid, 'SELECT')
         OR has_table_privilege('minerval_cleared', t.oid, 'INSERT')
         OR has_table_privilege('minerval_cleared', t.oid, 'UPDATE')
         OR has_table_privilege('minerval_cleared', t.oid, 'DELETE') THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM minerval_cleared', t.relname);
        RETURN NEXT format('+ %s: the owner''s alone', t.relname);
      END IF;
      IF has_table_privilege('minerval_sql_views', t.oid, 'SELECT') THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM minerval_sql_views', t.relname);
      END IF;
      CONTINUE;
    END IF;
    IF t.relname = ANY (wall) OR t.relname = ANY (append_only) THEN
      IF NOT has_table_privilege('minerval_cleared', t.oid, 'SELECT') THEN
        EXECUTE format('GRANT SELECT ON public.%I TO minerval_cleared', t.relname);
        RETURN NEXT format('+ %s: minerval_cleared may read it', t.relname);
      END IF;
      IF t.relname = ANY (append_only) AND NOT has_table_privilege('minerval_cleared', t.oid, 'INSERT') THEN
        EXECUTE format('GRANT INSERT ON public.%I TO minerval_cleared', t.relname);
      END IF;
      IF has_table_privilege('minerval_cleared', t.oid, 'UPDATE')
         OR has_table_privilege('minerval_cleared', t.oid, 'DELETE')
         OR has_table_privilege('minerval_cleared', t.oid, 'TRUNCATE')
         OR (t.relname = ANY (wall) AND has_table_privilege('minerval_cleared', t.oid, 'INSERT')) THEN
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM minerval_cleared', t.relname);
        IF t.relname = ANY (append_only) THEN
          EXECUTE format('GRANT INSERT ON public.%I TO minerval_cleared', t.relname);
        END IF;
        RETURN NEXT format('+ %s: minerval_cleared may no longer change it', t.relname);
      END IF;
    ELSIF NOT (has_table_privilege('minerval_cleared', t.oid, 'SELECT')
            AND has_table_privilege('minerval_cleared', t.oid, 'INSERT')
            AND has_table_privilege('minerval_cleared', t.oid, 'UPDATE')
            AND has_table_privilege('minerval_cleared', t.oid, 'DELETE')) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO minerval_cleared', t.relname);
      RETURN NEXT format('+ %s: granted to minerval_cleared', t.relname);
    END IF;
    IF NOT has_table_privilege('minerval_sql_views', t.oid, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON public.%I TO minerval_sql_views', t.relname);
    END IF;
  END LOOP;

  -- The column that says which sign-in an account is.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g
                  WHERE g.tgrelid = 'public.contributors'::pg_catalog.regclass AND g.tgname = 'identity_fixed_guard') THEN
    CREATE TRIGGER identity_fixed_guard BEFORE UPDATE OF external_id ON public.contributors
      FOR EACH ROW WHEN (OLD.external_id IS DISTINCT FROM NEW.external_id)
      EXECUTE FUNCTION public.minerval_identity_fixed_guard();
  END IF;

  -- Sequences the tables draw from.
  FOR t IN
    SELECT c.oid, c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S'
     ORDER BY c.relname
  LOOP
    IF NOT has_sequence_privilege('minerval_cleared', t.oid, 'USAGE') THEN
      EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO minerval_cleared', t.relname);
    END IF;
  END LOOP;

  -- Views in public read their tables with their caller's rights.
  FOR t IN
    SELECT c.oid, c.relname,
           COALESCE((SELECT option_value = 'true' FROM pg_catalog.pg_options_to_table(c.reloptions)
                      WHERE option_name = 'security_invoker'), false) AS invoker
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'v'
     ORDER BY c.relname
  LOOP
    IF NOT t.invoker THEN
      EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', t.relname);
      RETURN NEXT format('+ view %s: reads with its caller''s rights', t.relname);
    END IF;
    IF NOT has_table_privilege('minerval_cleared', t.oid, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON public.%I TO minerval_cleared', t.relname);
    END IF;
    IF NOT has_table_privilege('minerval_sql_views', t.oid, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON public.%I TO minerval_sql_views', t.relname);
    END IF;
  END LOOP;

  -- The views that apply the clearance themselves.
  FOR t IN
    SELECT c.oid, c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'minerval_readable' AND c.relkind = 'v'
     ORDER BY c.relname
  LOOP
    IF NOT has_table_privilege('minerval_cleared', t.oid, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON minerval_readable.%I TO minerval_cleared', t.relname);
    END IF;
  END LOOP;

  -- The views that show the ledger's money whole, to read and to settle through.
  FOR t IN
    SELECT c.oid, c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'minerval_whole' AND c.relkind = 'v'
     ORDER BY c.relname
  LOOP
    IF NOT has_table_privilege('minerval_cleared', t.oid, 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON minerval_whole.%I TO minerval_cleared', t.relname);
    END IF;
    -- Never the whole row: only the columns that settling money writes.
    IF has_table_privilege('minerval_cleared', t.oid, 'UPDATE')
       OR has_table_privilege('minerval_cleared', t.oid, 'INSERT')
       OR has_table_privilege('minerval_cleared', t.oid, 'TRUNCATE')
       OR (has_table_privilege('minerval_cleared', t.oid, 'DELETE') AND t.relname <> 'regrant_money') THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON minerval_whole.%I FROM minerval_cleared', t.relname);
      RETURN NEXT format('+ minerval_whole.%s: minerval_cleared may change its money columns only', t.relname);
    END IF;
    IF t.relname = 'allocation_money'
       AND NOT (has_column_privilege('minerval_cleared', t.oid, 'amount_micro_usd', 'UPDATE')
                AND has_column_privilege('minerval_cleared', t.oid, 'spent_micro_usd', 'UPDATE')
                AND has_column_privilege('minerval_cleared', t.oid, 'released_at', 'UPDATE')) THEN
      GRANT UPDATE (amount_micro_usd, spent_micro_usd, released_at) ON minerval_whole.allocation_money TO minerval_cleared;
    END IF;
    IF t.relname = 'regrant_money' THEN
      IF NOT (has_column_privilege('minerval_cleared', t.oid, 'amount_micro_usd', 'UPDATE')
              AND has_column_privilege('minerval_cleared', t.oid, 'refunded_micro_usd', 'UPDATE')) THEN
        GRANT UPDATE (amount_micro_usd, refunded_micro_usd) ON minerval_whole.regrant_money TO minerval_cleared;
      END IF;
      IF NOT has_table_privilege('minerval_cleared', t.oid, 'DELETE') THEN
        GRANT DELETE ON minerval_whole.regrant_money TO minerval_cleared;
      END IF;
    END IF;
  END LOOP;

  -- Temporary tables: the database owner's alone. Where this function's
  -- owner does not own the database the revoke does nothing but warn, and
  -- the enforcement check at startup reports it.
  IF has_database_privilege('public', current_database(), 'TEMPORARY') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
    IF NOT has_database_privilege('public', current_database(), 'TEMPORARY') THEN
      RETURN NEXT '+ temporary tables: no longer anyone''s to make but the database owner''s';
    END IF;
  END IF;

  -- Read-only SQL: the views it reads are owned by a role the policies bind.
  FOR t IN
    SELECT c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public_read' AND c.relkind = 'v'
       AND c.relowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'minerval_sql_views')
     ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER VIEW public_read.%I OWNER TO minerval_sql_views', t.relname);
    RETURN NEXT format('+ public_read.%s: owned by minerval_sql_views', t.relname);
  END LOOP;
  RETURN;
END
$$;
