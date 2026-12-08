import { describe, it, expect } from "vitest";
import { normalizeAddresseeIdentifier, requestAddress, type AddresseeRow } from "../../../src/services/request-addressee.js";

describe("normalizeAddresseeIdentifier", () => {
  it("keeps each form as one canonical string", () => {
    expect(normalizeAddresseeIdentifier("https://orcid.org/0000-0002-1825-0097")).toBe("orcid:0000-0002-1825-0097");
    expect(normalizeAddresseeIdentifier("orcid:0000000218250097")).toBe("orcid:0000-0002-1825-0097");
    expect(normalizeAddresseeIdentifier("https://ror.org/05DXPS055")).toBe("ror:05dxps055");
    expect(normalizeAddresseeIdentifier("https://doi.org/10.1000/ABC")).toBe("doi:10.1000/abc");
    expect(normalizeAddresseeIdentifier("domain:Example.org")).toBe("domain:example.org");
    expect(normalizeAddresseeIdentifier("https://www.example.org/about")).toBe("domain:example.org");
    expect(normalizeAddresseeIdentifier("  ")).toBeNull();
    expect(normalizeAddresseeIdentifier(undefined)).toBeNull();
  });

  it("refuses what is none of them, and an ORCID whose check digit is wrong", () => {
    expect(() => normalizeAddresseeIdentifier("orcid:0000-0002-1825-0098")).toThrow(/check digit/);
    expect(() => normalizeAddresseeIdentifier("ror:nope")).toThrow(/not one of the forms/);
    expect(() => normalizeAddresseeIdentifier("the pathology archives")).toThrow(/not one of the forms/);
  });
});

const ROW: AddresseeRow = {
  id: "r",
  addressed_to: "Josiah Carberry",
  asked_of_face_id: null,
  addressee_identifier: "orcid:0000-0002-1825-0097",
  addressee_account_id: null,
  addressee_resolved_id: null,
  addressee_resolved_name: null,
  addressee_resolved_kind: null,
  addressee_party_name: null,
};

describe("requestAddress", () => {
  it("is absent for a request open to anyone, or one addressed by a published mandate", () => {
    expect(requestAddress({ ...ROW, addressed_to: null, addressee_identifier: null }, [])).toBeUndefined();
    expect(requestAddress({ ...ROW, asked_of_face_id: "f" }, [])).toBeUndefined();
  });

  it("says a party outside Minerval may not know of it until someone says they sent it", () => {
    const a = requestAddress(ROW, [])!;
    expect(a).toMatchObject({ kind: "outside", on_minerval: false, identifier: "orcid:0000-0002-1825-0097" });
    expect(a.in_words).toBe(
      "Asked of Josiah Carberry (ORCID 0000-0002-1825-0097), not on Minerval. Nobody has said they sent it to them, so they may not know of it."
    );
    const sent = requestAddress(ROW, [{ by: "Ada", account_id: "a", channel: "email", at: new Date("2026-12-01T00:00:00Z") }])!;
    expect(sent.in_words).toContain("Ada said on 2026-12-01 that they sent it to them by email.");
  });

  it("says an account reached by a verified domain is on Minerval", () => {
    const a = requestAddress(
      {
        ...ROW,
        addressed_to: "The plant's operator",
        addressee_identifier: "domain:plant.example.org",
        addressee_resolved_id: "o",
        addressee_resolved_name: "Plant operator",
        addressee_resolved_kind: "organization",
      },
      []
    )!;
    expect(a).toMatchObject({ kind: "organization", on_minerval: true, account_id: "o", linked_by_domain: true });
    expect(a.in_words).toContain("by the domain plant.example.org, which Plant operator has since verified here");
  });
});
