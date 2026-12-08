/**
 * read_arxiv_source as callers get it (GET /arxiv/source; figure-tools.ts,
 * readArxivSourceAsText): the same archive and windows as the agents' tool,
 * with every answer as text.
 */
import { describe, it, expect, vi } from "vitest";

// A 1x1 PNG.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex"
);

vi.mock("../../../src/services/paper-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/services/paper-files.js")>();
  return {
    ...actual,
    fetchArxivSource: async (id: string) =>
      id === "0000.00000"
        ? { ok: false, problem: "arXiv holds no source for 0000.00000, only a PDF." }
        : {
            ok: true,
            id: "2401.01234",
            archive: {
              skipped: 0,
              truncated: false,
              files: [
                { name: "main.tex", bytes: Buffer.from("\\section{Results} 42.0 \\pm 0.3"), kind: "text" },
                { name: "fig/plot.png", bytes: PNG, kind: "image" },
              ],
            },
          },
  };
});

const { readArxivSourceAsText } = await import("../../../src/llm/tools/figure-tools.js");

describe("readArxivSourceAsText", () => {
  it("lists the archive's files", async () => {
    const out = JSON.parse(await readArxivSourceAsText({ arxiv_id: "2401.01234" }));
    expect(out).toMatchObject({ ok: true, arxiv_id: "2401.01234", files: 2 });
    expect(out.listing).toContain("main.tex");
    expect(out.listing).toContain("fig/plot.png");
  });

  it("reads a text file", async () => {
    const out = JSON.parse(await readArxivSourceAsText({ arxiv_id: "2401.01234", file: "main.tex" }));
    expect(out).toMatchObject({ ok: true, kind: "text", file: "main.tex" });
    expect(out.text).toContain("42.0");
  });

  it("describes an image rather than returning it", async () => {
    const out = JSON.parse(await readArxivSourceAsText({ arxiv_id: "2401.01234", file: "plot.png" }));
    expect(out.ok).toBe(false);
    expect(out.problem).toMatch(/is an image \(image\/png, 1 by 1 px\)/);
    expect(out.problem).not.toMatch(/model/);
  });

  it("passes on what arXiv lacks", async () => {
    const out = JSON.parse(await readArxivSourceAsText({ arxiv_id: "0000.00000" }));
    expect(out).toMatchObject({ ok: false, problem: expect.stringMatching(/only a PDF/) });
  });
});
