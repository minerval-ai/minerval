import { readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { describe, it, expect } from "vitest";
import {
  ROLE_VIEW,
  SKILL_ROLES,
  SKILL_SECTIONS,
  SKILL_STANDING,
  buildAdminPromptBlocks,
  skillsSection,
  getSkill,
  getSkillCatalog,
  getSkillToolDefinitions,
  getSkillView,
  knownDomains,
  listSkills,
  loadableSkills,
  methodSkills,
  METHOD_SKILL_STANDING,
  parseSkill,
  sectionsForRole,
  skillsForDomains,
  skillsPointedTo,
  systemFromBlocks,
} from "../../../../src/llm/prompts/skills.js";
import { buildAdminPrompt } from "../../../../src/llm/prompts/constitution.js";

const here = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = resolve(here, "../../../../skills");

const skillDirs = readdirSync(SKILLS_DIR)
  .filter((entry) => statSync(join(SKILLS_DIR, entry)).isDirectory())
  .sort();

describe("skill authoring rules", () => {
  it("every skill directory carries a SKILL.md the loader accepts", () => {
    expect(skillDirs.length).toBeGreaterThan(0);
    expect(listSkills().map((s) => s.name)).toEqual(skillDirs);
  });

  for (const name of skillDirs) {
    const raw = readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf-8");
    const lines = raw.split("\n");

    it(`${name}: is under 600 lines`, () => {
      expect(lines.length).toBeLessThan(600);
    });

    it(`${name}: uses only the recognized H2 headings, each once`, () => {
      const headings = lines
        .filter((l) => l.startsWith("## "))
        .map((l) => l.slice(3).trim());
      for (const h of headings) {
        expect(SKILL_SECTIONS as readonly string[]).toContain(h);
      }
      expect(new Set(headings).size).toBe(headings.length);
    });

    it(`${name}: contains no em-dash character`, () => {
      expect(raw.includes("—")).toBe(false);
    });

    it(`${name}: contains no time-sensitive text in its body`, () => {
      const body = getSkill(name).body;
      // A skill is read for years: no calendar years, no "currently" or
      // "recently", no "as of" or "this year".
      expect(body).not.toMatch(/\b(19|20)\d{2}\b/);
      expect(body).not.toMatch(/\b(currently|recently|nowadays|this year|last year|as of today)\b/i);
    });

    it(`${name}: frontmatter obeys the Agent Skills constraints`, () => {
      const skill = getSkill(name);
      expect(skill.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(skill.name.length).toBeLessThanOrEqual(64);
      expect(skill.description.length).toBeGreaterThan(0);
      expect(skill.description.length).toBeLessThanOrEqual(1024);
      expect(Number.isInteger(skill.version) && skill.version >= 1).toBe(true);
      expect(skill.sinceEpoch).toMatch(/^\d{4}-\d{2}-/);
      // A domain skill claims at least one domain; a method skill claims none.
      if (skill.kind === "domain") expect(skill.domains.length).toBeGreaterThan(0);
      else expect(skill.domains).toEqual([]);
    });
  }
});

describe("the Mathematics skill", () => {
  it("loads with the frontmatter Appendix A specifies", () => {
    const m = getSkill("mathematics");
    expect(m.displayName).toBe("Mathematics");
    expect(m.version).toBe(8);
    expect(m.sinceEpoch).toBe("2026-09-domain-skills");
    expect(m.domains).toEqual(["mathematics"]);
    expect(m.description).toMatch(/^How the constitution applies to propositions of mathematics/);
    expect(m.description).toMatch(/Does not apply to claims that merely use a number or a model\.$/);
  });

  it("carries every section in document order, the researcher's included (#765)", () => {
    const m = getSkill("mathematics");
    expect(m.sections.map((s) => s.heading)).toEqual([...SKILL_SECTIONS]);
    for (const s of m.sections) expect(s.body.length).toBeGreaterThan(50);
  });

  it("declares the eight tools with their roles", () => {
    const m = getSkill("mathematics");
    expect(m.tools.map((t) => t.name)).toEqual([
      "lean_search",
      "lean_elaborate",
      "lean_check",
      "publish_formalization",
      "get_proof_attempt",
      "mark_problem_solved_by_platform",
      "get_prize_claim",
      "decide_prize_claim",
    ]);
    // The solver is not a skill role: it borrows these schemas under its own
    // descriptions. The researcher (#298) is one, and gets the two search and
    // elaboration tools on a mathematical claim, never a check.
    expect(m.tools[0]!.roles).toEqual(["claim-steward", "researcher"]);
    expect(m.tools[1]!.roles).toEqual(["claim-steward", "researcher"]);
    expect(m.tools[2]!.roles).toEqual(["claim-steward"]);
    expect(m.tools[3]!.roles).toEqual(["claim-steward"]);
    expect(m.tools[4]!.roles).toEqual(["claim-steward", "audit-agent"]);
    // The Arbitrator reads the prize claim a challenge targets (#710).
    expect(m.tools[6]!.roles).toEqual(["claim-steward", "audit-agent", "dispute-arbitrator"]);
  });

  it("owns the only known domain (the method skill claims none)", () => {
    expect(knownDomains()).toEqual(["mathematics"]);
    expect(getSkill("mathematics").kind).toBe("domain");
  });
});

describe("the Provenance skill", () => {
  const p = getSkill("provenance");

  it("is a method skill with no domain, carried by the roles it addresses", () => {
    expect(p.kind).toBe("method");
    expect(p.domains).toEqual([]);
    expect(methodSkills().map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(p.sections.map((s) => s.heading)).toEqual([
      "For every administrator",
      "For the Claim Steward",
      "For the Audit Agent",
      "For the Curator",
      "For the Extractor",
      "For the researcher",
      "Standards for judging",
      "Failure modes",
    ]);
  });

  it("declares its tools: six for the researcher too, the two reads also for Audit, origins and the map for the Steward alone, and the examination tools by role", () => {
    expect(p.tools.map((t) => t.name)).toEqual([
      "provenance_get_map",
      "provenance_read_source",
      "provenance_record_reading",
      "provenance_record_edge",
      "provenance_record_source_relationship",
      "provenance_record_root",
      "provenance_write_map",
      "examination_outline",
      "examination_record_coverage",
      "examination_record_finding",
      "provenance_cite_findings",
      "examination_note_finding",
      "record_source_interest",
    ]);
    expect(p.tools[0]!.roles).toEqual(["claim-steward", "audit-agent", "researcher"]);
    // Reading a source is also how the Reviewer and the Arbitrator check
    // what a contribution cites (#694).
    expect(p.tools[1]!.roles).toEqual([
      "claim-steward",
      "audit-agent",
      "researcher",
      "contribution-reviewer",
      "dispute-arbitrator",
    ]);
    for (const t of p.tools.slice(2, 5)) expect(t.roles).toEqual(["claim-steward", "researcher"]);
    expect(p.tools[5]!.roles).toEqual(["claim-steward"]);
    expect(p.tools[6]!.roles).toEqual(["claim-steward"]);
    // The researcher examines and records; the Steward cites; Audit annotates.
    for (const t of p.tools.slice(7, 10)) expect(t.roles).toEqual(["researcher"]);
    expect(p.tools[10]!.roles).toEqual(["claim-steward"]);
    expect(p.tools[11]!.roles).toEqual(["audit-agent"]);
    // A source's interest (§IV.1) is recorded by whoever reads the source for
    // the claim: the Steward, and the researcher mapping on its behalf.
    expect(p.tools[12]!.roles).toEqual(["claim-steward", "researcher"]);
  });

  it("is headed as a method skill with its own sentence of standing", () => {
    const view = getSkillView(p, "claim-steward");
    expect(view.startsWith("# Method skill: Provenance (version 11)\n\n" + METHOD_SKILL_STANDING)).toBe(true);
    expect(view).not.toContain("## Failure modes");
  });
});

describe("ROLE_VIEW", () => {
  const every = [
    "For every administrator",
    "For the Claim Steward",
    "For the Grantmaker",
    "For the Contribution Reviewer and the Dispute Arbitrator",
    "For the Audit Agent",
    "For the Curator",
    "For the Matcher",
    "For the Extractor",
  ];

  it("is exactly the composition table of section 3.3", () => {
    // The Steward's own section and the structural calls it makes itself,
    // not the Grantmaker's, Reviewer's or Audit Agent's procedures (#765).
    expect(ROLE_VIEW["claim-steward"]).toEqual([
      "For every administrator",
      "For the Claim Steward",
      "For the Curator",
      "For the Matcher",
      "For the Extractor",
    ]);
    expect(ROLE_VIEW["audit-agent"]).toEqual([...every, "Standards for judging"]);
    expect(ROLE_VIEW.grantmaker).toEqual(["For every administrator", "For the Grantmaker"]);
    // The Lookout judges relevance on a mandate's behalf, never truth: the
    // section addressed to everyone, and nothing role-specific.
    expect(ROLE_VIEW.lookout).toEqual(["For every administrator"]);
    // The Correspondent (#563) reports the graph's judgment to an audience
    // and writes none of its own: the same.
    expect(ROLE_VIEW.correspondent).toEqual(["For every administrator"]);
    // A program officer funds work under a mandate's operating policy and
    // writes no verdict: the section for everyone, which carries the costing
    // guidance it sets budgets from.
    expect(ROLE_VIEW["program-officer"]).toEqual(["For every administrator"]);
    expect(ROLE_VIEW["contribution-reviewer"]).toEqual([
      "For every administrator",
      "For the Contribution Reviewer and the Dispute Arbitrator",
    ]);
    expect(ROLE_VIEW["dispute-arbitrator"]).toEqual(ROLE_VIEW["contribution-reviewer"]);
    expect(ROLE_VIEW.curator).toEqual([
      "For every administrator",
      "For the Curator",
      "For the Matcher",
    ]);
    expect(ROLE_VIEW.matcher).toEqual(["For the Matcher"]);
    expect(ROLE_VIEW.extractor).toEqual(["For the Extractor"]);
    // The researcher's own section carries the procedure it follows on a
    // Steward's behalf; the Steward's section, whose tools it lacks, is not
    // its to read (#765).
    expect(ROLE_VIEW.researcher).toEqual(["For every administrator", "For the researcher"]);
    // The Consistency Checker reads assessments against each other: the
    // section for everyone and the standards a good assessment meets.
    expect(ROLE_VIEW["consistency-checker"]).toEqual([
      "For every administrator",
      "Standards for judging",
    ]);
    // The Redactor removes passages at a gate and judges no node: the
    // section addressed to everyone.
    expect(ROLE_VIEW.redactor).toEqual(["For every administrator"]);
    expect(SKILL_ROLES).toEqual([
      "claim-steward",
      "audit-agent",
      "grantmaker",
      "lookout",
      "correspondent",
      "program-officer",
      "contribution-reviewer",
      "dispute-arbitrator",
      "curator",
      "matcher",
      "extractor",
      "researcher",
      "consistency-checker",
      "redactor",
    ]);
  });

  it("never hands Failure modes to any role, and Standards for judging only to the roles that judge assessments", () => {
    for (const role of SKILL_ROLES) {
      expect(ROLE_VIEW[role]).not.toContain("Failure modes");
      if (role !== "audit-agent" && role !== "consistency-checker") {
        expect(ROLE_VIEW[role]).not.toContain("Standards for judging");
      }
    }
  });
});

describe("views", () => {
  const m = getSkill("mathematics");

  it("wraps the role's sections with the citable heading and the standing sentence", () => {
    const view = getSkillView(m, "claim-steward");
    expect(view.startsWith("# Domain skill: Mathematics (version 8)\n\n" + SKILL_STANDING)).toBe(
      true
    );
    for (const h of ROLE_VIEW["claim-steward"]) expect(view).toContain(`## ${h}\n`);
    expect(view).not.toContain("## For the solver");
    expect(view).not.toContain("## Standards for judging");
    expect(view).not.toContain("## Failure modes");
    expect(view).not.toContain("## For the Grantmaker");
    expect(view).not.toContain("## For the Audit Agent");
  });

  it("gives the researcher its own section and not the Steward's (#765)", () => {
    const view = getSkillView(m, "researcher");
    expect(view).toContain("## For the researcher\n");
    expect(view).not.toContain("## For the Claim Steward");
    expect(view).toContain("no research\nrun can");
    const prov = getSkillView(getSkill("provenance"), "researcher");
    expect(prov).not.toContain("## For the Claim Steward");
    // The procedure it follows is in its own section.
    expect(prov).toContain("Begin with `provenance_get_map`");
    expect(prov).toContain("`provenance_record_edge`");
    const search = getSkillView(getSkill("search"), "researcher");
    expect(search.split("\n").filter((l) => l.startsWith("## "))).toEqual(["## For every administrator"]);
  });

  it("gives the Matcher only its own section, verbatim", () => {
    const view = getSkillView(m, "matcher");
    const headings = view.split("\n").filter((l) => l.startsWith("## "));
    expect(headings).toEqual(["## For the Matcher"]);
    const section = m.sections.find((s) => s.heading === "For the Matcher")!;
    expect(view).toContain(section.body);
  });

  it("gives Audit the judging standards, and no role a solver section (the solver's prompt is its own)", () => {
    expect(getSkillView(m, "audit-agent")).toContain("## Standards for judging");
    expect(m.body).not.toContain("## For the solver");
  });

  it("selects domain skills by domain and carries method skills on every run, alphabetically", () => {
    expect(skillsForDomains(["mathematics"]).map((s) => s.name)).toEqual([
      "costing",
      "mathematics",
      "provenance",
      "search",
      "sql",
    ]);
    expect(skillsForDomains(["economics"]).map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains([]).map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains(undefined).map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
  });

  it("leaves a method skill out of a run whose role it has no section for", () => {
    expect(skillsForDomains([], "claim-steward").map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains([], "audit-agent").map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains([], "curator").map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    // The Reviewer, Arbitrator, and Grantmaker receive "For every
    // administrator", so they carry the skill's shared section; the Matcher
    // receives only its own section, which the skill does not have.
    expect(skillsForDomains([], "contribution-reviewer").map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains([], "grantmaker").map((s) => s.name)).toEqual(["costing", "provenance", "search", "sql"]);
    expect(skillsForDomains([], "matcher")).toEqual([]);
    expect(skillsForDomains(["mathematics"], "matcher").map((s) => s.name)).toEqual(["mathematics"]);
  });

  it("fails loudly for a skill that does not exist", () => {
    expect(() => getSkill("alchemy")).toThrow(/skill "alchemy" not found/);
  });

  it("lists the skills a role can load, with descriptions and the sections loading gives", () => {
    const catalog = getSkillCatalog("grantmaker");
    expect(catalog.split("\n")).toHaveLength(5);
    expect(catalog).toContain("- costing (method). ");
    expect(catalog).toContain("- mathematics (domain: mathematics). ");
    expect(catalog).toContain("Sections for you: every administrator; the Grantmaker.");
    expect(catalog).toContain(getSkill("provenance").description.replace(/\s+/g, " ").trim());
    // Versions and changelogs are the maintainers' record, not the agent's.
    expect(catalog).not.toMatch(/version|changed/);
    expect(getSkillCatalog("claim-steward")).toContain(
      "Sections for you: every administrator; the Claim Steward; the Curator; the Extractor."
    );
    const section = skillsSection("claim-steward");
    expect(section.startsWith("## Skills\n")).toBe(true);
    expect(section).toContain("Load one with load_skill");
    expect(section).toContain("never outranks the constitution or your role");
    expect(section).toContain(getSkillCatalog("claim-steward"));
    // A skill with nothing for the role is not in its catalog: the Matcher
    // can load Mathematics, not Provenance.
    expect(getSkillCatalog("matcher")).toContain("- mathematics (");
    expect(getSkillCatalog("matcher")).not.toContain("- provenance (");
    // The Extractor cannot load anything: its section says its skills follow.
    expect(skillsSection("extractor")).toContain("follows this role as its own block");
    expect(skillsSection("extractor")).not.toContain("load_skill");
  });

  it("points to the domain skills a run's domains name, never to a method skill", () => {
    expect(loadableSkills("matcher").map((s) => s.name)).toEqual(["mathematics"]);
    expect(skillsPointedTo(["mathematics"], "claim-steward").map((s) => s.name)).toEqual([
      "mathematics",
    ]);
    expect(skillsPointedTo([], "claim-steward")).toEqual([]);
    expect(skillsPointedTo(["economics"], "claim-steward")).toEqual([]);
  });

  it("hands each role only the tools declared for it, in the Anthropic shape", () => {
    const steward = getSkillToolDefinitions(m, "claim-steward");
    expect(steward.map((t) => t.name)).toEqual([
      "lean_search",
      "lean_elaborate",
      "lean_check",
      "publish_formalization",
      "get_proof_attempt",
      "mark_problem_solved_by_platform",
      "get_prize_claim",
      "decide_prize_claim",
    ]);
    expect(Object.keys(steward[0]!).sort()).toEqual(["description", "input_schema", "name"]);
    expect(getSkillToolDefinitions(m, "matcher")).toEqual([]);
  });
});

describe("prompt composition", () => {
  it("buildAdminPromptBlocks keeps buildAdminPrompt as the first block", () => {
    const blocks = buildAdminPromptBlocks("# Role\n\nDo the thing.", ["# Domain skill: X (version 1)"]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe(buildAdminPrompt("# Role\n\nDo the thing."));
    expect(blocks[1]).toBe("# Domain skill: X (version 1)");
    expect(buildAdminPromptBlocks("r")).toEqual([buildAdminPrompt("r")]);
  });

  it("systemFromBlocks joins the blocks with a rule", () => {
    expect(systemFromBlocks(["a", "b", "c"])).toBe("a\n\n---\n\nb\n\n---\n\nc");
    expect(systemFromBlocks(["only"])).toBe("only");
  });
});

describe("parseSkill", () => {
  const frontmatter = `---
name: sample
description: >-
  A sample skill for the tests. Applies to nothing.
metadata:
  minerval:
    version: 2
    since_epoch: 2026-09-domain-skills
    domains: [sample, samples]
    changelog:
      1: First version.
      2: Adds the Matcher's section: how to match samples.
---
`;

  it("parses folded descriptions, nested metadata, and inline lists", () => {
    const skill = parseSkill({
      raw: frontmatter + "\n## For every administrator\n\nBody.\n\n## For the Matcher\n\nMatch.\n",
      path: "sample/SKILL.md",
      toolsJson: JSON.stringify([
        { name: "sample_tool", description: "d", input_schema: { type: "object" }, roles: ["matcher"] },
      ]),
    });
    expect(skill.name).toBe("sample");
    expect(skill.displayName).toBe("Sample");
    expect(skill.description).toBe("A sample skill for the tests. Applies to nothing.");
    expect(skill.version).toBe(2);
    expect(skill.sinceEpoch).toBe("2026-09-domain-skills");
    expect(skill.domains).toEqual(["sample", "samples"]);
    expect(skill.changelog).toEqual([
      { version: 2, change: "Adds the Matcher's section: how to match samples." },
      { version: 1, change: "First version." },
    ]);
    expect(skill.sections.map((s) => s.heading)).toEqual([
      "For every administrator",
      "For the Matcher",
    ]);
    expect(skill.sections[0]!.body).toBe("Body.");
    expect(skill.tools[0]!.roles).toEqual(["matcher"]);
    expect(getSkillToolDefinitions(skill, "matcher")).toHaveLength(1);
    expect(getSkillToolDefinitions(skill, "curator")).toHaveLength(0);
  });

  it("requires a changelog entry for a version past 1, and only for versions that exist (#493)", () => {
    const body = "\n## For every administrator\n\nBody.\n";
    const without = frontmatter.replace(/    changelog:\n(?:      .*\n)+/, "");
    expect(() => parseSkill({ raw: without + body, path: "sample/SKILL.md" })).toThrow(
      /needs an entry for version 2/
    );
    const ahead = frontmatter.replace("2: Adds", "3: Adds");
    expect(() => parseSkill({ raw: ahead + body, path: "sample/SKILL.md" })).toThrow(
      /key "3" must be a version from 1 to 2/
    );
    const first = without.replace("version: 2", "version: 1");
    expect(parseSkill({ raw: first + body, path: "sample/SKILL.md" }).changelog).toEqual([]);
  });

  it("rejects an unrecognized H2 heading", () => {
    expect(() =>
      parseSkill({
        raw: frontmatter + "\n## For the Janitor\n\nSweep.\n",
        path: "sample/SKILL.md",
      })
    ).toThrow(/unrecognized H2 heading "For the Janitor"/);
  });

  it("rejects text before the first section and a name that does not match its directory", () => {
    expect(() =>
      parseSkill({
        raw: frontmatter + "\nStray preamble.\n\n## For the Matcher\n\nMatch.\n",
        path: "sample/SKILL.md",
      })
    ).toThrow(/before the first H2 heading/);
    expect(() =>
      parseSkill({
        raw: frontmatter + "\n## For the Matcher\n\nMatch.\n",
        path: "other/SKILL.md",
        expectedName: "other",
      })
    ).toThrow(/does not match its directory/);
  });

  it("reads the kind, and refuses a method skill with domains or a domain skill without", () => {
    const method = frontmatter.replace("    domains: [sample, samples]\n", "    kind: method\n");
    const skill = parseSkill({ raw: method + "\n## For the Matcher\n\nMatch.\n", path: "sample/SKILL.md" });
    expect(skill.kind).toBe("method");
    expect(skill.domains).toEqual([]);
    expect(getSkillView(skill, "matcher").startsWith("# Method skill: Sample (version 2)")).toBe(true);
    expect(
      parseSkill({ raw: frontmatter + "\n## For the Matcher\n\nMatch.\n", path: "sample/SKILL.md" }).kind
    ).toBe("domain");
    expect(() =>
      parseSkill({
        raw: frontmatter.replace("    domains: [sample, samples]\n", "    kind: method\n    domains: [sample]\n") +
          "\n## For the Matcher\n\nMatch.\n",
        path: "sample/SKILL.md",
      })
    ).toThrow(/a method skill claims no domain/);
    expect(() =>
      parseSkill({
        raw: frontmatter.replace("    domains: [sample, samples]\n", "") + "\n## For the Matcher\n\nMatch.\n",
        path: "sample/SKILL.md",
      })
    ).toThrow(/must list at least one domain/);
    expect(() =>
      parseSkill({
        raw: frontmatter.replace("    domains: [sample, samples]\n", "    kind: habit\n") + "\n## For the Matcher\n\nMatch.\n",
        path: "sample/SKILL.md",
      })
    ).toThrow(/kind must be "domain" or "method"/);
  });

  it("rejects a file without frontmatter and a tool naming an unknown role", () => {
    expect(() => parseSkill({ raw: "## For the Matcher\n\nx\n", path: "p" })).toThrow(
      /frontmatter/
    );
    expect(() =>
      parseSkill({
        raw: frontmatter + "\n## For the Matcher\n\nMatch.\n",
        path: "sample/SKILL.md",
        toolsJson: JSON.stringify([
          { name: "t", description: "d", input_schema: {}, roles: ["janitor"] },
        ]),
      })
    ).toThrow(/unknown role "janitor"/);
  });
});
