/**
 * A migration that changes rows of a table the mirror guard holds stands the
 * guard aside for its own transaction.
 *
 * On a deployment that keeps a mirror of the public graph, every row the
 * mirror brought in carries origin 'mirror', and mirror_row_guard (migration
 * 0127) refuses any change to such a row except by the mirror's applier. A
 * migration runs on the owner's connection, which the guard does not know
 * from anyone else's, so an UPDATE or DELETE over a guarded table that
 * reaches a mirrored row fails, and the API does not start. Nothing in the
 * test database is mirrored, so the suite never sees it: the first private
 * deployment with a mirror does (0240's backfill of reviewed_at did, on the
 * private dogfood deployment).
 *
 * A migration that means to change every row, mirrored ones included,
 * brackets the statements with
 *
 *   SELECT set_config('minerval.mirror_applier', 'on', true);
 *   ...
 *   SELECT set_config('minerval.mirror_applier', '', true);
 *
 * as 0209 and 0227 do. One that means to leave mirrored rows alone says so
 * in its WHERE (origin <> 'mirror', or origin = 'local'), as 0176 does.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..", "..");
const MIGRATIONS = join(ROOT, "src", "db", "migrations");

/**
 * Statements written before this check, which ran on every deployment that
 * has taken them. They are left as they are: a migration already applied is
 * never run again.
 */
const APPLIED_BEFORE_THIS_CHECK: Record<string, number> = {
  "0175_release_ids": 3,
};

const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

const STANDS_ASIDE = /set_config\(\s*'minerval\.mirror_applier'\s*,\s*'on'/i;
const STANDS_BACK = /set_config\(\s*'minerval\.mirror_applier'\s*,\s*''/i;
const LEAVES_MIRRORED_ROWS = /"?origin"?\s*(<>|!=)\s*'mirror'|"?origin"?\s*=\s*'local'/i;

/**
 * Walk the migrations in order, learning which tables the guard holds as
 * each trigger is made, and return each UPDATE or DELETE on a guarded table
 * that runs with the guard in force and does not leave mirrored rows out.
 */
export function unguardedChanges(migrations: ReadonlyArray<{ tag: string; sql: string }>): Array<{ tag: string; statement: string }> {
  const guarded = new Set<string>();
  const found: Array<{ tag: string; statement: string }> = [];
  for (const { tag, sql } of migrations) {
    let aside = false;
    for (const statement of withoutComments(sql).split(/;/)) {
      for (const m of statement.matchAll(/CREATE\s+TRIGGER\s+"?mirror_row_guard_update"?[\s\S]*?\bON\s+(?:"?public"?\.)?"?(\w+)"?/gi)) {
        guarded.add(m[1]!.toLowerCase());
      }
      if (STANDS_ASIDE.test(statement)) aside = true;
      if (STANDS_BACK.test(statement)) aside = false;
      const change = statement.match(/^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:UPDATE|DELETE\s+FROM)\s+(?:"?public"?\.)?"?(\w+)"?/i);
      if (!change || !guarded.has(change[1]!.toLowerCase())) continue;
      if (aside || LEAVES_MIRRORED_ROWS.test(statement)) continue;
      found.push({ tag, statement: statement.replace(/\s+/g, " ").trim().slice(0, 100) });
    }
  }
  return found;
}

function migrationsInOrder(): Array<{ tag: string; sql: string }> {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ tag: string }>;
  };
  return journal.entries.map(({ tag }) => ({ tag, sql: readFileSync(join(MIGRATIONS, `${tag}.sql`), "utf8") }));
}

describe("a migration that changes rows of a table the mirror guard holds", () => {
  it("stands the guard aside, or leaves mirrored rows out", () => {
    const counts = new Map<string, number>();
    const unexpected: string[] = [];
    for (const { tag, statement } of unguardedChanges(migrationsInOrder())) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (!(tag in APPLIED_BEFORE_THIS_CHECK)) unexpected.push(`${tag}: ${statement}`);
    }
    expect(unexpected).toEqual([]);
    // The list above stays exact: a statement fixed or removed is taken off it.
    expect(Object.fromEntries(counts)).toEqual(APPLIED_BEFORE_THIS_CHECK);
  });

  it("finds a backfill over a guarded table, and accepts one that stands the guard aside or names local rows", () => {
    const trigger = `CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "things" FOR EACH ROW EXECUTE FUNCTION mirror_row_guard();`;
    expect(unguardedChanges([{ tag: "a", sql: trigger }, { tag: "b", sql: `UPDATE "things" SET "x" = 1;` }])).toEqual([
      { tag: "b", statement: `UPDATE "things" SET "x" = 1` },
    ]);
    expect(
      unguardedChanges([
        { tag: "a", sql: trigger },
        {
          tag: "b",
          sql:
            `SELECT set_config('minerval.mirror_applier', 'on', true);--> statement-breakpoint\n` +
            `UPDATE "things" SET "x" = 1;--> statement-breakpoint\n` +
            `SELECT set_config('minerval.mirror_applier', '', true);`,
        },
        { tag: "c", sql: `UPDATE "things" SET "x" = 2 WHERE "origin" <> 'mirror';` },
        { tag: "d", sql: `UPDATE "others" SET "x" = 3;` },
      ])
    ).toEqual([]);
  });
});
