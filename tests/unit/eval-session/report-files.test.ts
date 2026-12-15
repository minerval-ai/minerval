/**
 * The files a session's report names as what its findings rest on, read at
 * the end of the session to be filed with the report
 * (eval-session/report-files.mjs, the same file in experiment-session/).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPORT_FILE_LIMITS, readReportFiles } from "../../../eval-session/report-files.mjs";
import { REPORT_FILE_LIMITS as STATED } from "../../../src/services/session-report-text.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "report-files-"));
  dirs.push(root);
  mkdirSync(join(root, "results"));
  writeFileSync(join(root, "results", "RESULTS.md"), "# Results\n");
  writeFileSync(join(root, "data.bin"), Buffer.from([1, 0, 2]));
  writeFileSync(join(root, "big.txt"), "x".repeat(50));
  return root;
}

describe("readReportFiles", () => {
  it("is the same file in both session images, with the limits the server states", () => {
    expect(readFileSync("experiment-session/report-files.mjs", "utf8")).toBe(readFileSync("eval-session/report-files.mjs", "utf8"));
    expect(REPORT_FILE_LIMITS).toEqual(STATED);
  });

  it("reads text files under the root, once each, and says why others are not filed", () => {
    const root = tree();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "secret.txt"), "no");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    const files = readReportFiles(root, ["results/RESULTS.md", "./results/RESULTS.md", "data.bin", "missing.txt", "../x", "link.txt", "results"]);
    expect(files).toEqual([
      { path: "results/RESULTS.md", text: "# Results\n" },
      { path: "data.bin", note: "it is not a text file" },
      { path: "missing.txt", note: "there is no such file" },
      { path: "../x", note: "there is no such file" },
      { path: "link.txt", note: `it is outside ${root}` },
      { path: "results", note: "it is not a file" },
    ]);
  });

  it("cuts a file at the per-file limit and the rest at the total, saying so", () => {
    const root = tree();
    const [one] = readReportFiles(root, ["big.txt"], { files: 5, perFileChars: 20, totalChars: 100 });
    expect(one).toMatchObject({ path: "big.txt", text: "x".repeat(20), truncated: true });
    expect(one!.note).toContain("at most 20");
    const [a, b] = readReportFiles(root, ["big.txt", "results/RESULTS.md"], { files: 5, perFileChars: 100, totalChars: 50 });
    expect(a!.text).toHaveLength(50);
    expect(b).toEqual({ path: "results/RESULTS.md", note: "the files filed with a report reached their limit of 50 characters in all" });
    const many = readReportFiles(root, ["big.txt", "results/RESULTS.md"], { files: 1, perFileChars: 100, totalChars: 500 });
    expect(many[1]!.note).toContain("at most 1");
  });
});
