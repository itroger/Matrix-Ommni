#!/usr/bin/env bun
/**
 * contracts/codegen/generate.ts
 *
 * Single-source-of-truth code generator. Reads every JSON Schema in
 * contracts/schemas/ and emits:
 *
 *   1. TypeScript Zod schemas  -> ts-stack/packages/shared-types/src/generated/contracts.ts
 *   2. Swift Codable & Sendable -> apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/GeneratedContracts.swift
 *
 * Usage:
 *   bun contracts/codegen/generate.ts           # regenerate both files
 *   bun contracts/codegen/generate.ts --check   # exit 1 if outputs are stale (CI guard)
 *
 * Supported JSON Schema subset (draft 2020-12):
 *   $defs, $ref (local + cross-file "<file>.schema.json#/$defs/<Name>"),
 *   type (string|number|integer|boolean|object|array|null, incl. nullable unions),
 *   enum (strings), const (strings), properties/required,
 *   additionalProperties (false | true | schema), items, minimum/maximum,
 *   minLength/maxLength, minItems/maxItems, format (uuid|date-time), default.
 *
 * Custom keywords:
 *   x-any           – any JSON value (TS: unknown, Swift: JSONValue)
 *   x-ts-trim       – emit Zod .trim() before length checks
 *   x-ts-strict     – emit Zod .strict() on an object schema
 *   x-swift-flat    – oneOf with const discriminator merges into one tolerant
 *                     Swift struct (used by TranscriptPart)
 *   x-swift-nested-in – emit the def as a nested Swift type inside <container>
 *   x-swift-type    – override the emitted Swift property type
 *   x-swift-ignore  – skip this def when emitting Swift (TS still emits it)
 */

import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { buildOpenAPIArtifacts } from "./openapi.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SCHEMA_DIR = join(ROOT, "contracts", "schemas");
const TS_OUT = join(ROOT, "ts-stack", "packages", "shared-types", "src", "generated", "contracts.ts");
const SWIFT_OUT = join(
  ROOT,
  "apple-stack",
  "Packages",
  "AgentCoreKit",
  "Sources",
  "AgentCoreKit",
  "GeneratedContracts.swift",
);
const OPENAPI_OUT = join(
  ROOT,
  "apple-stack",
  "Packages",
  "AgentCoreKit",
  "Sources",
  "AgentCoreKit",
  "openapi.json",
);
const OPENAPI_CONFIG_OUT = join(
  ROOT,
  "apple-stack",
  "Packages",
  "AgentCoreKit",
  "Sources",
  "AgentCoreKit",
  "openapi-generator-config.yaml",
);

type Def = Record<string, any>;
interface RegistryEntry {
  name: string;
  file: string;
  def: Def;
}

// ---------------------------------------------------------------------------
// Schema loading & $ref resolution
// ---------------------------------------------------------------------------

function loadSchemas(): Map<string, RegistryEntry> {
  const registry = new Map<string, RegistryEntry>();
  const files = readdirSync(SCHEMA_DIR)
    .filter((f) => f.endsWith(".schema.json"))
    .sort();
  for (const file of files) {
    const doc = JSON.parse(readFileSync(join(SCHEMA_DIR, file), "utf8"));
    for (const [name, def] of Object.entries(doc.$defs ?? {})) {
      if (registry.has(name)) {
        throw new Error(`Duplicate $defs name across schemas: ${name} (${file})`);
      }
      registry.set(name, { name, file, def: def as Def });
    }
  }
  return registry;
}

const REGISTRY = loadSchemas();

/** Resolves "#/$defs/X" and "<file>.schema.json#/$defs/X" to a def name. */
function resolveRef(ref: string, fromFile: string): string {
  const localMatch = ref.match(/^#\/\$defs\/(.+)$/);
  if (localMatch) return localMatch[1];
  const crossMatch = ref.match(/^([a-z-]+\.schema\.json)#\/\$defs\/(.+)$/);
  if (crossMatch) {
    const entry = REGISTRY.get(crossMatch[2]);
    if (!entry || entry.file !== crossMatch[1]) {
      throw new Error(`Unresolved cross-file $ref "${ref}" (from ${fromFile})`);
    }
    return crossMatch[2];
  }
  throw new Error(`Unsupported $ref format: "${ref}"`);
}

function refName(schema: Def, fromFile: string): string | null {
  if (typeof schema.$ref === "string") return resolveRef(schema.$ref, fromFile);
  return null;
}

/** Walks a def and returns the set of referenced def names (excluding self). */
function collectRefs(schema: Def, fromFile: string, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema) collectRefs(item, fromFile, out);
    return out;
  }
  if (typeof schema !== "object" || schema === null) return out;

  const name = refName(schema, fromFile);
  if (name) {
    out.add(name);
    return out;
  }
  for (const value of Object.values(schema)) collectRefs(value as Def, fromFile, out);
  return out;
}

/** Topologically sorts defs so TS consts are declared before first use. */
function topoSort(names: string[]): string[] {
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string) => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") throw new Error(`Cyclic $ref involving "${name}"`);
    state.set(name, "visiting");
    const entry = REGISTRY.get(name);
    if (!entry) throw new Error(`Unknown def "${name}"`);
    const refs = collectRefs(entry.def, entry.file);
    refs.delete(name); // tolerate self-references
    for (const dep of refs) {
      if (REGISTRY.has(dep)) visit(dep);
    }
    state.set(name, "done");
    order.push(name);
  };
  for (const name of names) visit(name);
  return order;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const SWIFT_KEYWORDS = new Set([
  "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
  "init", "inout", "internal", "let", "open", "operator", "private", "protocol", "public",
  "static", "struct", "subscript", "typealias", "var", "default", "case", "await", "in",
]);

function swiftPropName(name: string): string {
  return SWIFT_KEYWORDS.has(name) ? "`" + name + "`" : name;
}

function swiftCaseName(raw: string): string {
  const parts = raw.split(/[-_\s]+/).filter(Boolean);
  return parts.map((p, i) => (i === 0 ? p.toLowerCase() : p[0].toUpperCase() + p.slice(1))).join("");
}

function docLines(description?: string, indent = ""): string {
  if (!description) return "";
  return description
    .split("\n")
    .map((l) => `${indent}/// ${l.trim()}`)
    .join("\n") + "\n";
}

function isNullable(schema: Def): boolean {
  return Array.isArray(schema.type) && schema.type.includes("null");
}

function nonNull(schema: Def): Def {
  if (!Array.isArray(schema.type)) return schema;
  const types = schema.type.filter((t: string) => t !== "null");
  return { ...schema, type: types.length === 1 ? types[0] : types };
}

function defaultLiteral(value: any): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// TS (Zod) emitter
// ---------------------------------------------------------------------------

function tsBaseExpr(schema: Def, fromFile: string): string {
  const ref = refName(schema, fromFile);
  if (ref) return `${ref}Schema`;

  if (schema["x-any"]) return "z.unknown()";
  if (schema.const !== undefined) return `z.literal(${defaultLiteral(schema.const)})`;
  if (schema.enum) {
    const values = schema.enum.filter((v: unknown) => v !== null).map((v: string) => JSON.stringify(v));
    const hasNull = schema.enum.some((v: unknown) => v === null);
    // An enum that lists `null` expresses "string enum | null" (e.g. decidedByPlatform).
    return `z.enum([${values.join(", ")}])${hasNull ? ".nullable()" : ""}`;
  }
  if (schema.oneOf) {
    const branches = schema.oneOf.map((b: Def) => tsBaseExpr(b, fromFile));
    const discriminator = findDiscriminator(schema.oneOf);
    if (discriminator) {
      return `z.discriminatedUnion(${JSON.stringify(discriminator)}, [\n${branches.map((b) => "  " + b).join(",\n")}\n])`;
    }
    return `z.union([\n${branches.map((b) => "  " + b).join(",\n")}\n])`;
  }

  const base = nonNull(schema);
  switch (base.type) {
    case "string": {
      let expr = "z.string()";
      if (base.format === "uuid") expr += ".uuid()";
      if (base.format === "date-time") expr += ".datetime()";
      if (base["x-ts-trim"]) expr += ".trim()";
      if (base.minLength !== undefined) expr += `.min(${base.minLength})`;
      if (base.maxLength !== undefined) expr += `.max(${base.maxLength})`;
      return expr;
    }
    case "integer": {
      let expr = "z.number().int()";
      if (base.minimum !== undefined) expr += `.min(${base.minimum})`;
      if (base.maximum !== undefined) expr += `.max(${base.maximum})`;
      return expr;
    }
    case "number": {
      let expr = "z.number()";
      if (base.minimum !== undefined) expr += `.min(${base.minimum})`;
      if (base.maximum !== undefined) expr += `.max(${base.maximum})`;
      return expr;
    }
    case "boolean":
      return "z.boolean()";
    case "array": {
      let expr = `z.array(${tsBaseExpr(base.items, fromFile)})`;
      if (base.minItems !== undefined) expr += `.min(${base.minItems})`;
      if (base.maxItems !== undefined) expr += `.max(${base.maxItems})`;
      return expr;
    }
    case "object":
      return tsObjectExpr(base, fromFile);
    default:
      throw new Error(`Unsupported schema for TS emission in ${fromFile}: ${JSON.stringify(base)}`);
  }
}

function tsObjectExpr(schema: Def, fromFile: string): string {
  const props = Object.entries(schema.properties ?? {});
  const required = new Set(schema.required ?? []);

  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return `z.record(z.string(), ${tsBaseExpr(schema.additionalProperties as Def, fromFile)})`;
  }
  if (props.length === 0 && schema.additionalProperties !== false) {
    return "z.record(z.string(), z.unknown())";
  }
  if (props.length === 0 && schema.additionalProperties === false) {
    return "z.object({})";
  }

  const fields = props.map(([key, propSchema]) => {
    const ref = refName(propSchema, fromFile);
    let expr = tsBaseExpr(propSchema, fromFile);
    const enumCoversNull = Array.isArray(propSchema.enum) && propSchema.enum.includes(null);
    if ((isNullable(propSchema) || (ref && isNullableRefTarget(propSchema, ref))) && !enumCoversNull) {
      expr += ".nullable()";
    }
    if (required.has(key)) {
      if (propSchema.default !== undefined) {
        expr += `.default(${defaultLiteral(propSchema.default)})`;
      }
    } else if (propSchema.default !== undefined) {
      expr += `.default(${defaultLiteral(propSchema.default)})`;
    } else {
      expr += ".optional()";
    }
    return `${JSON.stringify(key)}: ${expr}`;
  });

  let expr = `z.object({\n${fields.map((f) => "  " + f).join(",\n")}\n})`;
  if (schema["x-ts-strict"]) expr += ".strict()";
  if (schema.additionalProperties === true) expr += ".passthrough()";
  return expr;
}

/** Detects a oneOf discriminator: a property that is a string const in every branch. */
function findDiscriminator(branches: Def[]): string | null {
  if (!branches.length) return null;
  const candidate = Object.keys(branches[0].properties ?? {}).find(
    (k) => typeof branches[0].properties[k].const === "string",
  );
  if (!candidate) return null;
  return branches.every((b) => typeof b.properties?.[candidate]?.const === "string") ? candidate : null;
}

/** nullable via {"$ref": X} wrapped in type:["..","null"]? Handles ["string","null"] style only. */
function isNullableRefTarget(_schema: Def, _ref: string): boolean {
  return false; // nullable refs are expressed via the schema itself in this codebase
}

function tsDocLines(description?: string): string {
  if (!description) return "";
  return `/** ${description.replace(/\n/g, " ").trim()} */\n`;
}

function tsDef(name: string, def: Def, fromFile: string): string {
  const header = tsDocLines(def.description);
  let expr: string;
  const ref = refName(def, fromFile);
  if (ref && def.default !== undefined) {
    expr = `${ref}Schema.default(${defaultLiteral(def.default)})`;
  } else if (ref) {
    expr = `${ref}Schema`;
  } else if (isNullable(def) || Array.isArray(def.type)) {
    // e.g. decidedByPlatform {"type": ["string","null"], "enum": [...]}
    expr = tsBaseExpr(nonNull(def), fromFile) + ".nullable()";
  } else {
    expr = tsBaseExpr(def, fromFile);
  }
  return `${header}export const ${name}Schema = ${expr};\nexport type ${name} = z.infer<typeof ${name}Schema>;`;
}

// ---------------------------------------------------------------------------
// Swift emitter
// ---------------------------------------------------------------------------

const SWIFT_RENAME = new Map<string, string>();

function swiftTypeFor(schema: Def, fromFile: string, opts: { optional?: boolean } = {}): string {
  if (typeof schema["x-swift-type"] === "string") return schema["x-swift-type"];

  const ref = refName(schema, fromFile);
  let type: string;
  if (ref) {
    const target = REGISTRY.get(ref)?.def;
    type = target?.["x-any"] ? "JSONValue" : SWIFT_RENAME.get(ref) ?? ref;
  } else if (schema["x-any"]) {
    type = "JSONValue";
  } else {
    const base = nonNull(schema);
    switch (base.type) {
      case "string":
        type = "String";
        break;
      case "integer":
        type = "Int";
        break;
      case "number":
        type = "Double";
        break;
      case "boolean":
        type = "Bool";
        break;
      case "array":
        type = `[${swiftTypeFor(base.items, fromFile)}]`;
        break;
      case "object": {
        const props = Object.keys(base.properties ?? {});
        if (props.length === 0 && base.additionalProperties !== false) {
          type = "[String: JSONValue]";
        } else if (base.additionalProperties && typeof base.additionalProperties === "object") {
          type = `[String: ${swiftTypeFor(base.additionalProperties as Def, fromFile)}]`;
        } else if (props.length > 0 && base.additionalProperties === true) {
          // Open object: keep the known props, ignore extras (Swift decoding drops them).
          type = "INLINE_OBJECT";
        } else {
          throw new Error(
            `Inline object types must be promoted to a $def for Swift emission (${fromFile}): ${JSON.stringify(base).slice(0, 120)}`,
          );
        }
        break;
      }
      default:
        throw new Error(`Unsupported schema for Swift type emission (${fromFile}): ${JSON.stringify(base).slice(0, 120)}`);
    }
  }
  if (isNullable(schema)) type += "?";
  if (opts.optional && !type.endsWith("?")) type += "?";
  return type;
}

interface SwiftProp {
  name: string;
  type: string;
  required: boolean;
  defaultExpr: string | null;
  description?: string;
}

function swiftPropsFor(def: Def, fromFile: string): SwiftProp[] {
  const required = new Set(def.required ?? []);
  return Object.entries(def.properties ?? {}).map(([name, propSchema]) => {
    const ref = refName(propSchema, fromFile);
    const hasDefault = propSchema.default !== undefined;
    const objectDefault =
      hasDefault && typeof propSchema.default === "object" && !Array.isArray(propSchema.default);
    // Object defaults (e.g. metadata {}) mean "absent key allowed" — Swift decodes them as optional.
    const explicitOptional = (!required.has(name) && !hasDefault) || objectDefault;
    const nullable = isNullable(propSchema);
    let type = swiftTypeFor(propSchema, fromFile, { optional: explicitOptional });
    if (nullable && !type.endsWith("?")) type += "?";

    let defaultExpr: string | null = null;
    if (explicitOptional || nullable) defaultExpr = "nil";
    else if (hasDefault) {
      const target = ref ? REGISTRY.get(ref)!.def : propSchema;
      if (ref && target.enum) defaultExpr = `.${swiftCaseName(propSchema.default)}`;
      else if (typeof propSchema.default === "string") defaultExpr = JSON.stringify(propSchema.default);
      else defaultExpr = String(propSchema.default);
    }

    return {
      name,
      type,
      required: required.has(name) && !nullable,
      defaultExpr,
      description: typeof propSchema === "object" ? propSchema.description : undefined,
    };
  });
}

function swiftStruct(name: string, def: Def, fromFile: string, nestedBodies: Map<string, string[]>): string {
  const props = swiftPropsFor(def, fromFile);
  const isIdentifiable = props.some((p) => p.name === "id" && p.required);
  const conformances = [
    "Codable",
    "Hashable",
    "Sendable",
    "Equatable",
    ...(isIdentifiable ? ["Identifiable"] : []),
  ];

  const needsCodingKeys = props.some((p) => SWIFT_KEYWORDS.has(p.name));
  const lines: string[] = [];
  lines.push(`${docLines(def.description)}public struct ${name}: ${conformances.join(", ")} {`);
  for (const nested of nestedBodies.get(name) ?? []) lines.push(nested);
  for (const p of props) {
    if (p.description) lines.push(docLines(p.description, "    "));
    lines.push(`    public let ${swiftPropName(p.name)}: ${p.type}`);
  }
  if (needsCodingKeys) {
    lines.push("");
    lines.push("    private enum CodingKeys: String, CodingKey {");
    for (const p of props) {
      lines.push(`        case ${swiftPropName(p.name)}${p.name === swiftPropName(p.name) ? "" : ` = "${p.name}"`}`);
    }
    lines.push("    }");
  }
  lines.push("");
  lines.push(`    public init(`);
  const params = props.map((p) => {
    const label = `${swiftPropName(p.name)}: ${p.type}`;
    if (p.defaultExpr) return `${label} = ${p.defaultExpr}`;
    if (!p.required) return `${label} = nil`;
    return label;
  });
  if (params.length) {
    params.forEach((param, i) => lines.push(`        ${param}${i === params.length - 1 ? "" : ","}`));
  }
  lines.push(`    ) {`);
  for (const p of props) lines.push(`        self.${swiftPropName(p.name)} = ${swiftPropName(p.name)}`);
  lines.push("    }");
  lines.push("}");
  return lines.filter((l, i) => !(l === "" && lines[i - 1] === "")).join("\n");
}

function swiftEnum(name: string, def: Def): string {
  const cases = def.enum.map((raw: string) => {
    const caseName = swiftCaseName(raw);
    return caseName === raw ? `    case ${caseName}` : `    case ${caseName} = ${JSON.stringify(raw)}`;
  });
  return `${docLines(def.description)}public enum ${name}: String, Codable, Hashable, Sendable, CaseIterable {\n${cases.join("\n")}\n}`;
}

/** Merges a const-discriminated oneOf into a single tolerant Swift struct. */
function swiftFlatStruct(name: string, def: Def, fromFile: string): string {
  const branches = def.oneOf as Def[];
  const discriminator = findDiscriminator(branches)!;
  const propOrder: string[] = [];
  const propInfo = new Map<string, { schema: Def; requiredIn: number; hasDefault: boolean }>();
  const discriminatorCases: string[] = [];

  for (const branch of branches) {
    const raw = branch.properties[discriminator].const as string;
    discriminatorCases.push(raw);
    const branchRequired = new Set(branch.required ?? []);
    for (const [key, schema] of Object.entries(branch.properties)) {
      if (key === discriminator) continue;
      if (!propOrder.includes(key)) propOrder.push(key);
      const info = propInfo.get(key) ?? { schema, requiredIn: 0, hasDefault: false };
      if (branchRequired.has(key) && schema.default === undefined) info.requiredIn += 1;
      propInfo.set(key, info);
    }
  }

  const allBranchesRequire = (key: string) => propInfo.get(key)!.requiredIn === branches.length;
  const caseDecl = discriminatorCases.map((raw) => {
    const c = swiftCaseName(raw);
    return c === raw ? `        case ${c}` : `        case ${c} = ${JSON.stringify(raw)}`;
  });

  const lines: string[] = [];
  lines.push(`${docLines(def.description)}public struct ${name}: Codable, Hashable, Sendable, Equatable {`);
  lines.push(`    public enum Kind: String, Codable, Hashable, Sendable {`);
  lines.push(...caseDecl);
  lines.push(`    }`);
  lines.push("");
  lines.push(`    public let kind: Kind`);
  for (const key of propOrder) {
    const info = propInfo.get(key)!;
    const isRequired = allBranchesRequire(key);
    const type = swiftTypeFor(info.schema, fromFile, { optional: !isRequired });
    if (info.schema.description) lines.push(docLines(info.schema.description, "    "));
    lines.push(`    public let ${swiftPropName(key)}: ${type}`);
  }
  lines.push("");
  lines.push(`    public init(`);
  const params = [`kind: Kind`, ...propOrder.map((key) => {
    const info = propInfo.get(key)!;
    const isRequired = allBranchesRequire(key);
    const type = swiftTypeFor(info.schema, fromFile, { optional: !isRequired });
    return isRequired ? `${swiftPropName(key)}: ${type}` : `${swiftPropName(key)}: ${type} = nil`;
  })];
  params.forEach((param, i) => lines.push(`        ${param}${i === params.length - 1 ? "" : ","}`));
  lines.push(`    ) {`);
  lines.push(`        self.kind = kind`);
  for (const key of propOrder) lines.push(`        self.${swiftPropName(key)} = ${swiftPropName(key)}`);
  lines.push("    }");
  lines.push("}");
  return lines.filter((l, i) => !(l === "" && lines[i - 1] === "")).join("\n");
}

function swiftDef(name: string, def: Def, fromFile: string): string {
  if (def["x-swift-ignore"]) return "";
  if (def["x-swift-nested-in"]) return ""; // emitted inside its container
  if (def["x-swift-flat"]) return swiftFlatStruct(name, def, fromFile);
  if (def["x-any"]) return ""; // JSONValue lives in the handwritten layer

  const ref = refName(def, fromFile);
  if (ref) return `public typealias ${name} = ${ref};`;

  const base = nonNull(def);
  if (base.enum) return swiftEnum(name, def);
  if (base.oneOf) throw new Error(`Swift oneOf emission requires x-swift-flat or x-swift-ignore: ${name}`);
  if (base.type === "object") return swiftStruct(name, base, fromFile, new Map());
  throw new Error(`Unsupported top-level Swift def "${name}" in ${fromFile}`);
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

function emitTS(): string {
  const order = topoSort([...REGISTRY.keys()]);
  const defs = order
    .filter((name) => name !== "OmniSSEEvent") // emitted once, below, from named branches
    .map((name) => {
      const { def, file } = REGISTRY.get(name)!;
      return tsDef(name, def, file);
    })
    .join("\n\n");

  // Named event-branch schemas + the full event union for OmniSSEEvent.
  const sseEntry = REGISTRY.get("OmniSSEEvent")!;
  const branches = sseEntry.def.oneOf as Def[];
  const branchNames = branches.map((b) => {
    const raw = b.properties.type.const as string;
    const pascal = raw
      .split(".")
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join("");
    return `${pascal}Event`;
  });

  const branchBlocks = branches.map((b, i) => {
    const fromFile = sseEntry.file;
    return tsDef(branchNames[i], b, fromFile);
  });
  const branchList = branchNames.map((n) => `${n}Schema`).join(", ");

  return `// AUTO-GENERATED FILE — DO NOT EDIT.
// Source of truth: contracts/schemas/*.json
// Regenerate with: bun contracts/codegen/generate.ts

import { z } from "zod";

${defs}

// ---------------------------------------------------------------------------
// SSE event envelope branches (from sse-events.schema.json $defs/OmniSSEEvent)
// ---------------------------------------------------------------------------

${branchBlocks.join("\n\n")}

/** Ordered zod object branches of the SSE event union (for wrapper overrides). */
export const OMNI_SSE_EVENT_BRANCH_SCHEMAS = [
${branchList
  .split(", ")
  .map((n) => `  ${n},`)
  .join("\n")}
] as const;

${docLines(REGISTRY.get("OmniSSEEvent")!.def.description)}export const OmniSSEEventSchema = z.discriminatedUnion("type", [
${branchNames.map((n) => `  ${n}Schema,`).join("\n")}
]);
export type OmniSSEEvent = z.infer<typeof OmniSSEEventSchema>;
export type OmniSSEEventType = OmniSSEEvent["type"];
`;
}

function emitSwift(): string {
  const nestedBodies = new Map<string, string[]>();
  for (const [name, { def, file }] of REGISTRY) {
    const container = def["x-swift-nested-in"];
    if (!container) continue;
    SWIFT_RENAME.set(name, def["x-swift-nested-name"] ?? name.slice(container.length));
  }
  for (const [name, { def, file }] of REGISTRY) {
    const container = def["x-swift-nested-in"];
    if (!container) continue;
    const base = nonNull(def);
    const shortName = SWIFT_RENAME.get(name)!;
    let body: string;
    if (base.enum) body = swiftEnum(shortName, base).replace(/^/, "    ");
    else body = swiftStruct(shortName, base, file, new Map())
      .split("\n")
      .map((l) => (l.length ? "    " + l : l))
      .join("\n");
    if (!nestedBodies.has(container)) nestedBodies.set(container, []);
    nestedBodies.get(container)!.push(body);
  }

  const blocks: string[] = [];
  for (const [name, { def, file }] of REGISTRY) {
    const block = swiftDef(name, def, file);
    if (block) {
      const withNested = def.type === "object" && nestedBodies.has(name)
        ? swiftStruct(name, nonNull(def), file, nestedBodies)
        : block;
      blocks.push(withNested);
    }
  }

  return `// AUTO-GENERATED FILE — DO NOT EDIT.
// Source of truth: contracts/schemas/*.json
// Regenerate with: bun contracts/codegen/generate.ts
//
// Depends on the handwritten layer in Contracts.swift for:
//   JSONValue / FormAnswerValue (tolerant JSON decoding helpers),
//   the OmniSSEEvent enum + decoding, and pure client-side logic.

import Foundation

${blocks.join("\n\n")}
`;
}

// ---------------------------------------------------------------------------
// OpenAPI document + Swift OpenAPI Generator config
// ---------------------------------------------------------------------------

function emitOpenAPI(): { documentJSON: string; configYAML: string } {
  const contractSchemas: Record<string, any> = {};
  for (const [name, entry] of REGISTRY) {
    if (entry.def["x-swift-ignore"]) continue;
    contractSchemas[name] = entry.def;
  }
  const { document, swiftTypeOverrides } = buildOpenAPIArtifacts(contractSchemas);
  const overrides = Object.entries(swiftTypeOverrides)
    .map(([schema, swiftType]) => `    ${schema}: AgentCoreKit.${swiftType}`)
    .join("\n");
  const configYAML = `# AUTO-GENERATED FILE — DO NOT EDIT.
# Source of truth: contracts/schemas/*.json + contracts/codegen/openapi.ts
# Regenerate with: bun contracts/codegen/generate.ts
generate:
  - types
  - client
accessModifier: internal
namingStrategy: idiomatic
typeOverrides:
  schemas:
${overrides}
`;
  return { documentJSON: JSON.stringify(document, null, 2) + "\n", configYAML };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const CHECK = process.argv.includes("--check");
const tsOut = emitTS();
const swiftOut = emitSwift();
const openapiOut = emitOpenAPI();

let stale = false;
for (const [path, content] of [
  [TS_OUT, tsOut],
  [SWIFT_OUT, swiftOut],
  [OPENAPI_OUT, openapiOut.documentJSON],
  [OPENAPI_CONFIG_OUT, openapiOut.configYAML],
] as const) {
  const unchanged = existsSync(path) && readFileSync(path, "utf8") === content;
  if (CHECK) {
    if (!unchanged) {
      console.error(`STALE: ${path} does not match contracts/schemas — run bun contracts/codegen/generate.ts`);
      stale = true;
    }
  } else if (!unchanged) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    console.log(`wrote ${path}`);
  }
}

if (CHECK && stale) process.exit(1);
if (!CHECK) console.log("codegen complete (TS + Swift + OpenAPI)");
