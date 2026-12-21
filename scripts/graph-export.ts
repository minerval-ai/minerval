/**
 * An exported private graph, by hand (docs/private-graphs.md, "Taking a
 * graph elsewhere"). The file is what an administrator of a graph downloads
 * from the graph's page, or from GET /private-graphs/:graph_id/export.
 *
 *   npx tsx scripts/graph-export.ts show <file>
 *       The file's header: whose graph, its labels, when it was written,
 *       whether it is signed. Reads the file only.
 *   npx tsx scripts/graph-export.ts load <file> --label=<label in the file>=<label here> ...
 *                                        [--dry-run] [--unsigned]
 *       Load the file's rows as this deployment's own, each at the label
 *       named for its label in the file. One --label for each label the
 *       header lists. --dry-run checks everything and writes nothing.
 *       --unsigned loads a file that is not signed, or is signed with a key
 *       this deployment does not trust for the mirror feed.
 *
 * A file that is refused prints the reason and exits 1; nothing of it was
 * written.
 */
import "../src/load-env.js";
import { closeDb } from "../src/db/client.js";
import { GraphExportError, fileLines, loadGraphExport, type GraphExportHeader } from "../src/services/graph-export-service.js";
import { trustedKeys } from "../src/services/mirror-following.js";

function describe(header: GraphExportHeader): string {
  return [
    `The private graph of ${header.graph.owner.display_name} (${header.graph.owner.kind}), written ${header.exported_at}`,
    `from ${header.exported_from.web_base_url}, at migration ${header.migration.number}.`,
    `Labels: ${header.labels.map((l) => (l.reads.length > 0 ? `${l.name} (reads ${l.reads.join(", ")})` : l.name)).join("; ") || "none"}.`,
    header.labels_not_included.length > 0
      ? `Not in the file, because the person who exported it does not read them: ${header.labels_not_included.join(", ")}.`
      : "",
    header.key_id ? `Signed with key ${header.key_id.slice(0, 16)}.` : "Not signed.",
  ]
    .filter(Boolean)
    .join("\n");
}

async function main(): Promise<void> {
  const [command, file] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
  if ((command !== "show" && command !== "load") || !file) {
    console.error("Usage: graph-export.ts show <file> | load <file> --label=<label in the file>=<label here> ... [--dry-run] [--unsigned]");
    process.exit(2);
  }
  if (command === "show") {
    for await (const line of fileLines(file)) {
      console.log(describe(JSON.parse(line) as GraphExportHeader));
      return;
    }
    console.error("The file is empty.");
    process.exit(1);
  }
  const labels: Record<string, string> = {};
  for (const flag of flags.filter((f) => f.startsWith("--label="))) {
    const [from, to] = flag.slice("--label=".length).split("=");
    if (!from || !to) {
      console.error(`${flag}: write --label=<label in the file>=<label here>.`);
      process.exit(2);
    }
    labels[from] = to;
  }
  const dryRun = flags.includes("--dry-run");
  const result = await loadGraphExport(fileLines(file), {
    labels,
    trusted: await trustedKeys(),
    unsigned: flags.includes("--unsigned"),
    dryRun,
  });
  console.log(describe(result.header));
  const total = Object.values(result.rows).reduce((a, b) => a + b, 0);
  console.log(
    `${dryRun ? "Checked" : "Loaded"} ${total} rows` +
      (total > 0 ? `: ${Object.entries(result.rows).map(([t, n]) => `${t} ${n}`).join(", ")}.` : ".") +
      (result.signed ? "" : " The file's signature was not checked.") +
      (dryRun ? " Nothing was written." : "")
  );
}

main()
  .catch((err) => {
    if (err instanceof GraphExportError) {
      console.error(err.message);
      process.exitCode = 1;
      return;
    }
    throw err;
  })
  .finally(() => closeDb());
