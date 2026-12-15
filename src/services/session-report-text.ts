/**
 * How an eval or experiment session's report reads as a document: the text
 * filed as a source on the claims it bears on, served at its report address,
 * and delivered to whoever asked for it.
 *
 * The report comes from the session's `report` tool as fields. Filed as one
 * markdown document, each field under its own heading, the source's
 * segmenter divides it into sections (source-segment-service.ts reads
 * markdown headings), so a Steward and a reader can find and cite one
 * finding, and the source page shows the report's shape. Before this it was
 * filed as the outcome followed by the report's JSON, which read as one
 * section of escaped text and said the outcome twice.
 *
 * The files the session named as what its findings rest on are filed with
 * the report, whole, as its last sections: its commits wait on a person's
 * review on a branch no agent of the graph reads, so without them every
 * figure in the report was testimony about evidence not shown
 * (constitution §IV.1).
 */

/** One file a session named, as its runner read it from the session's checkout or workspace at the end. */
export interface ReportFile {
  path: string;
  /** The file's text, absent where it could not be filed (`note` says why). */
  text?: string;
  /** Whether the text was cut short at the per-file limit. */
  truncated?: boolean;
  /** Why the file is not filed, or not whole. */
  note?: string;
}

/**
 * How much of the named files the runner files with a report. Hard limits,
 * stated to the session in the report tool's description: the report and
 * its files travel to the worker in one request and are stored as one
 * source's text, which is divided into at most MAX_SEGMENTS passages
 * (source-segment-service.ts); a larger text would be stored with its tail
 * undivided and out of the page's reach. Money cannot serve here: nothing
 * is spent by filing more, the bound is on what one source can hold.
 */
export const REPORT_FILE_LIMITS = { files: 20, perFileChars: 100_000, totalChars: 400_000 } as const;

const LEAD_WORDS = /^(task|brief|goal|objective|question|please|eval|evaluation|experiment)\s*[:\-–]\s*/i;

/**
 * The title a report is filed under: the session's own where it gave one,
 * else the first sentence of its brief, cut at a word, with a lead label
 * such as "Task:" dropped. The session's id is in the byline and the
 * address, not the title.
 */
export function reportTitle(kind: "Eval" | "Experiment", report: Record<string, unknown> | null, brief: string): string {
  const own = typeof report?.title === "string" ? report.title.replace(/\s+/g, " ").trim() : "";
  if (own) return clipAtWord(own, 160);
  let text = brief.replace(/\s+/g, " ").trim();
  while (LEAD_WORDS.test(text)) text = text.replace(LEAD_WORDS, "");
  const sentence = text.match(/^(.+?[.?!])(\s|$)/)?.[1] ?? text;
  const clipped = clipAtWord(sentence.replace(/[.]$/, ""), 110);
  return clipped ? `${kind} report: ${clipped}` : `${kind} session report`;
}

function clipAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]+$/, "")}…`;
}

/** A field's text as markdown body: trimmed, and its own headings moved below the section it sits in. */
function body(value: unknown, under = 2): string {
  if (typeof value !== "string") return "";
  return demoteHeadings(value.trim(), under);
}

/** Headings inside a field or a markdown file, pushed below `under` so they nest in the report's own section. */
export function demoteHeadings(text: string, under: number): string {
  return text.replace(/^(#{1,6})(\s+)/gm, (_, hashes: string, sp: string) => `${"#".repeat(Math.min(6, hashes.length + under))}${sp}`);
}

/** One finding: its headline as a heading where the session gave one, then the finding, then what it rests on. */
function finding(f: unknown, i: number): string {
  if (!f || typeof f !== "object") return "";
  const o = f as Record<string, unknown>;
  const headline = typeof o.headline === "string" && o.headline.trim() ? o.headline.trim() : `Finding ${i + 1}`;
  const parts = [`### ${i + 1}. ${headline.replace(/\s+/g, " ")}`, body(o.finding, 3)];
  const rests = body(o.rests_on, 3);
  if (rests) parts.push(`Rests on: ${rests}`);
  return parts.filter(Boolean).join("\n\n");
}

/**
 * The report's fields as markdown sections, in the order given. `findings`
 * is the list of findings; any other key names a text field. A field the
 * session left out has no section.
 */
export function reportSections(report: Record<string, unknown>, order: Array<[key: string, heading: string]>): string {
  const out: string[] = [];
  for (const [key, heading] of order) {
    if (key === "findings") {
      const list = Array.isArray(report.findings) ? report.findings : [];
      if (list.length) out.push(`## ${heading}\n\n${list.map(finding).filter(Boolean).join("\n\n")}`);
      continue;
    }
    const text = body(report[key]);
    if (text) out.push(`## ${heading}\n\n${text}`);
  }
  return out.join("\n\n");
}

/** The files filed with the report, each under its own heading; or, where `whole` is false, their names only. */
export function reportFiles(files: ReportFile[] | undefined, whole: boolean, where: string): string {
  if (!files?.length) return "";
  if (!whole) {
    return `The files its findings rest on are filed with the report: ${files.map((f) => f.path).join(", ")}.`;
  }
  const parts = files.map((f) => {
    const head = `### ${f.path}`;
    if (f.text === undefined) return `${head}\n\nNot filed: ${f.note ?? "it could not be read"}.`;
    const markdown = /\.(md|markdown)$/i.test(f.path);
    // A fence longer than any run of backticks in the file, so the file is filed as written.
    const fence = "`".repeat(Math.max(3, ...[...f.text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const text = markdown ? demoteHeadings(f.text.trim(), 3) : `${fence}\n${f.text.trimEnd()}\n${fence}`;
    const tail = f.truncated ? `\n\nCut short here: ${f.note ?? "the file is longer than one file filed with a report may be"}.` : "";
    return `${head}\n\n${text}${tail}`;
  });
  return `## Files the findings rest on\n\nAs they stood in ${where} when the session ended.\n\n${parts.join("\n\n")}`;
}

/** A report's files, from the report as stored: what the runner read, or nothing. */
export function filesOf(report: Record<string, unknown> | null): ReportFile[] {
  const files = report?.files;
  if (!Array.isArray(files)) return [];
  return files.filter((f): f is ReportFile => !!f && typeof f === "object" && typeof (f as ReportFile).path === "string");
}

/** The report as a session's record shows it: each filed file by its path and note, without its text. */
export function reportWithoutFileText(report: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!report || !Array.isArray(report.files)) return report;
  return { ...report, files: filesOf(report).map(({ path, truncated, note }) => ({ path, ...(truncated ? { truncated } : {}), ...(note ? { note } : {}) })) };
}
