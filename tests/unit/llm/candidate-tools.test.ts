/**
 * get_candidate says which of three things happened (#1823): the id asked
 * with is malformed, nothing with that id can be a candidate, or the read
 * itself failed. The first and the last used to read as the second.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getCandidate = vi.hoisted(() => vi.fn());
vi.mock("../../../src/services/request-matching-service.js", () => ({ getCandidate, searchCandidates: vi.fn() }));

import { createCandidateTools, GET_CANDIDATE_TOOL } from "../../../src/llm/tools/candidate-tools.js";

const ID = "11111111-1111-4111-8111-111111111111";
const shown = vi.fn();
const read = async (input: Record<string, unknown>) =>
  JSON.parse((await createCandidateTools({ onShown: shown }).execute(GET_CANDIDATE_TOOL, input))!) as { error?: string };

beforeEach(() => {
  getCandidate.mockReset();
  shown.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("get_candidate", () => {
  it("names a malformed id or request_id, and reads nothing", async () => {
    expect((await read({ kind: "account", id: ID, request_id: "11111111-1111" })).error).toMatch(/^request_id "11111111-1111" is not a well-formed id/);
    expect((await read({ kind: "account", id: "abc" })).error).toMatch(/^id "abc" is not a well-formed id/);
    expect((await read({ kind: "account" })).error).toMatch(/^id "" is not a well-formed id: no id was given/);
    expect(getCandidate).not.toHaveBeenCalled();
  });

  it("reads a fault as a fault, without the database's words", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    getCandidate.mockRejectedValue(new Error('relation "contributors" does not exist at 10.0.3.7:5432'));
    const { error } = await read({ kind: "account", id: ID });
    expect(error).toMatch(/fault on the platform's side/);
    expect(error).not.toMatch(/No account|contributors|10\.0\.3\.7/);
    expect(logged).toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
  });

  it("says when there is no such candidate, and returns one there is", async () => {
    getCandidate.mockResolvedValueOnce(null);
    expect((await read({ kind: "mandate", id: ID })).error).toBe(`No mandate ${ID} on this graph that can be read as a candidate: there is none, or it has ended or spent its budget.`);
    getCandidate.mockResolvedValueOnce({ kind: "mandate", id: ID, name: "M", note: null, work: [] });
    expect(await read({ kind: "mandate", id: ID, request_id: " " })).toMatchObject({ id: ID, name: "M" });
    expect(getCandidate).toHaveBeenLastCalledWith("mandate", ID, null);
    expect(shown).toHaveBeenCalledWith("mandate", ID);
  });
});
