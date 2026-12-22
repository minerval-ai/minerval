/**
 * A view's schema and the check of its content (src/schemas/view-schema.ts,
 * #1807). The walker is ours, so it is held to a general validator's
 * answers: ajv, which Fastify brings.
 */
import { describe, it, expect } from "vitest";
import Ajv2020Module from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import {
  applyContentEdits,
  checkContent,
  mapNodes,
  nodesIn,
  parseViewSchema,
  schemaOutline,
  servedSchema,
  VIEW_SCHEMA_MAX_CHARS,
  type FilledNode,
  type Json,
  type JsonObject,
} from "../../../src/schemas/view-schema.js";
import { proposedArtifactSchema } from "../../../src/schemas/kinds.js";

const Ajv2020 = (Ajv2020Module as unknown as { default: typeof Ajv2020Module }).default ?? Ajv2020Module;
const addFormats = (addFormatsModule as unknown as { default: typeof addFormatsModule }).default ?? addFormatsModule;
// One instance for the file: making one compiles the meta-schema.
const ajv = new Ajv2020({ strict: false, ownProperties: true });
addFormats(ajv);
/** ajv's answer for a schema, compiled once for all the values asked about. */
function ajvFor(schema: Json): (data: Json) => boolean {
  const validate = ajv.compile(schema as object);
  return (data) => validate(data) as boolean;
}
const ajvAccepts = (schema: Json, data: Json): boolean => ajvFor(schema)(data);
const accepts = (schema: JsonObject, data: Json) => checkContent(parseViewSchema(schema), data, new Map()).length === 0;

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NODE = "x-minerval-node";
const served = (id: string, kind: string) => ({
  id, kind, text: "words", state: "active", url: `https://example.org/claims/${id}`, status: null, credence: null,
  estimate: null, unit: null, standing: null, fidelity: null, resolved_from: null,
});
/** Content as a write checks it: each node filled in. */
function fill(content: Json, kinds: Record<string, "claim" | "question"> = { [A]: "claim", [B]: "question" }) {
  const nodes = new Map<Json, FilledNode>();
  const data = mapNodes(content, (id) => {
    const v = served(id, kinds[id]!) as unknown as JsonObject;
    nodes.set(v, { kind: kinds[id]! });
    return v;
  });
  return { data, nodes };
}
const failures = (schema: JsonObject, content: Json) => {
  const { data, nodes } = fill(content);
  return checkContent(parseViewSchema(schema), data, nodes);
};

describe("the walker agrees with ajv", () => {
  const values: Json[] = [
    null, true, false, 0, 1, -1, 1.5, 3, 1e21, "", "a", "abc", "héllo", "😀😀", "2024-02-29", "2023-02-29", "2024-02-29T10:00:00Z",
    "https://example.org/a", "https://example.org/a%20b?q=1#top", "https://example.org/é", "https://example.org/a b", "mailto:a@example.org", "not a uri", A, [], [1], [1, 1], [1, "a", null], [{ a: 1 }, { a: 1 }], [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    {}, { a: 1 }, { a: "x", b: 2 }, { a: null }, { b: [1, 2] }, { a: { a: { a: 1 } } },
  ];
  const schemas: Json[] = [
    { type: "object" }, { type: ["string", "null"] }, { type: "integer" }, { type: "number", minimum: 0, maximum: 2 },
    { exclusiveMinimum: 0, exclusiveMaximum: 3 }, { minLength: 2, maxLength: 3 }, { enum: [1, "a", { a: 1 }, null] },
    { const: { b: 2, a: 1 } }, { const: null }, { required: ["a"] }, { required: ["constructor"] }, { properties: { a: { type: "string" } } },
    { properties: { a: true }, additionalProperties: false }, { additionalProperties: { type: "integer" } },
    { propertyNames: { maxLength: 1 } }, { propertyNames: { enum: ["a", "b"] } }, { minProperties: 1, maxProperties: 1 },
    { items: { type: "integer" } }, { prefixItems: [{ type: "integer" }], items: { type: "string" } }, { prefixItems: [true, false] },
    { uniqueItems: true }, { minItems: 1, maxItems: 2 }, { format: "date" }, { format: "date-time" }, { format: "uuid" }, { format: "uri" },
    { anyOf: [{ type: "string" }, { minimum: 1 }] }, { oneOf: [{ type: "integer" }, { type: "number" }] }, { allOf: [{ minLength: 1 }, { maxLength: 1 }] },
    { $defs: { t: { properties: { a: { $ref: "#/$defs/t" } }, additionalProperties: false } }, $ref: "#/$defs/t" },
    { properties: { a: { $ref: "#" } }, type: ["object", "integer"] }, { items: false }, { not_checked: 1 },
  ];
  it.each(schemas.slice(0, -1).map((s) => [JSON.stringify(s), s] as const))("%s", (_name, schema) => {
    const theirs = ajvFor(schema);
    for (const v of values) expect(accepts(schema as JsonObject, v), JSON.stringify(v)).toBe(theirs(v));
  });

  // ajv compares with fast-deep-equal, which such a name breaks.
  it("and takes a name every object inherits as a name", () => {
    expect(accepts({ required: ["constructor"] }, {})).toBe(false);
    expect(accepts({ required: ["toString"] }, { toString: "x" })).toBe(true);
    expect(accepts({ const: { toString: "x" } }, { toString: "x" })).toBe(true);
    expect(accepts({ properties: { a: {} }, additionalProperties: false }, { constructor: 1 })).toBe(false);
  });

  it("on schemas made at random", () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    const make = (depth: number): JsonObject => {
      const s = { ...(schemas[rnd(schemas.length - 4)] as JsonObject) };
      delete s.$ref; delete s.$defs;
      if (depth > 0) {
        const k = rnd(5);
        if (k === 0) s.anyOf = [make(depth - 1), make(depth - 1)];
        if (k === 1) s.oneOf = [make(depth - 1), make(depth - 1)];
        if (k === 2) s.properties = { a: make(depth - 1) };
        if (k === 3) s.items = make(depth - 1);
        if (k === 4) s.allOf = [make(depth - 1)];
      }
      return s;
    };
    for (let i = 0; i < 400; i++) {
      const s = make(3);
      const theirs = ajvFor(s);
      const differ = values.filter((v) => accepts(s, v) !== theirs(v));
      expect(differ, JSON.stringify(s)).toEqual([]);
    }
  });
});

describe("a schema", () => {
  const refused = (s: unknown) => {
    try {
      parseViewSchema(s);
    } catch (err) {
      return (err as Error).message;
    }
    return null;
  };
  it("uses the keywords that are checked, and is refused by name for another", () => {
    expect(refused({ type: "string", pattern: "^(a+)+$" })).toMatch(/\/pattern: "pattern" is not among/);
    expect(refused({ properties: { a: { not: {} } } })).toMatch(/\/properties\/a\/not/);
    expect(refused({ format: "email" })).toMatch(/date, date-time, uri, uuid/);
    expect(refused({ multipleOf: 0.1 })).toMatch(/multipleOf/);
    expect(refused({ type: "date" })).toMatch(/\/type is one of/);
    expect(refused({ minLength: -1 })).toMatch(/whole number/);
    expect(refused({ $schema: "http://json-schema.org/draft-07/schema#" })).toMatch(/2020-12/);
    expect(refused([])).toMatch(/JSON Schema object/);
    // A property may be named as a keyword is.
    expect(refused({ properties: { pattern: { type: "string" }, constructor: { type: "string" } } })).toBeNull();
  });
  it("refers only within itself, and never to itself with nothing between", () => {
    expect(refused({ $ref: "https://example.org/schema.json" })).toMatch(/names a schema this one holds/);
    expect(refused({ $ref: "#/$defs/none" })).toMatch(/names a schema this one holds/);
    expect(refused({ $ref: "#/$defs/constructor", $defs: {} })).toMatch(/names a schema this one holds/);
    expect(refused({ $ref: "#" })).toMatch(/refers to itself/);
    expect(refused({ $defs: { a: { anyOf: [{ $ref: "#/$defs/b" }] }, b: { $ref: "#/$defs/a" } } })).toMatch(/refers to itself/);
  });
  it("is at most what a reviewer reads whole, and nests no deeper than can be walked", () => {
    expect(refused({ description: "x".repeat(VIEW_SCHEMA_MAX_CHARS) })).toMatch(/at most 60000 characters/);
    let deep: Json = {};
    for (let i = 0; i < 5000; i++) deep = { items: deep };
    expect(refused(deep)).toMatch(/too deeply/);
  });
  it("whose references multiply is stopped, not run to its end", () => {
    const $defs: JsonObject = { d0: { type: "integer" } };
    for (let i = 1; i <= 40; i++) $defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
    const s = parseViewSchema({ $defs, $ref: "#/$defs/d40" });
    expect(() => checkContent(s, 1, new Map())).toThrow(/takes too long/);
    expect(schemaOutline(s).length).toBeLessThanOrEqual(1_501);
  });
  it("is checked on a proposal, and may be left out of one", () => {
    expect(proposedArtifactSchema.safeParse({ subtype: "view" }).success).toBe(true);
    expect(proposedArtifactSchema.safeParse({ subtype: "view", parts: { json_schema: { type: "object" } } }).success).toBe(true);
    const bad = proposedArtifactSchema.safeParse({ subtype: "view", parts: { json_schema: { pattern: "a" } } });
    expect(bad.success ? "" : bad.error.issues[0]!.message).toMatch(/pattern/);
    expect(proposedArtifactSchema.safeParse({ subtype: "view", material: { body: "x" } }).success).toBe(false);
  });
});

describe("a node in content", () => {
  const states: JsonObject = {
    type: "object",
    propertyNames: { enum: ["AR", "BR"] },
    additionalProperties: {
      type: "object",
      required: ["finding"],
      additionalProperties: false,
      properties: { finding: { anyOf: [{ [NODE]: "claim" }, { type: "null" }] }, note: { type: "string" } },
    },
  };
  it("stands where the schema marks a place, and nowhere else", () => {
    expect(failures(states, { AR: { finding: { $node: A } }, BR: { finding: null } })).toEqual([]);
    expect(failures(states, { AR: { finding: { $node: B } } }).join()).toMatch(/\/AR\/finding.*asks for a claim/);
    expect(failures(states, { AR: { finding: null, note: { $node: A } } }).join()).toMatch(/\/AR\/note/);
    expect(failures({}, { x: { $node: A } }).join()).toMatch(/\/x: a node stands where the schema marks no place/);
    expect(failures(states, { AR: { finding: "a claim" } }).join()).toMatch(/\{"\$node": "<uuid>"\}/);
  });
  it("cannot be imitated by content shaped like one", () => {
    expect(failures({ [NODE]: true }, served(A, "claim") as unknown as Json)).toHaveLength(1);
  });
  it("is described by its mark alone, since its judgment moves", () => {
    expect(failures({ allOf: [{ [NODE]: true }, { properties: { status: { const: null } } }] }, { $node: A }).join()).toMatch(/only "x-minerval-node" describes one/);
    expect(() => parseViewSchema({ [NODE]: true, type: "object" })).toThrow(/takes no type beside it/);
    expect(() => parseViewSchema({ [NODE]: ["fact"] })).toThrow(/claim, quantity, question, artifact/);
  });
  it("is written with nothing beside it", () => {
    expect(() => nodesIn({ $node: A, text: "mine" })).toThrow(/nothing beside it/);
    expect(() => nodesIn({ $node: "x" })).toThrow(/a node is written/);
    expect(nodesIn([{ $node: A }, { b: { $node: A.toUpperCase() } }])).toEqual([A]);
  });
  it("is served in a form any validator checks, whatever its judgment has become", () => {
    const either: JsonObject = { oneOf: [{ [NODE]: "claim" }, { [NODE]: "question" }, { type: "object", required: ["why"] }] };
    for (const [schema, content] of [
      [states, { AR: { finding: { $node: A } }, BR: { finding: null } }],
      [either, { $node: A }],
      [either, { why: "none was found" }],
      [{ type: "array", uniqueItems: true, items: { $ref: "#/$defs/n" }, $defs: { n: { [NODE]: true } } }, [{ $node: A }, { $node: B }]],
    ] as Array<[JsonObject, Json]>) {
      const { data, nodes } = fill(content);
      expect(checkContent(parseViewSchema(schema), data, nodes)).toEqual([]);
      expect(ajvAccepts(servedSchema(schema), data)).toBe(true);
      const moved = mapNodes(content, (id) => ({
        ...served(id, "claim"), status: "contradicted", credence: 0.02, state: "merged", resolved_from: { id, stance_relation: "opposed" },
      }));
      expect(ajvAccepts(servedSchema(schema), moved)).toBe(true);
    }
    expect(ajvAccepts(servedSchema(states), { AR: { finding: "x" } })).toBe(false);
  });
});

describe("edits", () => {
  it("set, add and remove at a pointer, in order, and leave what they were given alone", () => {
    const was: Json = { rows: [1, 2], "a/b": { c: 1 } };
    expect(
      applyContentEdits(was, [{ path: "/rows/-", value: 3 }, { path: "/rows/0", remove: true }, { path: "/a~1b/c", value: null }, { path: "/new", value: {} }])
    ).toEqual({ rows: [2, 3], "a/b": { c: null }, new: {} });
    expect(was).toEqual({ rows: [1, 2], "a/b": { c: 1 } });
  });
  it("say which one failed", () => {
    expect(() => applyContentEdits({ a: 1 }, [{ path: "/a", value: 2 }, { path: "/b/c", value: 1 }])).toThrow(/Edit 2 .*nothing at "b"/);
    expect(() => applyContentEdits([], [{ path: "/0", remove: true }])).toThrow(/no item "0"/);
    expect(() => applyContentEdits({}, [{ path: "/a" }])).toThrow(/value to set/);
  });
  it("cannot reach an object's prototype", () => {
    const out = applyContentEdits({}, [{ path: "/__proto__", value: { polluted: true } }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(out as object)).toEqual(["__proto__"]);
    expect(() => applyContentEdits({}, [{ path: "/constructor/prototype/x", value: 1 }])).toThrow(/nothing at "constructor"/);
  });
});

it("a schema's outline names its places", () => {
  expect(schemaOutline({ properties: { states: { additionalProperties: { properties: { status: { enum: ["filed", "none"] }, finding: { [NODE]: "claim" } } } } } })).toBe(
    'states.*.status: one of ["filed","none"]; states.*.finding: claim'
  );
});
