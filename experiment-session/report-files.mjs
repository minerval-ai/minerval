// The files a session's report names as what its findings rest on, read at
// the end of the session so they are filed with the report
// (src/services/session-report-text.ts). The same file is in eval-session/
// and experiment-session/, each image's build context being its own folder;
// tests/unit/eval-session/report-files.test.ts keeps the two the same and
// the limits equal to REPORT_FILE_LIMITS, which says why they are limits.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const REPORT_FILE_LIMITS = { files: 20, perFileChars: 100_000, totalChars: 400_000 };

/**
 * Each named path under `root`, as { path, text?, truncated?, note? }: the
 * text where it is a text file inside `root`, cut at the limits, and a note
 * where it is not filed or not whole.
 */
export function readReportFiles(root, paths, limits = REPORT_FILE_LIMITS) {
  const out = [];
  const seen = new Set();
  let left = limits.totalChars;
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = resolve(root);
  }
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const abs = resolve(root, raw.trim());
    const path = relative(root, abs) || raw.trim();
    if (seen.has(path)) continue;
    seen.add(path);
    if (out.length >= limits.files) {
      out.push({ path, note: `more than ${limits.files} files were named, and a report files at most ${limits.files}` });
      continue;
    }
    let real;
    try {
      real = realpathSync(abs);
    } catch {
      out.push({ path, note: "there is no such file" });
      continue;
    }
    const rel = relative(realRoot, real);
    if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
      out.push({ path, note: `it is outside ${root}` });
      continue;
    }
    if (!statSync(real).isFile()) {
      out.push({ path, note: "it is not a file" });
      continue;
    }
    const bytes = readFileSync(real);
    if (bytes.subarray(0, 8000).includes(0)) {
      out.push({ path, note: "it is not a text file" });
      continue;
    }
    if (left <= 0) {
      out.push({ path, note: `the files filed with a report reached their limit of ${limits.totalChars.toLocaleString("en-US")} characters in all` });
      continue;
    }
    const text = bytes.toString("utf8");
    const cap = Math.min(limits.perFileChars, left);
    if (text.length <= cap) {
      out.push({ path, text });
      left -= text.length;
    } else {
      const byTotal = cap < limits.perFileChars;
      out.push({
        path,
        text: text.slice(0, cap),
        truncated: true,
        note: byTotal
          ? `the files filed with a report reached their limit of ${limits.totalChars.toLocaleString("en-US")} characters in all, ${cap.toLocaleString("en-US")} characters into this one of ${text.length.toLocaleString("en-US")}`
          : `the file has ${text.length.toLocaleString("en-US")} characters, and one file filed with a report has at most ${limits.perFileChars.toLocaleString("en-US")}`,
      });
      left -= cap;
    }
  }
  return out;
}
