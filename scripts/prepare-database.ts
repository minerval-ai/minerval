/**
 * Make the database ready as the deployment's start does
 * (src/db/prepare-database.ts): migrations and read-only SQL's roles where
 * ENVIRONMENT is production, the label split and the enforcement step
 * everywhere. An eval session's runner runs it on the copy of Minerval
 * before the session begins, so the copy's database is the deployment's in
 * shape; anyone may run it on a database of their own.
 *
 *   npx tsx scripts/prepare-database.ts
 */
import "../src/load-env.js";
import { loadConfig } from "../src/config.js";
import { closeDb } from "../src/db/client.js";
import { prepareDatabase } from "../src/db/prepare-database.js";

const config = loadConfig();
prepareDatabase(config, { production: config.env === "production" })
  .then(() => console.log("[prepare] the database is ready"))
  .catch((err) => {
    console.error("[prepare] failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
