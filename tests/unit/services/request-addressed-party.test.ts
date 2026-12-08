/**
 * Words in a request's addressed_to that name no party (request-service.ts,
 * addressedParty). A filer meaning "open to anyone" sometimes wrote that
 * instead of leaving the field out, and the request read "asked of Open to
 * anyone", was counted as put to a particular party and took the state
 * `addressed`. Such words are read as no party; a party's name never is.
 * A migration (*_requests_open_to_anyone.sql) corrects stored rows with the same words.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn(), requestTextMatch: vi.fn() }));

import { addressedParty } from "../../../src/services/request-service.js";
import { readdirSync, readFileSync } from "node:fs";

const NO_PARTY = [
  "Open to anyone",
  "open to anyone.",
  "  Anyone  ",
  "Anyone who can do it",
  "anyone able to run the analysis",
  "Open",
  "open to all",
  "Everyone",
  "the public",
  "None",
  "N/A",
  "n/a",
  "No one in particular",
  "Unaddressed",
  "It is open to anyone",
];

const PARTIES = [
  "OpenAI",
  "Open Philanthropy",
  "Anyone Labs Inc.",
  "The authors of the 2019 trial",
  "Nutrition Evidence (mandate)",
  "All Souls College",
  "The public health agency of Sweden",
  "Nobody's Fool Analytics",
];

describe("addressedParty", () => {
  it("reads words that mean anyone as no party", () => {
    for (const w of NO_PARTY) expect(addressedParty(w), w).toBeNull();
    expect(addressedParty("")).toBeNull();
    expect(addressedParty(null)).toBeNull();
    expect(addressedParty(undefined)).toBeNull();
  });

  it("keeps a party's name, trimmed, whatever word it starts with", () => {
    for (const w of PARTIES) expect(addressedParty(` ${w} `), w).toBe(w);
  });

  it("matches the same words as the migration that corrected stored rows", () => {
    const dir = new URL("../../../src/db/migrations/", import.meta.url);
    const file = readdirSync(dir).find((f) => f.endsWith("_requests_open_to_anyone.sql"));
    expect(file).toBeTruthy();
    const sql = readFileSync(new URL(file!, dir), "utf8");
    const pattern = /~ '(\^.*\$)';/.exec(sql)?.[1];
    expect(pattern).toBeTruthy();
    const re = new RegExp(pattern!);
    const norm = (w: string) => w.toLowerCase().replace(/[.!"'()]/g, "").replace(/\s+/g, " ").trim();
    for (const w of NO_PARTY) expect(re.test(norm(w)), w).toBe(true);
    for (const w of PARTIES) expect(re.test(norm(w)), w).toBe(false);
  });
});
