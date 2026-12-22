import { beforeEach, describe, expect, it, vi } from "vitest";

/** The embedder's failures are the operator's to hear of, once (2026-12-21). */

const h = vi.hoisted(() => ({ create: vi.fn(), note: vi.fn(async () => null), key: "sk-test" }));

vi.mock("openai", () => ({
  default: class {
    embeddings = { create: h.create };
  },
}));
vi.mock("../../../src/config.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/config.js")>()),
  loadConfig: () => ({ openaiApiKey: h.key }),
}));
vi.mock("../../../src/llm/provider-clearance.js", () => ({ assertProviderCleared: vi.fn(async () => undefined) }));
vi.mock("../../../src/services/deployment-fault-service.js", () => ({
  EMBEDDINGS_PROVIDER: "embeddings",
  noteDeploymentFault: h.note,
}));

import { errorProvider } from "../../../src/llm/errors.js";
import { platformFaultOf } from "../../../src/services/deployment-fault.js";
import { generateEmbedding } from "../../../src/services/embedding-service.js";

beforeEach(() => {
  h.create.mockReset();
  h.note.mockClear();
  h.key = "sk-test";
});

describe("a failing embedder", () => {
  it("records an account out of credits under its provider and rethrows the error unchanged", async () => {
    const err = Object.assign(new Error("429 You have no credits remaining."), { status: 429 });
    h.create.mockRejectedValueOnce(err);
    await expect(generateEmbedding("x")).rejects.toBe(err);
    expect(h.note).toHaveBeenCalledWith(err, { surface: "an embedding for the platform" });
    expect(errorProvider(err)).toBe("embeddings");
  });

  it("records nothing for a rate limit, which passes on its own", async () => {
    h.create.mockRejectedValueOnce(Object.assign(new Error("429 Rate limit reached"), { status: 429 }));
    await expect(generateEmbedding("x")).rejects.toThrow("Rate limit");
    expect(h.note).not.toHaveBeenCalled();
  });

  it("reads a missing key as how the deployment is set up, not as a fault", async () => {
    h.key = "";
    const err = await generateEmbedding("x").catch((e) => e);
    expect(err.name).toBe("EmbeddingsNotConfiguredError");
    expect(platformFaultOf(err)).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
  });
});
