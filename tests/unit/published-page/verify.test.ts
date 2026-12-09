/**
 * The check of a published page (src/published-page/verify.ts) and the page
 * shape read from a package (shape.ts), with no database: a package is made
 * here from the page fingerprint's own functions and signed.
 *
 * tests/db/published-pages.test.ts runs the same check on packages a
 * deployment built and on each tampering of one.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { sign as cryptoSign } from "node:crypto";
import {
  FINGERPRINT_FORMAT,
  FINGERPRINT_FORMAT_1,
  FINGERPRINT_FORMAT_3,
  VERDICT_DESCRIPTOR,
  newSalt,
  pageRoot,
  partCommitment,
  type FingerprintFormat,
} from "../../../src/services/page-fingerprint.js";
import { applyRemovals, heldWords, kindWords } from "../../../src/services/page-parts.js";
import { hashPolicy } from "../../../src/services/redaction-policy.js";
import { generateSigningKey, keyIdOf, parseSigningKey } from "../../../src/services/mirror-batch.js";
import { canonicalContent } from "../../../src/services/run-log.js";
import { kindInWords, publishedPageAsText, shapeOfPublishedPage } from "../../../src/published-page/shape.js";
import {
  PUBLISHED_PAGE_FORMAT,
  PUBLISHED_PAGE_FORMAT_1,
  PUBLISHED_PAGE_FORMAT_2,
  currentPackage,
  keyIdOfPublicKey,
  packageHash,
  verifyPublishedPage,
  type PackagePart,
  type PublishedPagePackage,
} from "../../../src/published-page/verify.js";

const key = generateSigningKey();

async function sign(body: Omit<PublishedPagePackage, "hash" | "signature">, pem = key.privateKeyPem): Promise<PublishedPagePackage> {
  const hash = await packageHash(body as unknown as Record<string, unknown>);
  return { ...body, hash, signature: cryptoSign(null, Buffer.from(hash, "hex"), parseSigningKey(pem)).toString("base64") };
}

function withoutSeal(pkg: PublishedPagePackage): Omit<PublishedPagePackage, "hash" | "signature"> {
  const { hash: _h, signature: _s, ...body } = pkg;
  return body;
}

const CALIBRATED = "44444444-4444-4444-8444-444444444444";
const METERED = "55555555-5555-4555-8555-555555555555";

/** A page with a marked removal, an argument each way and one part held. */
async function example(opts: { released?: boolean; fingerprintFormat?: FingerprintFormat } = {}): Promise<PublishedPagePackage> {
  const shown = opts.released !== false;
  const fingerprintFormat = opts.fingerprintFormat ?? FINGERPRINT_FORMAT;
  const policy = "# Redaction policy, version 1\n\n## Categories\n\n### commercial figures\n";
  const reasoning = applyRemovals("The meters show 4711 units against a target of 4500.", [{ start: 16, end: 26, category: "commercial figures" }]);
  const written: Array<{ kind: string; descriptor: string; text: string; marks: { at: number; category: string }[]; held?: boolean }> = [
    { kind: "summary", descriptor: "summary", text: "The target was met.", marks: [] },
    { kind: "reasoning", descriptor: "reasoning", text: reasoning.text, marks: reasoning.marks },
    { kind: "argument", descriptor: "argument:for", text: "Argument (for): From the meters\n\nThe meters record more than the target.\n\nEvaluation: likely if the premises hold; decisive\n\nThe meters are direct evidence.", marks: [] },
    { kind: "argument", descriptor: "argument:against", text: "Argument (against): From the logs\n\nUnread logs could hide a shortfall.", marks: [], held: true },
    { kind: "reading", descriptor: "reading", text: "Reading of a source (affirms)\n\nPassage: Output was above target.\n\nIt was so in every month.\n\nContext: The annual report.\n\nHow it was read: supports. A direct statement.", marks: [] },
    { kind: "subclaim", descriptor: "subclaim", text: "Subclaim (supports): The meters were calibrated\n\nCalibrated meters make the count reliable.", marks: [] },
  ];
  const header = JSON.stringify({
    format: fingerprintFormat,
    node_kind: "claim",
    verdict: { status: "supported", confidence: 0.8, credence: 0.85 },
    judged_at: "2026-10-12T00:00:00.000Z",
    coverage: { examined: true, on: ["evidence_this_reader_cannot_read"] },
    sources: [{ source: 1, kind: "dataset", fingerprint: "aaaa", supplied_by: "an_outside_party", interest_recorded: true }],
    gaps: { requests: [], names_what_remains_open: false },
    made: { assessed_by_model: "a-model", prompt_set: "ab".repeat(32), policy: { version: 1, hash: hashPolicy(policy) }, redacted_by_model: "r-model", role_additions: [] },
    removals: { "commercial figures": 1 },
    parts: written.length,
  });
  const headerSalt = newSalt();
  // Under the current construction the argument for and the subclaim cite nodes the public graph holds (#1157).
  const refsOf = (w: { kind: string; descriptor: string }) =>
    fingerprintFormat !== FINGERPRINT_FORMAT && fingerprintFormat !== FINGERPRINT_FORMAT_3 ? [] : w.kind === "subclaim" ? [CALIBRATED] : w.descriptor === "argument:for" ? [CALIBRATED, METERED] : [];
  const parts: PackagePart[] = written.map((w, i) => {
    const salt = newSalt();
    const refs = refsOf(w);
    const hash = partCommitment(salt, w.text, w.marks, refs, fingerprintFormat);
    return shown && !w.held
      ? { part: i + 1, kind: w.kind, descriptor: w.descriptor, hash, text: w.text, marks: w.marks, salt, ...(refs.length > 0 || fingerprintFormat === FINGERPRINT_FORMAT || fingerprintFormat === FINGERPRINT_FORMAT_3 ? { refs } : {}) }
      : { part: i + 1, kind: w.kind, descriptor: w.descriptor, hash, held: { by: ["Acme"], reasons: w.held ? ["confidential to the party"] : [], since: w.held ? "2026-10-13T00:00:00.000Z" : null } };
  });
  const headerHash = partCommitment(headerSalt, header, [], [], fingerprintFormat);
  const fingerprint = pageRoot([{ position: 0, descriptor: VERDICT_DESCRIPTOR, commitment: headerHash }, ...parts.map((p) => ({ position: p.part, descriptor: p.descriptor, commitment: p.hash }))], fingerprintFormat);
  const state = shown ? "released_in_part" : "held";
  return sign({
    format: PUBLISHED_PAGE_FORMAT,
    publisher: { key_id: key.keyId, public_key: key.publicKey },
    deployment: { hosting: "own_machines", attested_by: "nothing" },
    release: { id: "11111111-1111-4111-8111-111111111111", form: "standing", scope: "node", asked_at: "2026-09-08T00:00:00.000Z", send: "by_a_person_each_time", ended: null },
    node: { public_id: "22222222-2222-4222-8222-222222222222", ref: "ef".repeat(32), covered_from: "2026-09-08T00:00:00.000Z", first_assessed_at: "2026-10-12T00:00:00.000Z", release_began: "before the node was first assessed", left: null },
    sequence: 1,
    previous_hash: null,
    state,
    page: {
      id: "33333333-3333-4333-8333-333333333333",
      version_of: "2026-10-12T00:00:00.000Z",
      state,
      held: shown ? null : { because: "waiting on Acme", since: "2026-10-12T01:00:00.000Z" },
      released_at: shown ? "2026-10-14T00:00:00.000Z" : null,
      redaction_round: 1,
      fingerprint,
      fingerprint_format: fingerprintFormat,
      earlier_fingerprints: [],
      always_released: shown ? { text: header, salt: headerSalt } : null,
      always_released_hash: headerHash,
      parts,
      audit: shown ? "The reasoning shown supports the verdict in part." : null,
    },
    policy: shown ? { version: 1, hash: hashPolicy(policy), text: policy } : null,
    record: {
      made: shown ? { prompt_set: "ab".repeat(32), assessed_by_model: "a-model", redacted_by_model: "r-model", role_additions: [], run_log: { sealed: true, seal: "cd".repeat(32), steps: 12, chain_verifies: true }, paid_for: { by: "a mandate", stake: "its funder declared no stake in the subject" } } : null,
      acts: [{ at: "2026-09-08T00:00:00.000Z", what: "asked for the release", by: "person 1", holding: ["direct"] }],
      versions: [{ page_id: "33333333-3333-4333-8333-333333333333", version_of: "2026-10-12T00:00:00.000Z", state, fingerprint }],
    },
    built_at: "2026-10-14T00:00:01.000Z",
  });
}

describe("the check of a published page", () => {
  it("confirms a package that is what its publisher signed, and says what it cannot show", async () => {
    const pkg = await example();
    const check = await verifyPublishedPage(pkg, { publisherKey: key.publicKey });
    expect(check.failed).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.released_parts).toBe(5);
    expect(check.held_parts).toBe(1);
    expect(check.confirmed[0]).toBe("The package's contents match its hash: nothing in it was changed after it was signed.");
    expect(check.confirmed.some((c) => c.startsWith("The page rebuilds its fingerprint: 5 released parts are word for word what was recorded"))).toBe(true);
    // It never reads as complete: what cannot be shown is said every time.
    expect(check.cannot_show[0]).toContain("That the assessment in the log was the only one made.");
    expect(check.cannot_show[0]).toContain("so its publisher could have assessed more than once and kept one");
    expect(check.cannot_show.join(" ")).toContain("What the held parts say.");
    // Taken as text, as a file is.
    expect((await verifyPublishedPage(JSON.stringify(pkg))).ok).toBe(true);
  });

  it("checks a package signed in the format before, where the release was called a showing, and reads it in the current names", async () => {
    // A package of minerval-published-page/1, as a deployment signed it before the rename: its page fingerprinted
    // under the old construction, with no name for it, and the package's fields under their old names, with the
    // old words of its acts.
    const now = await example();
    const before = await example({ fingerprintFormat: FINGERPRINT_FORMAT_1 });
    const { hash: _h, signature: _s, release, node, page, record, ...rest } = before;
    const { release_began, ...nodeRest } = node;
    const { released_at, always_released, always_released_hash, fingerprint_format: _f, ...pageRest } = page!;
    const old = await sign({
      ...rest,
      format: PUBLISHED_PAGE_FORMAT_1,
      showing: release,
      node: { ...nodeRest, showing_began: release_began },
      page: { ...pageRest, shown_at: released_at, always_shown: always_released, always_shown_hash: always_released_hash },
      record: {
        ...record,
        acts: [{ at: "2026-09-08T00:00:00.000Z", what: "asked for the showing", by: "person 1", holding: ["direct", "release for Acme"] }],
        versions: record.versions.map(({ released_at: at, ...v }) => ({ ...v, ...(at ? { shown_at: at } : {}) })),
      },
    } as unknown as Omit<PublishedPagePackage, "hash" | "signature">);
    expect(JSON.stringify(old)).not.toMatch(/"release"|released_at|always_released|fingerprint_format/);
    expect(old).not.toHaveProperty("release");
    const check = await verifyPublishedPage(old, { publisherKey: key.publicKey });
    expect(check.failed).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.confirmed[0]).toBe("The package's contents match its hash: nothing in it was changed after it was signed.");
    expect(check.confirmed.some((c) => c.startsWith("The page rebuilds its fingerprint: 5 released parts are word for word"))).toBe(true);
    // Its hash is taken under its own format: the same body under the current one is another hash.
    expect(await packageHash({ ...(old as unknown as Record<string, unknown>), format: PUBLISHED_PAGE_FORMAT })).not.toBe(old.hash);
    // Read in the current names, with what was signed beside it.
    const read = currentPackage(old);
    expect(read.release).toEqual(release);
    expect(read.node.release_began).toBe("before the node was first assessed");
    expect(read.page).toMatchObject({ released_at, always_released, always_released_hash, fingerprint_format: FINGERPRINT_FORMAT_1 });
    expect(read.hash).toBe(old.hash);
    expect(currentPackage(now)).toBe(now);
    // Tampering with a /1 package is caught as with any other.
    const altered = JSON.parse(JSON.stringify(old)) as Record<string, { form: string }>;
    altered.showing!.form = "once";
    expect((await verifyPublishedPage(altered)).ok).toBe(false);
    // A /2 package names its page's construction, and is checked under that one alone.
    expect((await verifyPublishedPage(now)).ok).toBe(true);
    const misnamed = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    misnamed.page!.fingerprint_format = FINGERPRINT_FORMAT_1;
    expect((await verifyPublishedPage(await sign(withoutSeal(misnamed)))).failed).toContain(
      "The parts do not rebuild the page's fingerprint: a part was changed, moved, added or left out, or its kind is not the one recorded."
    );
    const unnamed = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    delete (unnamed.page as Partial<NonNullable<PublishedPagePackage["page"]>>).fingerprint_format;
    expect((await verifyPublishedPage(await sign(withoutSeal(unnamed)))).failed[0]).toContain("its page does not name a construction of the fingerprint this check knows");
    // A format this check does not read is refused for that.
    const unknown = await verifyPublishedPage({ ...now, format: "minerval-published-page/9" });
    expect(unknown.failed[0]).toContain('its format is "minerval-published-page/9" and this check reads "minerval-published-page/4" and "minerval-published-page/3" and "minerval-published-page/2" and "minerval-published-page/1"');
  });

  it("confirms a page of a node the public graph does not hold, which names the node by its publisher's reference alone", async () => {
    const now = await example();
    const nodeless = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    nodeless.node.public_id = null;
    const check = await verifyPublishedPage(await sign(withoutSeal(nodeless)), { publisherKey: key.publicKey });
    expect(check.failed).toEqual([]);
    expect(check.ok).toBe(true);
    // The current format needs the reference; and an id, where there is one, is an id.
    const unreferenced = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    delete unreferenced.node.ref;
    expect((await verifyPublishedPage(await sign(withoutSeal(unreferenced)))).failed[0]).toContain("it does not give its publisher's reference for the node");
    const misnamed = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    misnamed.node.public_id = "a node";
    expect((await verifyPublishedPage(await sign(withoutSeal(misnamed)))).failed[0]).toContain("the node's id on the public graph is neither an id nor null");
  });

  it("checks a package signed in the format before, which names a public node and no reference, as it was signed", async () => {
    const now = await example();
    const before = JSON.parse(JSON.stringify(now)) as PublishedPagePackage;
    before.format = PUBLISHED_PAGE_FORMAT_2;
    delete before.node.ref;
    const signed = await sign(withoutSeal(before));
    expect((await verifyPublishedPage(signed, { publisherKey: key.publicKey })).ok).toBe(true);
    // In that format the node is a public node, or the package is not one this check reads.
    const nodeless = JSON.parse(JSON.stringify(before)) as PublishedPagePackage;
    nodeless.node.public_id = null;
    expect((await verifyPublishedPage(await sign(withoutSeal(nodeless)))).failed[0]).toContain("it does not name the node");
  });

  it("without the publisher's key from elsewhere, says the signature is good and not whose key it is", async () => {
    const check = await verifyPublishedPage(await example());
    expect(check.ok).toBe(true);
    expect(check.cannot_show.some((c) => c.startsWith("Whose key that is."))).toBe(true);
  });

  it("checks a held page by its kinds and hashes alone", async () => {
    const pkg = await example({ released: false });
    const check = await verifyPublishedPage(pkg, { publisherKey: key.publicKey });
    expect(check.failed).toEqual([]);
    expect(check.confirmed.some((c) => c.startsWith("The page is held, and its 6 parts by kind and hash rebuild the fingerprint"))).toBe(true);
    // No part's words are in a held page. The check is on phrases with a
    // space in them: a bare run of digits such as the figure itself can
    // turn up by chance in a hash or a signature, which carry none.
    for (const words of ["The meters show", "a target of 4500", "The target was met", "From the meters"]) {
      expect(JSON.stringify(pkg)).not.toContain(words);
    }
  });

  it("checks a package whose record carries a field this check does not read, and says nothing of it", async () => {
    // For a short time a record could carry `made.given_source_text`. The
    // field is gone and the format's name did not change, so a package
    // built with it is checked as any other: what it says there is signed
    // with the rest and is otherwise not read.
    const { hash: _h, signature: _s, ...body } = await example();
    const made = { ...body.record.made!, given_source_text: "none" };
    const pkg = await sign({ ...body, record: { ...body.record, made } });
    const check = await verifyPublishedPage(pkg, { publisherKey: key.publicKey });
    expect(check.failed).toEqual([]);
    expect(check.ok).toBe(true);
    expect([...check.confirmed, ...check.cannot_show].join("\n")).not.toMatch(/given the text|wording/);
  });

  it("checks a package from a release of a mandate's work or a whole boundary, and refuses a scope no page is released under", async () => {
    const { hash: _h, signature: _s, ...body } = await example();
    for (const scope of ["mandate", "boundary"] as const) {
      const check = await verifyPublishedPage(await sign({ ...body, release: { ...body.release, scope } }), { publisherKey: key.publicKey });
      expect(check.failed).toEqual([]);
      expect(check.ok).toBe(true);
    }
    const item = await verifyPublishedPage(await sign({ ...body, release: { ...body.release, scope: "item" as never } }), { publisherKey: key.publicKey });
    expect(item.ok).toBe(false);
    expect(item.failed.join(" ")).toMatch(/does not describe the release/);
  });

  it("uses the same hash and key id as the code that signs", async () => {
    const pkg = await example();
    const { hash: _h, signature: _s, ...body } = pkg;
    const { createHash } = await import("node:crypto");
    expect(pkg.hash).toBe(createHash("sha256").update(`${PUBLISHED_PAGE_FORMAT}\n${canonicalContent(JSON.parse(JSON.stringify(body)))}`).digest("hex"));
    expect(await keyIdOfPublicKey(key.publicKey)).toBe(keyIdOf(key.publicKey));
  });

  it("fails on what is not a package, on another's key, and on a changed, moved, dropped or re-kinded part", async () => {
    expect((await verifyPublishedPage("not json")).failed[0]).toBe("This is not a published page's package: it is not JSON.");
    expect((await verifyPublishedPage({ format: "something-else" })).ok).toBe(false);
    const other = generateSigningKey();
    expect((await verifyPublishedPage(await example(), { publisherKey: other.publicKey })).failed[0]).toContain("that is not the key given to this check as the publisher's");

    const base = await example();
    const again = (change: (p: PublishedPagePackage) => void) => {
      const copy = JSON.parse(JSON.stringify(base)) as PublishedPagePackage;
      change(copy);
      const { hash: _h, signature: _s, ...body } = copy;
      return sign(body);
    };
    const cases: Array<[string, (p: PublishedPagePackage) => void, RegExp]> = [
      ["a changed part", (p) => void (p.page!.parts[0]!.text = "The target was missed."), /Part 1 does not match its hash/],
      ["swapped parts", (p) => void ([p.page!.parts[0], p.page!.parts[1]] = [p.page!.parts[1]!, p.page!.parts[0]!]), /out of order/],
      ["a dropped part", (p) => void p.page!.parts.pop(), /The page was recorded with 6 parts and the package carries 5|do not rebuild/],
      ["a held part of another kind", (p) => void (p.page!.parts[3]!.descriptor = "argument:for"), /do not rebuild the page's fingerprint/],
      ["a mark moved", (p) => void (p.page!.parts[1]!.marks = [{ at: 3, category: "commercial figures" }]), /no such mark/],
      ["text added to a held part", (p) => void (p.page!.parts[3]!.text = "It was fine."), /shown without its salt/],
      ["a state the parts do not show", (p) => void (p.page!.state = "released_whole"), /its parts show "released_in_part"/],
    ];
    for (const [what, change, why] of cases) {
      const check = await verifyPublishedPage(await again(change), { publisherKey: key.publicKey });
      expect(check.ok, what).toBe(false);
      expect(check.failed.join(" "), what).toMatch(why);
    }
    // Changed and not signed again.
    const edited = JSON.parse(JSON.stringify(base)) as PublishedPagePackage;
    edited.record.acts[0]!.holding = ["direct", "release for Acme"];
    expect((await verifyPublishedPage(edited)).failed[0]).toContain("do not match its hash");
  });
});

describe("a published page in the shape of a node's page", () => {
  it("reads each part back as what it is, text untouched, with marks and holds in place", async () => {
    const shape = shapeOfPublishedPage(await example())!;
    expect(shape.verdict).toEqual({ status: "supported", confidence: 0.8, credence: 0.85 });
    expect(shape.summary).toEqual([{ part: 1, text: "The target was met.", marks: [] }]);
    expect(shape.reasoning[0]).toEqual({ part: 2, text: "The meters show [redacted: commercial figures] against a target of 4500.", marks: [{ at: 16, category: "commercial figures" }] });
    expect(shape.arguments[0]).toEqual({ part: 3, stance: "for", name: "From the meters", content: "The meters record more than the target.", rating: "likely if the premises hold", decisive: true, evaluation: "The meters are direct evidence.", premises: [CALIBRATED, METERED], premise_refs: [] });
    // A held argument says nothing of what it cites.
    expect(shape.arguments[1]).toMatchObject({ part: 4, stance: "against", content: null, premises: [], held: { what: "An argument against", by: ["Acme"], reasons: ["confidential to the party"] } });
    // A passage that itself holds a blank line stays whole.
    expect(shape.readings[0]).toMatchObject({ stance: "affirms", passage: "Output was above target.\n\nIt was so in every month.", context: "The annual report.", how_read: "supports. A direct statement." });
    expect(shape.subclaims[0]).toEqual({ part: 6, relation: "supports", wording: "The meters were calibrated", reasoning: "Calibrated meters make the count reliable.", node_id: CALIBRATED, ref: null });
    expect([shape.parts, shape.held_parts, shape.held_kinds]).toEqual([6, 1, "an argument against"]);
    expect(shapeOfPublishedPage(await example({ released: false }))).toBeNull();
  });

  it("names kinds of part in the words the deployment's own pages use", () => {
    for (const d of ["wording", "summary", "reasoning", "gap", "argument", "argument:for", "argument:against", "argument:neutral", "reading", "supplier", "stated_view", "subclaim", "case_element"]) {
      expect(kindInWords(d)).toBe(kindWords(d));
      expect(kindInWords(d, 3)).toBe(kindWords(d, 3));
    }
  });

  it("gives the page as one text with held parts named where they stood", async () => {
    const text = publishedPageAsText(await example());
    expect(text).toContain("The meters show [redacted: commercial figures] against a target of 4500.");
    expect(text).toContain("[An argument against, held by Acme. Reason given: confidential to the party]");
    expect(heldWords("argument:against", ["Acme"])).toBe("[An argument against, held by Acme]");
    // The nodes a released part cites, by their ids on this graph, so the Steward reading it can open each (#1157).
    expect(text).toContain(`Cites, on this graph: claim ${CALIBRATED}, claim ${METERED}`);
  });
});

describe("the nodes a released part cites (#1157)", () => {
  it("checks them as part of the part: changed, dropped or added to a part of an earlier construction, the page fails", async () => {
    const base = await example();
    expect((await verifyPublishedPage(base, { publisherKey: key.publicKey })).ok).toBe(true);
    const resign = async (edit: (pkg: PublishedPagePackage) => void) => {
      const copy = JSON.parse(JSON.stringify(withoutSeal(base))) as Omit<PublishedPagePackage, "hash" | "signature">;
      edit(copy as PublishedPagePackage);
      return verifyPublishedPage(await sign(copy), { publisherKey: key.publicKey });
    };
    // Signed again after the change, so only the fingerprint can catch it.
    const pointed = await resign((p) => { p.page!.parts[5]!.refs = [METERED]; });
    expect(pointed.failed).toContain("Part 6 does not match its hash: its text, its marks, the nodes it cites or its salt is not what was recorded.");
    const dropped = await resign((p) => { delete p.page!.parts[5]!.refs; });
    expect(dropped.ok).toBe(false);
    const notAnId = await resign((p) => { p.page!.parts[5]!.refs = ["the calibration claim"]; });
    expect(notAnId.ok).toBe(false);
    expect(notAnId.failed.join(" ")).toContain("cites something that is neither a node's id nor its publisher's ref for one");
    const before = await example({ fingerprintFormat: FINGERPRINT_FORMAT_1 });
    const copy = JSON.parse(JSON.stringify(withoutSeal(before))) as PublishedPagePackage;
    copy.page!.parts[0]!.refs = [CALIBRATED];
    const earlier = await verifyPublishedPage(await sign(copy), { publisherKey: key.publicKey });
    expect(earlier.failed).toContain(`Part 1 cites nodes, which a page fingerprinted under "${FINGERPRINT_FORMAT_1}" cannot.`);
  });
});

describe("the nodes of its publisher's graph a released part cites (#1334)", () => {
  const REF = "cd".repeat(32);
  const withRef = async (fingerprintFormat: FingerprintFormat) => {
    // The page's subclaim re-recorded to cite a node the public graph does not hold, by the publisher's ref for it.
    const base = await example({ fingerprintFormat });
    const copy = JSON.parse(JSON.stringify(withoutSeal(base))) as PublishedPagePackage;
    const part = copy.page!.parts[5]!;
    part.refs = [REF];
    // Under /3 the deployment could not have recorded it: the commitment is made as /4 makes it, under /3's name.
    part.hash = partCommitment(part.salt!, part.text!, part.marks ?? [], [REF], FINGERPRINT_FORMAT);
    const leaves = [
      { position: 0, descriptor: VERDICT_DESCRIPTOR, commitment: copy.page!.always_released_hash },
      ...copy.page!.parts.map((p) => ({ position: p.part, descriptor: p.descriptor, commitment: p.hash })),
    ];
    copy.page!.fingerprint = pageRoot(leaves, fingerprintFormat);
    copy.record.versions[0]!.fingerprint = copy.page!.fingerprint;
    return copy;
  };

  it("reads a publisher's ref under /4 as the subclaim's ref, covered by the part's hash", async () => {
    const copy = await withRef(FINGERPRINT_FORMAT);
    const pkg = await sign(copy);
    const checked = await verifyPublishedPage(pkg, { publisherKey: key.publicKey });
    expect(checked.failed).toEqual([]);
    expect(checked.ok).toBe(true);
    const shape = shapeOfPublishedPage(pkg)!;
    expect(shape.subclaims[0]).toMatchObject({ node_id: null, ref: REF });
    expect(publishedPageAsText(pkg)).toContain(`Cites, in its publisher's graph: node ref ${REF}`);
  });

  it("does not read one under a construction before /4", async () => {
    const copy = await withRef(FINGERPRINT_FORMAT_3);
    const checked = await verifyPublishedPage(await sign(copy), { publisherKey: key.publicKey });
    expect(checked.ok).toBe(false);
    expect(checked.failed.join(" ")).toContain("neither a node's id nor its publisher's ref for one");
  });
});

describe("the web app's copy of the check", () => {
  it("is the file the public graph runs, word for word", () => {
    for (const name of ["verify.ts", "shape.ts"]) {
      const here = readFileSync(`src/published-page/${name}`, "utf8");
      const there = readFileSync(`web/lib/published-page/${name}`, "utf8");
      expect(there, `web/lib/published-page/${name} is out of date: run npx tsx scripts/sync-frontend-content.ts`).toBe(here.replace('from "./verify.js"', 'from "./verify"'));
    }
  });
});
