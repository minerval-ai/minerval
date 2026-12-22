/**
 * The JSON Schema a view carries (constitution §II.6, #1807), and the check
 * that its content matches it. Pure: nothing here reads the graph.
 *
 * A schema is JSON Schema 2020-12 in the keywords KEYWORDS names, with one
 * keyword of the graph's own: `"x-minerval-node": true` (or a list of node
 * kinds) marks a place that holds a node. The Steward writes `{"$node":
 * "<uuid>"}` there. A read fills the place in with the node as the graph
 * holds it (services/view-service.ts), and the schema as served (servedSchema)
 * describes the filled-in value, so the content a site reads validates
 * against the schema it reads with any validator.
 *
 * Checked by a walker of our own and not by a library, because anyone may
 * propose a schema and it is checked in the server's own process. A general
 * validator can be held for as long as its author likes, by a regular
 * expression that backtracks or by references that double at each step. Here
 * `pattern` is not taken, and a check stops at MAX_CHECK_STEPS. A keyword
 * outside the subset is refused by name, never ignored, since a schema that
 * says something nobody checks would be relied on for it.
 * tests/unit/schemas/view-schema.test.ts holds the walker to ajv's answers.
 */
import { NODE_KINDS, type NodeKind } from "./kinds.js";
import { KindError } from "../services/node-kind.js";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** The keyword that marks a place holding a node. */
export const NODE_KEYWORD = "x-minerval-node";
/** The key of a node as the Steward writes it: {"$node": "<uuid>"}. */
export const NODE_REF_KEY = "$node";
/** The name the node's shape takes among a served schema's $defs. */
export const NODE_DEF = "minerval_node";
const DIALECT = "https://json-schema.org/draft/2020-12/schema";

/**
 * The most a schema may hold: the Contribution Reviewer reads it whole with
 * the proposal, as it does a proposer's material (ARTIFACT_MATERIAL_MAX_CHARS).
 */
export const VIEW_SCHEMA_MAX_CHARS = 60_000;

/**
 * How far one check may go: each schema applied to each value is a step. It
 * bounds how long a schema can hold the server's process, which no budget
 * prices, and is far above what a large view needs (a grid of 10,000 cells
 * takes some tens of thousands).
 */
export const MAX_CHECK_STEPS = 2_000_000;
/** How deep a value may nest, so that the walk cannot exhaust the stack. */
const MAX_DEPTH = 200;
/** How many failures a refusal lists: enough to act on in one go. */
const MAX_FAILURES = 25;

const ANNOTATIONS = new Set(["title", "description", "$comment", "examples", "default", "deprecated"]);
const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const FORMATS = ["date", "date-time", "uri", "uuid"] as const;

type Check = (value: Json, at: string) => void;
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

const count: Check = (v, at) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new KindError(`${at} is a whole number, zero or more.`);
};
const figure: Check = (v, at) => {
  if (typeof v !== "number") throw new KindError(`${at} is a number.`);
};
const names: Check = (v, at) => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new KindError(`${at} is a list of names.`);
};
const oneOfWords = (words: readonly string[]): Check => (v, at) => {
  const given = Array.isArray(v) ? v : [v];
  if (given.length === 0 || given.some((x) => !words.includes(x as string))) {
    throw new KindError(`${at} is one of ${words.join(", ")}.`);
  }
};

/**
 * Keywords whose value is no schema, each with what its value must be.
 * `multipleOf` is not among them: validators disagree on whether 0.3 is a
 * multiple of 0.1, and what is served has to pass in any of them.
 */
const PLAIN: Record<string, Check> = {
  type: oneOfWords(TYPES),
  enum: (v, at) => {
    if (!Array.isArray(v) || v.length === 0) throw new KindError(`${at} is a list of the values allowed.`);
  },
  const: () => {},
  required: names,
  minProperties: count,
  maxProperties: count,
  minItems: count,
  maxItems: count,
  minLength: count,
  maxLength: count,
  uniqueItems: (v, at) => {
    if (typeof v !== "boolean") throw new KindError(`${at} is true or false.`);
  },
  minimum: figure,
  maximum: figure,
  exclusiveMinimum: figure,
  exclusiveMaximum: figure,
  format: (v, at) => {
    if (!(FORMATS as readonly unknown[]).includes(v)) {
      throw new KindError(`${at}: the formats checked are ${FORMATS.join(", ")}. Say any other form in the description.`);
    }
  },
};
/** Keywords whose value is one schema, a list of schemas, or schemas by name. */
const ONE = ["items", "additionalProperties", "propertyNames"];
const MANY = ["allOf", "anyOf", "oneOf", "prefixItems"];
const NAMED = ["properties", "$defs"];

/** Keywords that apply schemas to the value itself, or say nothing of it. */
const APPLIED_IN_PLACE = new Set(["allOf", "anyOf", "oneOf", "$ref", "$defs", "$schema"]);

/** Every keyword a view's schema may use, for a tool's description and a refusal. */
export const KEYWORDS: readonly string[] = [
  ...Object.keys(PLAIN), ...ONE, ...MANY, ...NAMED, "$ref", "$schema", ...ANNOTATIONS, NODE_KEYWORD,
];

/** One step of a JSON Pointer, escaped. */
const step = (key: string | number): string => `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;

const LOCAL_REF = /^#(?:\/\$defs\/([^/]+))?$/;

/** The schema a local reference names. */
function resolveRef(root: Json, ref: string): Json | undefined {
  const m = LOCAL_REF.exec(ref);
  if (!m) return undefined;
  if (m[1] === undefined) return root;
  let name: string;
  try {
    name = decodeURIComponent(m[1]).replace(/~1/g, "/").replace(/~0/g, "~");
  } catch {
    return undefined;
  }
  const defs = isObject(root) ? root.$defs : undefined;
  return isObject(defs) && has(defs, name) ? defs[name] : undefined;
}

/** Check a schema, with the refusal written for whoever sent it. Returns it typed. */
export function parseViewSchema(raw: unknown): JsonObject {
  if (!isObject(raw)) throw new KindError("A view's schema is a JSON Schema object.");
  let text: string;
  try {
    text = JSON.stringify(raw);
  } catch {
    throw new KindError("A view's schema nests too deeply to read.");
  }
  if (text.length > VIEW_SCHEMA_MAX_CHARS) {
    throw new KindError(
      `A view's schema holds at most ${VIEW_SCHEMA_MAX_CHARS} characters, since a reviewer reads it whole; this one has ${text.length}.`
    );
  }
  const root = raw as JsonObject;
  if (root.$schema !== undefined && String(root.$schema).replace(/#$/, "") !== DIALECT) {
    throw new KindError(`$schema: a view's schema is JSON Schema 2020-12 (${DIALECT}), or leaves $schema out.`);
  }
  const walk = (s: Json, at: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new KindError("A view's schema nests too deeply to read.");
    if (typeof s === "boolean") return;
    if (!isObject(s)) throw new KindError(`${at || "/"} is a schema: an object, true or false.`);
    if (has(s, NODE_KEYWORD)) {
      const kinds = s[NODE_KEYWORD];
      if (kinds !== true) oneOfWords(NODE_KINDS)(kinds as Json, `${at}${step(NODE_KEYWORD)}, where it is not true,`);
      const beside = Object.keys(s).filter((k) => k !== NODE_KEYWORD && !ANNOTATIONS.has(k));
      if (beside.length > 0) {
        throw new KindError(
          `${at || "/"} marks a place for a node, whose shape the graph gives, and takes no ${beside.join(" or ")} beside it. ` +
            `A place that may hold no node is anyOf the marked schema and {"type": "null"}.`
        );
      }
      return;
    }
    for (const [key, value] of Object.entries(s)) {
      const here = `${at}${step(key)}`;
      if (ANNOTATIONS.has(key)) continue;
      if (key === "$schema") {
        if (at !== "") throw new KindError(`${here}: $schema stands only at the top.`);
      } else if (has(PLAIN, key)) PLAIN[key]!(value, here);
      else if (ONE.includes(key)) walk(value, here, depth + 1);
      else if (MANY.includes(key)) {
        if (!Array.isArray(value) || value.length === 0) throw new KindError(`${here} is a list of schemas.`);
        value.forEach((v, i) => walk(v, `${here}/${i}`, depth + 1));
      } else if (NAMED.includes(key)) {
        if (!isObject(value)) throw new KindError(`${here} is schemas by name.`);
        if (key === "$defs") {
          if (at !== "") throw new KindError(`${here}: $defs stands only at the top.`);
          if (has(value, NODE_DEF)) throw new KindError(`${here}: ${NODE_DEF} is the graph's own name; choose another.`);
        }
        for (const [name, v] of Object.entries(value)) {
          if (key === "properties" && name === NODE_REF_KEY) {
            throw new KindError(`${here}: ${NODE_REF_KEY} is how a node is written; mark its place with "${NODE_KEYWORD}": true.`);
          }
          walk(v, `${here}${step(name)}`, depth + 1);
        }
      } else if (key === "$ref") {
        if (typeof value !== "string" || resolveRef(root, value) === undefined) {
          throw new KindError(`${here} names a schema this one holds: "#" or "#/$defs/<name>".`);
        }
      } else {
        throw new KindError(
          `${here}: "${key}" is not among the keywords a view's schema may use (${KEYWORDS.join(", ")}). ` +
            "A keyword nothing checks would be relied on for what it says; put it in a description."
        );
      }
    }
  };
  walk(root, "", 0);
  refuseEndlessRefs(root);
  return root;
}

/** Refuse a schema that applies itself to the same value for ever: {"$ref": "#"} and its longer forms. */
function refuseEndlessRefs(root: JsonObject): void {
  const open = new Set<Json>();
  const closed = new Set<Json>();
  const visit = (s: Json): void => {
    if (!isObject(s) || closed.has(s)) return;
    if (open.has(s)) throw new KindError("The schema refers to itself with nothing between: no value could be checked against it.");
    open.add(s);
    if (typeof s.$ref === "string") visit(resolveRef(root, s.$ref)!);
    for (const key of ["allOf", "anyOf", "oneOf"]) if (Array.isArray(s[key])) (s[key] as Json[]).forEach(visit);
    open.delete(s);
    closed.add(s);
  };
  const everySchema = (s: Json): void => {
    if (!isObject(s) || has(s, NODE_KEYWORD)) return;
    visit(s);
    for (const key of ONE) if (has(s, key)) everySchema(s[key]!);
    for (const key of MANY) if (Array.isArray(s[key])) (s[key] as Json[]).forEach(everySchema);
    for (const key of NAMED) if (isObject(s[key])) Object.values(s[key] as JsonObject).forEach(everySchema);
  };
  everySchema(root);
}

// ---------------------------------------------------------------------------
// Nodes in content
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rebuild content with each {"$node": id} replaced by what `fill` gives for it. */
export function mapNodes(content: Json, fill: (id: string, at: string) => Json): Json {
  const walk = (v: Json, at: string, depth: number): Json => {
    if (depth > MAX_DEPTH) throw new KindError("The content nests too deeply to read.");
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${at}/${i}`, depth + 1));
    if (!isObject(v)) return v;
    if (has(v, NODE_REF_KEY)) {
      const id = v[NODE_REF_KEY];
      if (Object.keys(v).length !== 1 || typeof id !== "string" || !UUID.test(id)) {
        throw new KindError(`${at || "/"}: a node is written {"${NODE_REF_KEY}": "<uuid>"}, with nothing beside it.`);
      }
      return fill(id.toLowerCase(), at);
    }
    // fromEntries defines each key as its own, whatever it is called.
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, `${at}${step(k)}`, depth + 1)]));
  };
  return walk(content, "", 0);
}

/** The nodes content names, each once. */
export function nodesIn(content: Json): string[] {
  const ids = new Set<string>();
  mapNodes(content, (id) => (ids.add(id), null));
  return [...ids];
}

/** A node as a view serves it: its words and the graph's judgment of it. */
export interface ViewNode {
  id: string;
  /** The id the view was written with, where that node was merged into this one. */
  resolved_from: { id: string; stance_relation: string | null } | null;
  kind: NodeKind | null;
  text: string | null;
  state: string;
  url: string;
  /** A claim's. */
  status: string | null;
  credence: number | null;
  /** A quantity's. */
  estimate: Json;
  unit: Json;
  /** A question's. */
  standing: string | null;
  /** An artifact's. */
  fidelity: string | null;
}

/** ViewNode, as JSON Schema: every judgment may be absent or change, so none is fixed. */
const nodeShape = (): JsonObject => ({
  title: "A node of the graph",
  description:
    "Filled in when the view is read, with the graph's own judgment of the node. status and credence are a claim's, estimate and unit a quantity's, standing a question's, fidelity an artifact's; each is null where the node has none.",
  type: "object",
  required: ["id", "kind", "text", "state", "url", "status", "credence", "estimate", "unit", "standing", "fidelity", "resolved_from"],
  properties: {
    id: { type: "string" },
    resolved_from: {
      type: ["object", "null"],
      description:
        "Set where the node the view named was merged into this one. stance_relation opposed means it was merged with its negation, so the judgment here is of the opposite of what the view named.",
    },
    kind: { enum: [...NODE_KINDS, null] },
    text: { type: ["string", "null"] },
    state: { type: "string", description: "active, or why the node no longer stands." },
    url: { type: "string" },
    status: { type: ["string", "null"] },
    credence: { type: ["number", "null"] },
    estimate: {},
    unit: {},
    standing: { type: ["string", "null"] },
    fidelity: { type: ["string", "null"] },
  },
});

/** The schema as a reader is given it: standard JSON Schema, a node's place described by what fills it. */
export function servedSchema(schema: JsonObject): JsonObject {
  let holdsNodes = false;
  /** Whether a schema can take a node at the place it is applied to. */
  const takesNode = (s: Json, seen: Set<Json> = new Set()): boolean => {
    if (!isObject(s) || seen.has(s)) return false;
    seen.add(s);
    if (has(s, NODE_KEYWORD)) return true;
    if (typeof s.$ref === "string" && takesNode(resolveRef(schema, s.$ref)!, seen)) return true;
    return ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(s[k]) && (s[k] as Json[]).some((x) => takesNode(x, seen)));
  };
  const walk = (s: Json): Json => {
    if (!isObject(s)) return s;
    if (has(s, NODE_KEYWORD)) {
      holdsNodes = true;
      return { ...s, $ref: `#/$defs/${NODE_DEF}` };
    }
    return Object.fromEntries(
      Object.entries(s).map(([key, v]): [string, Json] => {
        if (ONE.includes(key)) return [key, walk(v)];
        // One of a node or another form: the node's shape alone does not say
        // which, so a reader is told "any of", which the content also meets.
        if (key === "oneOf" && Array.isArray(v) && s.anyOf === undefined && v.some((x) => takesNode(x))) return ["anyOf", v.map(walk)];
        if (key === "oneOf" && Array.isArray(v) && v.some((x) => takesNode(x))) return ["$comment", "One of several forms, a node among them."];
        if (MANY.includes(key) && Array.isArray(v)) return [key, v.map(walk)];
        if (NAMED.includes(key) && isObject(v)) {
          return [key, Object.fromEntries(Object.entries(v).map(([n, x]) => [n, walk(x)]))];
        }
        return [key, v];
      })
    );
  };
  const out = walk(schema) as JsonObject;
  if (holdsNodes) out.$defs = { ...((out.$defs as JsonObject | undefined) ?? {}), [NODE_DEF]: nodeShape() };
  return { $schema: DIALECT, ...out };
}

// ---------------------------------------------------------------------------
// Checking content
// ---------------------------------------------------------------------------

/**
 * A value as text that is equal exactly when two values are the same JSON,
 * whatever the order of their keys. Kept for each value while a check runs,
 * so that asking again at each of its steps costs nothing.
 */
function canonicalizer(): (v: Json) => string {
  const kept = new WeakMap<object, string>();
  const canonical = (v: Json): string => {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    const known = kept.get(v);
    if (known !== undefined) return known;
    const text = Array.isArray(v)
      ? `[${v.map(canonical).join(",")}]`
      : `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k]!)}`)
          .join(",")}}`;
    kept.set(v, text);
    return text;
  };
  return canonical;
}

/** The values an enum allows, for a refusal: the first of them where they are many. */
const valuesInWords = (list: Json[]): string =>
  `${list.slice(0, 20).map((v) => JSON.stringify(v).slice(0, 80)).join(", ")}${list.length > 20 ? `, and ${list.length - 20} more` : ""}`;

function typeOf(v: Json): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
function isDay(v: string): boolean {
  const m = DAY.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return mo >= 1 && mo <= 12 && d >= 1 && d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
}
function matchesFormat(format: string, v: string): boolean {
  if (format === "date") return isDay(v);
  if (format === "uuid") return UUID.test(v);
  if (format === "date-time") {
    const m = /^(.{10})[Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/.exec(v);
    return !!m && isDay(m[1]!);
  }
  // An absolute address in the characters RFC 3986 allows, so that a strict validator takes it too.
  return /^[a-z][a-z0-9+.-]*:(?:[a-z0-9\-._~:/?@!$&'()*+,;=]|%[0-9a-f]{2})+(?:#(?:[a-z0-9\-._~:/?@!$&'()*+,;=]|%[0-9a-f]{2})*)?$/i.test(v) && URL.canParse(v);
}

/** The value standing at a node's place while content is checked. */
export interface FilledNode {
  kind: NodeKind | null;
}

/**
 * Check content against its schema. `content` is as a reader is given it,
 * each node filled in, and `nodes` holds those filled-in values, so that a
 * node's place takes a node and nothing else, and a node stands nowhere the
 * schema does not mark. Returns what fails, each with its path; empty when
 * the content matches.
 */
export function checkContent(schema: JsonObject, content: Json, nodes: ReadonlyMap<Json, FilledNode>): string[] {
  let steps = 0;
  const placed = new Set<Json>();
  const canonical = canonicalizer();
  const allowed = new WeakMap<object, Set<string>>();
  const isOneOf = (list: Json[], v: Json): boolean => {
    if (!allowed.has(list)) allowed.set(list, new Set(list.map(canonical)));
    return allowed.get(list)!.has(canonical(v));
  };

  const check = (s: Json, v: Json, at: string, depth: number): string[] => {
    steps += 1;
    if (steps > MAX_CHECK_STEPS) {
      throw new KindError("Checking the content against the schema takes too long: the schema's anyOf, oneOf, allOf or $ref multiply.");
    }
    if (depth > MAX_DEPTH) throw new KindError("The schema and the content nest too deeply to check.");
    if (s === true) return [];
    const where = at || "/";
    if (s === false) return [`${where}: nothing may stand here`];
    const o = s as JsonObject;
    const out: string[] = [];

    if (has(o, NODE_KEYWORD)) {
      const node = nodes.get(v);
      if (!node) return [`${where}: a node stands here, written {"${NODE_REF_KEY}": "<uuid>"}`];
      const kinds = o[NODE_KEYWORD];
      if (kinds !== true) {
        const asked = Array.isArray(kinds) ? kinds : [kinds!];
        if (!asked.includes(node.kind)) return [`${where}: the node is a ${node.kind}, and the schema asks for a ${asked.join(" or ")}`];
      }
      placed.add(v);
      return [];
    }

    if (nodes.has(v)) {
      // A node's judgment moves with the graph, so a schema that spoke of its
      // parts could match today and not tomorrow. Only the mark describes it.
      const says = Object.keys(o).filter((k) => !ANNOTATIONS.has(k) && !APPLIED_IN_PLACE.has(k));
      if (says.length > 0) return [`${where}: a node stands here, and only "${NODE_KEYWORD}" describes one, not ${says.join(" or ")}`];
    }

    const type = typeOf(v);
    if (o.type !== undefined) {
      const types = (Array.isArray(o.type) ? o.type : [o.type]) as string[];
      if (!types.includes(type) && !(types.includes("integer") && Number.isInteger(v))) {
        return [`${where}: is ${type}, and the schema asks for ${types.join(" or ")}`];
      }
    }
    if (o.enum !== undefined && !isOneOf(o.enum as Json[], v)) out.push(`${where}: is not one of ${valuesInWords(o.enum as Json[])}`);
    if (has(o, "const") && canonical(o.const!) !== canonical(v)) out.push(`${where}: is not ${JSON.stringify(o.const)}`);

    if (typeof v === "string") {
      const length = [...v].length;
      if (o.minLength !== undefined && length < (o.minLength as number)) out.push(`${where}: is shorter than ${o.minLength} characters`);
      if (o.maxLength !== undefined && length > (o.maxLength as number)) out.push(`${where}: is longer than ${o.maxLength} characters`);
      if (o.format !== undefined && !matchesFormat(o.format as string, v)) out.push(`${where}: is not a ${o.format}`);
    }
    if (typeof v === "number") {
      if (o.minimum !== undefined && v < (o.minimum as number)) out.push(`${where}: is below ${o.minimum}`);
      if (o.maximum !== undefined && v > (o.maximum as number)) out.push(`${where}: is above ${o.maximum}`);
      if (o.exclusiveMinimum !== undefined && v <= (o.exclusiveMinimum as number)) out.push(`${where}: is not above ${o.exclusiveMinimum}`);
      if (o.exclusiveMaximum !== undefined && v >= (o.exclusiveMaximum as number)) out.push(`${where}: is not below ${o.exclusiveMaximum}`);
    }
    if (Array.isArray(v)) {
      if (o.minItems !== undefined && v.length < (o.minItems as number)) out.push(`${where}: has fewer than ${o.minItems} items`);
      if (o.maxItems !== undefined && v.length > (o.maxItems as number)) out.push(`${where}: has more than ${o.maxItems} items`);
      if (o.uniqueItems === true && new Set(v.map(canonical)).size !== v.length) out.push(`${where}: holds the same item twice`);
      const first = (o.prefixItems as Json[] | undefined) ?? [];
      v.forEach((x, i) => {
        const of = i < first.length ? first[i] : o.items;
        if (of !== undefined) out.push(...check(of, x, `${at}/${i}`, depth + 1));
      });
    }
    if (isObject(v)) {
      const keys = Object.keys(v);
      if (o.minProperties !== undefined && keys.length < (o.minProperties as number)) out.push(`${where}: has fewer than ${o.minProperties} properties`);
      if (o.maxProperties !== undefined && keys.length > (o.maxProperties as number)) out.push(`${where}: has more than ${o.maxProperties} properties`);
      for (const r of (o.required as string[] | undefined) ?? []) if (!has(v, r)) out.push(`${where}: lacks ${JSON.stringify(r)}`);
      const known = (o.properties as JsonObject | undefined) ?? {};
      for (const k of keys) {
        const here = `${at}${step(k)}`;
        if (o.propertyNames !== undefined && check(o.propertyNames, k, "", depth + 1).length > 0) {
          out.push(`${here}: ${JSON.stringify(k)} is not a name the schema allows here`);
        }
        if (has(known, k)) out.push(...check(known[k]!, v[k]!, here, depth + 1));
        else if (o.additionalProperties === false) out.push(`${here}: the schema names no such property`);
        else if (o.additionalProperties !== undefined) out.push(...check(o.additionalProperties, v[k]!, here, depth + 1));
      }
    }

    if (o.$ref !== undefined) out.push(...check(resolveRef(schema, o.$ref as string)!, v, at, depth + 1));
    for (const sub of (o.allOf as Json[] | undefined) ?? []) out.push(...check(sub, v, at, depth + 1));
    if (o.anyOf !== undefined) {
      const tried = (o.anyOf as Json[]).map((sub) => check(sub, v, at, depth + 1));
      if (!tried.some((f) => f.length === 0)) {
        // The branch that came nearest says most about what is wrong.
        const nearest = tried.reduce((a, b) => (b.length < a.length ? b : a));
        out.push(`${where}: matches none of the forms anyOf allows; the nearest fails with: ${nearest.slice(0, 3).join("; ")}`);
      }
    }
    if (o.oneOf !== undefined) {
      const matched = (o.oneOf as Json[]).filter((sub) => check(sub, v, at, depth + 1).length === 0).length;
      if (matched !== 1) out.push(`${where}: matches ${matched} of the forms oneOf allows, and must match exactly one`);
    }
    return out;
  };

  const failures = check(schema, content, "", 0);
  if (failures.length === 0) {
    // The content matches; a node still stands only where the schema says one does.
    const find = (v: Json, at: string): void => {
      if (nodes.has(v)) {
        if (!placed.has(v)) failures.push(`${at || "/"}: a node stands where the schema marks no place for one ("${NODE_KEYWORD}": true)`);
      } else if (Array.isArray(v)) v.forEach((x, i) => find(x, `${at}/${i}`));
      else if (isObject(v)) for (const [k, x] of Object.entries(v)) find(x, `${at}${step(k)}`);
    };
    find(content, "");
  }
  return failures.length > MAX_FAILURES
    ? [...failures.slice(0, MAX_FAILURES), `and ${failures.length - MAX_FAILURES} more`]
    : failures;
}

// ---------------------------------------------------------------------------
// Edits, and a schema in a line
// ---------------------------------------------------------------------------

/** One change to content: set the value at a JSON Pointer, or remove it. */
export interface ContentEdit {
  path: string;
  value?: Json;
  remove?: boolean;
}

/** Apply edits in order to a copy of the content. Setting "/-" at the end of a list's path adds to it. */
export function applyContentEdits(content: Json, edits: ContentEdit[]): Json {
  let root = structuredClone(content);
  edits.forEach((e, i) => {
    const fail = (why: string): never => {
      throw new KindError(`Edit ${i + 1} (${e.path || "the whole"}): ${why}`);
    };
    if (typeof e.path !== "string" || (e.path !== "" && !e.path.startsWith("/"))) fail('path is a JSON Pointer such as "/states/AR/status".');
    if (e.remove !== true && e.value === undefined) fail("give the value to set, or remove: true.");
    if (e.remove === true && e.value !== undefined) fail("give the value to set, or remove: true, and not both.");
    if (e.path === "") {
      if (e.remove) fail("the whole content cannot be removed.");
      root = structuredClone(e.value!);
      return;
    }
    const keys = e.path.slice(1).split("/").map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
    const last = keys.pop()!;
    let into: Json = root;
    for (const k of keys) {
      const next: Json | undefined = Array.isArray(into)
        ? /^\d+$/.test(k) ? into[Number(k)] : undefined
        : isObject(into) && has(into, k) ? into[k] : undefined;
      if (next === undefined) fail(`the content holds nothing at "${k}".`);
      into = next!;
    }
    if (Array.isArray(into)) {
      if (last === "-" && !e.remove) into.push(structuredClone(e.value!));
      else {
        const at = /^\d+$/.test(last) ? Number(last) : -1;
        if (at < 0 || at >= into.length) fail(`the list holds no item "${last}"; "-" adds one at its end.`);
        if (e.remove) into.splice(at, 1);
        else into[at] = structuredClone(e.value!);
      }
    } else if (isObject(into)) {
      if (e.remove) {
        if (!has(into, last)) fail(`the content holds nothing at "${last}".`);
        delete into[last];
      } else {
        Object.defineProperty(into, last, { value: structuredClone(e.value!), enumerable: true, configurable: true, writable: true });
      }
    } else fail("the value above it holds no parts.");
  });
  return root;
}

/** The most of a schema's outline the Matcher is shown, beside each of several candidates. */
const OUTLINE_MAX_CHARS = 1_500;

/** What a schema holds, a line for each place, for a reader who does not need its detail. */
export function schemaOutline(schema: JsonObject): string {
  const lines: string[] = [];
  const seen = new Set<Json>();
  let steps = 0;
  const walk = (s: Json, at: string): void => {
    // The steps end a schema whose references multiply without naming anything.
    steps += 1;
    if (!isObject(s) || seen.has(s) || lines.length > 200 || steps > 5_000) return;
    seen.add(s);
    if (has(s, NODE_KEYWORD)) {
      lines.push(`${at || "the whole"}: ${s[NODE_KEYWORD] === true ? "node" : [s[NODE_KEYWORD]].flat().join(" or ")}`);
    } else {
      const says = s.enum ? `one of ${JSON.stringify(s.enum)}` : s.type && s.type !== "object" && s.type !== "array" ? [s.type].flat().join(" or ") : null;
      if (says) lines.push(`${at || "the whole"}: ${says}`);
      if (typeof s.$ref === "string") walk(resolveRef(schema, s.$ref) ?? null, at);
      if (isObject(s.properties)) for (const [k, v] of Object.entries(s.properties)) walk(v, at ? `${at}.${k}` : k);
      if (has(s, "additionalProperties")) walk(s.additionalProperties!, `${at}.*`);
      if (has(s, "items")) walk(s.items!, `${at}[]`);
      for (const key of MANY) if (Array.isArray(s[key])) (s[key] as Json[]).forEach((x) => walk(x, at));
    }
    seen.delete(s);
  };
  walk(schema, "");
  const text = lines.join("; ");
  return text.length > OUTLINE_MAX_CHARS ? `${text.slice(0, OUTLINE_MAX_CHARS)}…` : text;
}
