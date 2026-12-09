// The check of a page released inside a deployment, redone in the reader's own
// browser (docs/releasing-a-page.md, "The fingerprint"). It is the
// construction src/services/page-fingerprint.ts documents, written again
// with Web Crypto so that it runs where the reader is: every hash is the
// lowercase hex SHA-256 of a UTF-8 string.
//
//   commitment of a part = H("part\n" + salt + "\n" + marks + "\n" + refs + "\n" + text)
//                          refs is the JSON array of the nodes the part
//                          cites, "[]" where none: the public ids, then under
//                          /4 the publisher's refs (64 hex digits) for nodes
//                          the public graph does not hold; there is no refs
//                          line under the constructions before /3
//   leaf of a part       = H("leaf\n" + position + "\n" + descriptor + "\n" + commitment)
//   inner node           = H("node\n" + left + "\n" + right), splitting n
//                          leaves at the largest power of two smaller than n
//   root                 = H("root\n" + FORMAT + "\n" + count + "\n" + top)
//
// FORMAT is the construction the page's record names (`fingerprint_format`):
// "minerval-released-page/4"; "minerval-released-page/3" for a page recorded
// while parts cited public ids alone; "minerval-released-page/2" for a page
// recorded before parts carried refs; or "minerval-shown-page/1" for a page recorded
// before the construction was renamed. The root is rebuilt under that one.
//
// A released part is checked against its own text; a held part is taken by
// the hash recorded for it, so its place and kind are checked and its
// content is not.

const CURRENT = "minerval-released-page/4";
const PUBLIC_REFS_ONLY = "minerval-released-page/3";
const FORMATS: readonly string[] = [CURRENT, PUBLIC_REFS_ONLY, "minerval-released-page/2", "minerval-shown-page/1"];
const PUBLIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLISHER_REF = /^[0-9a-f]{64}$/;

export interface PartToCheck {
  part: number;
  descriptor: string;
  hash: string;
  text?: string;
  removals_marked?: Array<{ at: number; category: string }>;
  salt?: string;
  /** The nodes the part cites, under "minerval-released-page/4" and "/3". */
  refs?: string[];
}

export interface PageToCheck {
  fingerprint: string | null;
  /** The construction the fingerprint was recorded under. */
  fingerprint_format?: string;
  always_released_as_hashed?: { text: string; salt: string; hash: string };
  parts?: PartToCheck[];
}

export interface ReleasedPageCheck {
  ok: boolean;
  released: number;
  held: number;
  problems: string[];
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function top(leaves: string[]): Promise<string> {
  if (leaves.length === 0) return sha256("empty");
  if (leaves.length === 1) return leaves[0]!;
  let split = 1;
  while (split * 2 < leaves.length) split *= 2;
  return sha256(`node\n${await top(leaves.slice(0, split))}\n${await top(leaves.slice(split))}`);
}

export async function checkReleasedPage(page: PageToCheck): Promise<ReleasedPageCheck> {
  const problems: string[] = [];
  let released = 0;
  let held = 0;
  const header = page.always_released_as_hashed;
  if (!page.fingerprint || !header) {
    return { ok: false, released, held, problems: ["This page has not been released, so there is nothing to check yet."] };
  }
  const format = page.fingerprint_format ?? "";
  if (!FORMATS.includes(format)) {
    return { ok: false, released, held, problems: [`The fingerprint is recorded under "${format}", a construction this check does not know.`] };
  }
  const hasRefs = format === CURRENT || format === PUBLIC_REFS_ONLY;
  const refsLine = (refs: readonly string[]) => (hasRefs ? `${JSON.stringify([...refs])}\n` : "");
  if ((await sha256(`part\n${header.salt}\n[]\n${refsLine([])}${header.text}`)) !== header.hash) {
    problems.push("What is always shown with the page (the verdict, coverage and the rest) does not match its hash.");
  }
  const leaves = [await sha256(`leaf\n0\nverdict\n${header.hash}`)];
  const parts = page.parts ?? [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.part !== i + 1) problems.push(`The part given in place ${i + 1} is recorded at place ${p.part}: the parts are out of order, or one is missing.`);
    if (typeof p.text === "string") {
      const marks = p.removals_marked ?? [];
      for (const m of marks) {
        if (!p.text.startsWith(`[redacted: ${m.category}]`, m.at)) {
          problems.push(`Part ${p.part} lists a removal marked "${m.category}" at a place where the text has no such mark.`);
        }
      }
      const refs = p.refs ?? [];
      if (!hasRefs && refs.length > 0) {
        problems.push(`Part ${p.part} cites nodes, which a page fingerprinted under "${format}" cannot.`);
      } else if (refs.some((r) => !(PUBLIC_ID.test(r) || (format === CURRENT && PUBLISHER_REF.test(r))))) {
        problems.push(`Part ${p.part} cites something that is neither a node's public id nor, under "${CURRENT}", its publisher's ref for one.`);
      } else {
        const commitment = await sha256(`part\n${p.salt ?? ""}\n${JSON.stringify(marks.map((m) => [m.at, m.category]))}\n${refsLine(refs)}${p.text}`);
        if (commitment !== p.hash) problems.push(`Part ${p.part} does not match its hash: its text, its marks, the nodes it cites or its salt is not what was recorded.`);
      }
      released++;
    } else {
      held++;
    }
    leaves.push(await sha256(`leaf\n${p.part}\n${p.descriptor}\n${p.hash}`));
  }
  const root = await sha256(`root\n${format}\n${leaves.length}\n${await top(leaves)}`);
  if (root !== page.fingerprint) {
    problems.push("The parts do not rebuild the recorded fingerprint: a part was changed, moved, added or left out, or its kind is not the one recorded.");
  }
  return { ok: problems.length === 0, released, held, problems };
}
