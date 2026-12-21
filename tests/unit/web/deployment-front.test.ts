import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

// The home page of a members-only deployment (#1092) names nothing of public
// Minerval's.

describe("the home page's private hero", () => {
  const page = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../../../web/app/page.tsx"),
    "utf8",
  );
  const hero = page.slice(page.indexOf("function DeploymentHero"));

  it("names no public claim and no open or public constitution", () => {
    expect(hero.length).toBeGreaterThan(0);
    expect(hero).not.toMatch(/FLAGSHIP_ID/);
    expect(hero).not.toMatch(/\bopen repository\b|public constitution/i);
    // Its ask box passes its own placeholder, so none of the rotating
    // public suggestions is shown.
    expect(hero).toMatch(/<AskInput placeholder=/);
  });
});
