/**
 * The database made ready as a deployment's start makes it, before anything
 * is served or any worker starts (src/index.ts): in production, migrated
 * and given read-only SQL's login roles; everywhere, a members-only
 * deployment's `public` split into its labels, and the enforcement step
 * that holds reads and writes to a clearance where there is more than one
 * label. An eval session's copy of Minerval runs the same steps
 * (scripts/prepare-database.ts), so its database is what the deployment's
 * would be.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Config } from "../config.js";
import { getDb, rawQuery } from "./client.js";
import { ensureSqlRoles, hasSqlRoleCredentials } from "./sql-roles.js";
import { withSystemClearance } from "./clearance.js";
import { enforcementFacts, enforcementProblems, ensureEnforcement } from "./enforcement.js";
import { ensureLabelSplit } from "../services/label-split.js";
import { PUBLIC_LABEL } from "../labels.js";

/** The migrations: where the image puts them (Dockerfile), or where they are kept in a checkout. */
export function migrationsFolder(): string {
  const built = join(process.cwd(), "drizzle-migrations");
  return existsSync(built) ? built : join(process.cwd(), "src", "db", "migrations");
}

export async function prepareDatabase(config: Config, options: { production: boolean }): Promise<void> {
  if (options.production) {
    console.log("Running database migrations...");
    // As the tables' owner, seeing every row: a migration that updates rows
    // must reach all of them, whatever their labels.
    await withSystemClearance(
      "Migrations change tables, which only their owner may do, and a migration that updates rows must see every one.",
      async () => {
        const db = getDb();
        await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
        await migrate(db, {
          migrationsFolder: migrationsFolder(),
        });
      }
    );
    console.log("Migrations complete.");

    // Read-only SQL's login roles live in the database, not in the stack, so
    // a deployment that never made them answers every query UNAVAILABLE.
    // Made here, after migrations (which create the group role they join),
    // and set again on every start, which also applies a rotated secret.
    // A failure is logged, not fatal: SQL is one feature, and the rest of
    // the API should still serve.
    const roles = {
      agentUser: config.sqlAgentDbUser,
      agentPassword: config.sqlAgentDbPassword,
      callerUser: config.sqlCallerDbUser,
      callerPassword: config.sqlCallerDbPassword,
    };
    if (hasSqlRoleCredentials(roles)) {
      try {
        const lines = await withSystemClearance(
          "Creating and updating read-only SQL's login roles is the owner's to do.",
          () => ensureSqlRoles((text, params) => rawQuery(text, params), roles)
        );
        for (const line of lines) console.log(`[sql] ${line}`);
      } catch (err) {
        console.error("[sql] could not ensure the read-only SQL roles; SQL will answer UNAVAILABLE:", err);
      }
    }
  }

  // A members-only deployment's `public` is split, once, into the public
  // graph's label, the published label and the members' own
  // (services/label-split.ts). Here, after migrations and before anything is
  // served or any worker starts, so that no work is in progress while rows
  // are restamped. It does nothing on the public graph, on an open
  // deployment, or once it has been done. A failure stops the start: the
  // deployment would otherwise go on filing its members' material at the
  // public graph's label.
  {
    const { split, lines } = await ensureLabelSplit(config);
    for (const line of lines) console.log(`[labels] ${line}`);
    if (split) console.log("[labels] public was split into the public graph's label, the published label and the base label");
  }

  // Where the deployment has more than one label, the database holds every
  // read and write to a clearance (db/clearance.ts). The step that covers
  // each labelled table runs here, after migrations, so a table a migration
  // just added is covered before anything is served. On the public graph it
  // finds nothing to do. A failure stops the start where a second label
  // exists, since a table could be left uncovered; where `public` is the
  // only label there is nothing to hold, and the API starts.
  try {
    const { on, changes } = await ensureEnforcement();
    for (const line of changes) console.log(`[labels] ${line}`);
    if (on) {
      // The step has run; now look at what is really there, a live cleared
      // connection included. Anything wrong (a table without its policy, a
      // view that reads as the owner, a materialized view, a cleared role
      // nothing binds) stops the start: the catch below lets a failure pass
      // only where `public` is the only label, and here it is not.
      const problems = enforcementProblems(await enforcementFacts());
      for (const problem of problems) console.error(`[labels] ${problem}`);
      if (problems.length > 0) {
        throw new Error(`The database is not holding reads to a clearance as it should: ${problems.length} problem(s), listed above.`);
      }
      console.log("[labels] reads and writes are held to a clearance in the database");
    }
  } catch (err) {
    const others = await withSystemClearance(
      "Deciding whether a failed enforcement check may be passed over reads the label table as the owner.",
      () => rawQuery(`SELECT 1 FROM labels WHERE name <> $1 LIMIT 1`, [PUBLIC_LABEL])
    ).catch(() => null);
    if (others === null || others.length > 0) throw err;
    console.error("[labels] the enforcement step failed; public is the only label, so nothing is held:", err);
  }
}
