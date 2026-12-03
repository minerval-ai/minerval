/**
 * Find citations of the constitution in its old numbering and print what
 * each becomes; with --write, rewrite them. Use it on a branch that still
 * cites §2, §19, Part IX and the like (scripts/constitution-citations-lib.ts).
 *
 *   npm run constitution:citations            # report
 *   npm run constitution:citations -- --write # rewrite
 *
 * Read the lines marked "split": an old section that became several new
 * ones is resolved from the sentence around it, and a keyword can choose
 * wrongly. Part VI, VII and VIII are left alone, since each names a Part in
 * both numberings: a branch that cites "Part VIII" for the roles should say
 * Part VII, and only a person reading it can tell.
 */
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { ROOT, applyChanges, findOldCitations, liveFiles, loadConcordance } from "./constitution-citations-lib.js";

const write = process.argv.includes("--write");
const c = loadConcordance();
let total = 0;
let splits = 0;
for (const file of liveFiles()) {
  const path = resolve(ROOT, file);
  const text = readFileSync(path, "utf-8");
  const changes = findOldCitations(text, c);
  if (!changes.length) continue;
  for (const ch of changes) {
    total++;
    if (ch.split) splits++;
    console.log(`${file}:${ch.line}\t${ch.old} -> ${ch.next}${ch.split ? "\tsplit\t" + ch.context.slice(0, 220) : ""}`);
  }
  if (write) writeFileSync(path, applyChanges(text, changes));
}
console.log(`\n${total} citation(s), ${splits} resolved from context${write ? ", rewritten" : ""}.`);
