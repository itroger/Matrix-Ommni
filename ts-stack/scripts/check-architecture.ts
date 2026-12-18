#!/usr/bin/env bun
/**
 * Automated architecture constraints and regression checks for Matrix-AI.
 *
 * The checks are AST-based (TypeScript compiler API) instead of matching file
 * names or raw keywords so they stay reliable as the codebase evolves:
 *
 * 1. no-prod-test-doubles        — production `src/` may not import test tooling
 *                                  or declare Mock/Fake/Stub models/providers.
 * 2. no-direct-mastra-tables     — Matrix code/SQL may not read or write
 *                                  Mastra-owned `mastra_*` tables directly.
 * 3. no-duplicate-contract-types — generated contract names are owned by
 *                                  shared-types/src/generated/contracts.ts.
 * 4. opencode-sdk-scope          — `@opencode/*` is confined to agent-server's
 *                                  single SDK adapter module and manifest.
 * 5. mastra-compat-registry      — every compat workaround is registered with
 *                                  reason/scenario/delete-condition/tests.
 * 6. dependency-health           — no unused/phantom/dev-only prod imports,
 *                                  no module cycles, no exact duplicate bodies.
 * 7. no-custom-runtimes          — no independent Agent Loop / Workflow Engine
 *                                  (raw LLM loops or non-native workflow builders).
 *
 * Usage:
 *   bun run scripts/check-architecture.ts
 *   bun run scripts/check-architecture.ts --json
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import ts from "typescript";
import {
  MASTRA_COMPAT_MODULES,
  type MastraCompatModule,
  type MastraCompatPackage,
  VERIFIED_MASTRA_VERSIONS,
} from "../packages/agent-server/src/mastra/compat/registry.ts";

export const TS_STACK_ROOT = resolve(import.meta.dir, "..");
export const REPO_ROOT = resolve(TS_STACK_ROOT, "..");

export type ArchitectureRuleId =
  | "no-prod-test-doubles"
  | "no-direct-mastra-tables"
  | "no-duplicate-contract-types"
  | "opencode-sdk-scope"
  | "mastra-compat-registry"
  | "dependency-health"
  | "no-custom-agent-loop"
  | "no-custom-workflow-engine";

export interface ArchitectureViolation {
  rule: ArchitectureRuleId;
  file: string;
  line?: number;
  message: string;
}

export interface SourceFileRecord {
  /** POSIX path relative to `ts-stack` (or an absolute path in synthetic tests). */
  path: string;
  /** Workspace directory relative to `ts-stack`, e.g. `packages/agent-server`. */
  workspace: string;
  text: string;
  ast: ts.SourceFile;
}

export interface ImportInfo {
  specifier: string;
  names: string[];
  typeOnly: boolean;
  dynamic: boolean;
  line: number;
}

export interface TopLevelDeclaration {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable";
  line: number;
  exported: boolean;
  node: ts.Node;
}

export const GENERATED_CONTRACTS_PATH = "packages/shared-types/src/generated/contracts.ts";
export const OPENCODE_SDK_ADAPTER_PATH = "packages/agent-server/src/opencode/client/sdk.ts";
export const OPENCODE_SDK_PACKAGE_OWNER = "packages/agent-server";
export const COMPAT_DIR = "packages/agent-server/src/mastra/compat";
export const ALLOWED_WORKFLOW_PREFIXES = [
  "packages/agent-server/src/mastra/workflows/",
  "packages/agent-server/src/mastra/evals/mastra-evals.ts",
] as const;

const TEST_FRAMEWORK_MODULES = new Set([
  "bun:test",
  "vitest",
  "jest",
  "@jest/globals",
  "ai/test",
  "@ai-sdk/provider-utils/test",
]);

const RAW_LLM_PRIMITIVES = new Set([
  "streamText",
  "generateText",
  "generateObject",
  "streamObject",
]);

const LOOP_GENERATION_METHODS = new Set(["stream", "generate", "network"]);

/**
 * Matches SQL table references (not Matrix column names such as
 * `mastra_thread_id` or Mastra tool ids such as `mastra_workspace_read_file`).
 */
const SQL_MASTRA_TABLE_REF =
  /(?:from|join|into|update|delete\s+from|table|references|truncate|create\s+table|alter\s+table|drop\s+table)\s+(?:if\s+(?:not\s+)?exists\s+)?["`[]?mastra_[a-z][a-z0-9_]*["`\]]?/gi;

const TEST_DOUBLE_PATTERNS = [
  /(?:^|[a-z0-9])(?:Mock|Fake|Stub|Dummy)(?:[A-Z0-9]|$)/,
  /^(?:mock|fake|stub|dummy)(?:[A-Z0-9_]|$)/,
  /^(?:mock|fake|stub|dummy)$/i,
  /InMemory(?:LanguageModel|Model|LLM|Provider|VectorStore|Vector|Store|Agent|Engine|Database|Db)/,
];

const CUSTOM_RUNTIME_CLASS_PATTERN = /(?:AgentLoop|WorkflowEngine|WorkflowRunner)$/;

// ---------------------------------------------------------------------------
// File collection / AST helpers
// ---------------------------------------------------------------------------

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

function walkFiles(dir: string, predicate: (path: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".turbo" || entry.name === "dist") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function isProductionSource(path: string): boolean {
  return /\.(?:ts|tsx)$/.test(path) && !path.endsWith(".d.ts");
}

export function parseSourceFile(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

export function makeSourceRecord(
  path: string,
  text: string,
  workspace = path.split("/").slice(0, 2).join("/"),
): SourceFileRecord {
  return { path: toPosix(path), workspace, text, ast: parseSourceFile(path, text) };
}

export function collectProductionSourceFiles(root = TS_STACK_ROOT): SourceFileRecord[] {
  const records: SourceFileRecord[] = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const workspaceName of readdirSync(groupDir)) {
      const workspaceDir = join(groupDir, workspaceName);
      if (!statSync(workspaceDir).isDirectory()) continue;
      const srcDir = join(workspaceDir, "src");
      for (const file of walkFiles(srcDir, isProductionSource)) {
        const path = toPosix(relative(root, file));
        const workspace = `${group}/${workspaceName}`;
        records.push(makeSourceRecord(path, readFileSync(file, "utf8"), workspace));
      }
    }
  }
  return records.sort((a, b) => a.path.localeCompare(b.path));
}

function lineOf(ast: ts.SourceFile, node: ts.Node): number {
  return ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
}

export function forEachNode(node: ts.Node, callback: (node: ts.Node) => boolean | undefined): void {
  const shouldContinue = callback(node);
  if (shouldContinue === false) return;
  node.forEachChild((child) => forEachNode(child, callback));
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function declarationName(node: ts.Node): string | null {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node)
  ) {
    return node.name && ts.isIdentifier(node.name) ? node.name.text : null;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  return null;
}

export function collectImports(ast: ts.SourceFile): ImportInfo[] {
  const imports: ImportInfo[] = [];
  const pushImport = (
    specifier: string,
    names: string[],
    typeOnly: boolean,
    dynamic: boolean,
    node: ts.Node,
  ) => {
    imports.push({ specifier, names, typeOnly, dynamic, line: lineOf(ast, node) });
  };

  forEachNode(ast, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const specifier = node.moduleSpecifier.text;
      const names: string[] = [];
      let onlyTypes = Boolean(clause?.isTypeOnly);
      if (clause?.name) names.push("default");
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          names.push((element.propertyName ?? element.name).text);
        }
        if (
          !clause.isTypeOnly &&
          !clause.name &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly)
        ) {
          onlyTypes = true;
        }
      }
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        names.push("*");
      }
      pushImport(specifier, names, Boolean(clause) && onlyTypes, false, node);
      return;
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const names: string[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) names.push(element.name.text);
      }
      const onlyTypes =
        Boolean(node.isTypeOnly) ||
        Boolean(
          node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((element) => element.isTypeOnly),
        );
      pushImport(node.moduleSpecifier.text, names, onlyTypes, false, node);
      return;
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      pushImport(node.arguments[0]!.text, [], false, true, node);
    }
  });

  return imports;
}

export function collectTopLevelDeclarations(ast: ts.SourceFile): TopLevelDeclaration[] {
  const declarations: TopLevelDeclaration[] = [];
  for (const statement of ast.statements) {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      declarations.push({
        name: statement.name.text,
        kind: "function",
        line: lineOf(ast, statement),
        exported,
        node: statement,
      });
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      declarations.push({
        name: statement.name.text,
        kind: "class",
        line: lineOf(ast, statement),
        exported,
        node: statement,
      });
    } else if (ts.isInterfaceDeclaration(statement)) {
      declarations.push({
        name: statement.name.text,
        kind: "interface",
        line: lineOf(ast, statement),
        exported,
        node: statement,
      });
    } else if (ts.isTypeAliasDeclaration(statement)) {
      declarations.push({
        name: statement.name.text,
        kind: "type",
        line: lineOf(ast, statement),
        exported,
        node: statement,
      });
    } else if (ts.isEnumDeclaration(statement)) {
      declarations.push({
        name: statement.name.text,
        kind: "enum",
        line: lineOf(ast, statement),
        exported,
        node: statement,
      });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        declarations.push({
          name: declaration.name.text,
          kind: "variable",
          line: lineOf(ast, declaration),
          exported,
          node: declaration,
        });
      }
    }
  }
  return declarations;
}

// ---------------------------------------------------------------------------
// Rule 1: no production test doubles / mock models
// ---------------------------------------------------------------------------

export function checkProductionTestDoubles(file: SourceFileRecord): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  for (const info of collectImports(file.ast)) {
    if (TEST_FRAMEWORK_MODULES.has(info.specifier)) {
      violations.push({
        rule: "no-prod-test-doubles",
        file: file.path,
        line: info.line,
        message: `Production source imports test module "${info.specifier}". Move test doubles to tests/.`,
      });
    }
    if (!info.specifier.startsWith(".") && /(?:^|\/)tests?(?:\/|$)/.test(info.specifier)) {
      violations.push({
        rule: "no-prod-test-doubles",
        file: file.path,
        line: info.line,
        message: `Production source imports test helper module "${info.specifier}".`,
      });
    }
  }

  forEachNode(file.ast, (node) => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isVariableDeclaration(node)
    ) {
      const name = declarationName(node);
      if (!name) return;
      if (TEST_DOUBLE_PATTERNS.some((pattern) => pattern.test(name))) {
        violations.push({
          rule: "no-prod-test-doubles",
          file: file.path,
          line: lineOf(file.ast, node),
          message: `Production source declares test double "${name}". Move Mock/Fake/InMemory models to tests/.`,
        });
      }
    }
  });

  return violations;
}

// ---------------------------------------------------------------------------
// Rule 2: no direct Mastra internal table access
// ---------------------------------------------------------------------------

function declaredStringValues(ast: ts.SourceFile): Array<{ value: string; line: number }> {
  const values: Array<{ value: string; line: number }> = [];
  forEachNode(ast, (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      values.push({ value: node.text, line: lineOf(ast, node) });
    }
  });
  return values;
}

function sqlHasMastraTableRef(text: string): boolean {
  SQL_MASTRA_TABLE_REF.lastIndex = 0;
  return SQL_MASTRA_TABLE_REF.test(text);
}

export function checkDirectMastraTableAccess(file: SourceFileRecord): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  for (const literal of declaredStringValues(file.ast)) {
    if (sqlHasMastraTableRef(literal.value)) {
      violations.push({
        rule: "no-direct-mastra-tables",
        file: file.path,
        line: literal.line,
        message:
          "Production source queries a Mastra-owned mastra_* table directly. Use Mastra APIs or Matrix business tables instead.",
      });
    }
  }
  forEachNode(file.ast, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    const calleeName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    if (calleeName !== "pgTable" && calleeName !== "pgView") return;
    const first = node.arguments[0];
    if (first && ts.isStringLiteral(first) && /^mastra_[a-z][a-z0-9_]*$/i.test(first.text)) {
      violations.push({
        rule: "no-direct-mastra-tables",
        file: file.path,
        line: lineOf(file.ast, node),
        message: `Drizzle schema defines Mastra-owned table "${first.text}". Drizzle is only for Matrix business tables.`,
      });
    }
  });
  return violations;
}

export function checkSqlFilesForMastraTables(
  root: string,
  files: string[] = [],
): ArchitectureViolation[] {
  const sqlFiles =
    files.length > 0
      ? files
      : walkFiles(root, (path) => path.endsWith(".sql") && !/[\\/]tests?[\\/]/.test(path));
  const violations: ArchitectureViolation[] = [];
  for (const file of sqlFiles) {
    const text = readFileSync(file, "utf8");
    SQL_MASTRA_TABLE_REF.lastIndex = 0;
    for (const match of text.matchAll(SQL_MASTRA_TABLE_REF)) {
      const line = text.slice(0, match.index).split(/\r?\n/).length;
      violations.push({
        rule: "no-direct-mastra-tables",
        file: toPosix(relative(root, file)),
        line,
        message:
          "SQL migration directly defines/modifies a Mastra-owned mastra_* table. Mastra owns its storage schema.",
      });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Rule 3: no duplicate generated API contract declarations
// ---------------------------------------------------------------------------

export function collectGeneratedContractNames(root = TS_STACK_ROOT): Set<string> {
  const generatedPath = join(root, GENERATED_CONTRACTS_PATH);
  if (!existsSync(generatedPath)) return new Set();
  const ast = parseSourceFile(generatedPath, readFileSync(generatedPath, "utf8"));
  const names = new Set<string>();
  for (const declaration of collectTopLevelDeclarations(ast)) {
    names.add(declaration.name);
  }
  return names;
}

export function checkDuplicateContractTypes(
  file: SourceFileRecord,
  generatedNames: ReadonlySet<string>,
  generatedPath = GENERATED_CONTRACTS_PATH,
): ArchitectureViolation[] {
  if (file.path === generatedPath) return [];
  const violations: ArchitectureViolation[] = [];
  for (const declaration of collectTopLevelDeclarations(file.ast)) {
    if (!generatedNames.has(declaration.name)) continue;
    if (declaration.kind === "function") continue;
    violations.push({
      rule: "no-duplicate-contract-types",
      file: file.path,
      line: declaration.line,
      message: `Re-declares generated API contract "${declaration.name}". Import the generated type/schema from @matrix-agent/shared-types instead.`,
    });
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Rule 4: confine the OpenCode SDK direct dependency
// ---------------------------------------------------------------------------

export function checkOpenCodeSdkImports(
  file: SourceFileRecord,
  allowedAdapterPath = OPENCODE_SDK_ADAPTER_PATH,
): ArchitectureViolation[] {
  if (file.path === allowedAdapterPath) return [];
  const violations: ArchitectureViolation[] = [];
  for (const info of collectImports(file.ast)) {
    if (info.specifier === "@opencode" || info.specifier.startsWith("@opencode/")) {
      violations.push({
        rule: "opencode-sdk-scope",
        file: file.path,
        line: info.line,
        message: `Direct OpenCode SDK import "${info.specifier}" is only allowed in ${allowedAdapterPath}.`,
      });
    }
  }
  return violations;
}

export function checkOpenCodeSdkManifests(
  manifests: Array<{ path: string; manifest: WorkspaceManifest }>,
  owner = OPENCODE_SDK_PACKAGE_OWNER,
  allowedDependency = "@opencode/client",
): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  for (const { path, manifest } of manifests) {
    const sections = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ];
    for (const section of sections) {
      for (const dependency of Object.keys(section ?? {})) {
        if (!dependency.startsWith("@opencode/")) continue;
        if (path !== `${owner}/package.json` || dependency !== allowedDependency) {
          violations.push({
            rule: "opencode-sdk-scope",
            file: path,
            message: `OpenCode SDK dependency "${dependency}" is restricted to ${owner} (${allowedDependency}).`,
          });
        }
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Rule 5: Mastra compatibility registry completeness
// ---------------------------------------------------------------------------

export interface WorkspaceManifest {
  name?: string;
  exports?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export function checkCompatRegistryIntegrity(input: {
  root: string;
  modules?: readonly MastraCompatModule[];
  verifiedVersions?: Record<string, string>;
}): ArchitectureViolation[] {
  const root = input.root;
  const modules = input.modules ?? MASTRA_COMPAT_MODULES;
  const verifiedVersions = input.verifiedVersions ?? VERIFIED_MASTRA_VERSIONS;
  const violations: ArchitectureViolation[] = [];

  for (const [pkg, version] of Object.entries(verifiedVersions)) {
    if (!pkg.trim() || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
      violations.push({
        rule: "mastra-compat-registry",
        file: `${COMPAT_DIR}/registry.ts`,
        message: `Invalid Mastra compatibility baseline version for "${pkg}": "${version}".`,
      });
    }
  }

  const compatDir = join(root, COMPAT_DIR);
  const actualFiles = new Set(
    walkFiles(compatDir, (path) => path.endsWith(".ts"))
      .map((path) => toPosix(relative(join(root, "packages/agent-server"), path)))
      .filter(
        (path) => path !== "src/mastra/compat/index.ts" && path !== "src/mastra/compat/registry.ts",
      ),
  );
  const registeredFiles = new Set<string>();

  for (const module of modules) {
    const normalizedFile = module.file.replace(/^\.\//, "");
    registeredFiles.add(normalizedFile);
    if (!existsSync(join(root, "packages/agent-server", normalizedFile))) {
      violations.push({
        rule: "mastra-compat-registry",
        file: normalizedFile,
        message: `Compat module "${module.id}" points to a missing file "${module.file}".`,
      });
    }
    for (const field of [
      "verified",
      "reason",
      "businessScenario",
      "obsoleteWhen",
      "tests",
    ] as const) {
      if (typeof module[field] !== "string" || module[field].trim().length < 8) {
        violations.push({
          rule: "mastra-compat-registry",
          file: normalizedFile,
          message: `Compat module "${module.id}" is missing a meaningful "${field}" (version/native gap/scenario/delete condition/tests).`,
        });
      }
    }
    for (const match of module.tests.matchAll(/tests\/[A-Za-z0-9._-]+\.test\.ts/g)) {
      const testFile = join(root, "packages/agent-server", match[0]);
      if (!existsSync(testFile)) {
        violations.push({
          rule: "mastra-compat-registry",
          file: normalizedFile,
          message: `Compat module "${module.id}" references missing regression test "${match[0]}".`,
        });
      }
    }
  }

  for (const actual of [...actualFiles].sort()) {
    if (!registeredFiles.has(actual)) {
      violations.push({
        rule: "mastra-compat-registry",
        file: `packages/agent-server/${actual}`,
        message: `Compat workaround file "${actual}" is not registered in src/mastra/compat/registry.ts with verified versions, native gap, delete condition, and tests.`,
      });
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Rule 6a: dependency health (unused / phantom / dev-only production imports)
// ---------------------------------------------------------------------------

function isBuiltinPackage(specifier: string): boolean {
  return (
    specifier.startsWith("node:") ||
    specifier.startsWith("bun:") ||
    specifier === "bun" ||
    specifier.startsWith("http:") ||
    specifier.startsWith("https:") ||
    specifier.startsWith("data:")
  );
}

export function packageRootName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#")
  ) {
    return null;
  }
  if (isBuiltinPackage(specifier)) return null;
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    if (!scope || !name) return null;
    return `${scope}/${name}`;
  }
  return specifier.split("/")[0] ?? null;
}

export function extractPackageImportsFromCss(text: string): string[] {
  const roots: string[] = [];
  for (const match of text.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)) {
    const root = packageRootName(match[1]!);
    if (root) roots.push(root);
  }
  return roots;
}

export function loadWorkspaceManifests(
  root: string,
): Array<{ path: string; workspace: string; manifest: WorkspaceManifest }> {
  const manifests: Array<{ path: string; workspace: string; manifest: WorkspaceManifest }> = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const name of readdirSync(groupDir).sort()) {
      const manifestPath = join(groupDir, name, "package.json");
      if (!existsSync(manifestPath)) continue;
      manifests.push({
        path: `${group}/${name}/package.json`,
        workspace: `${group}/${name}`,
        manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as WorkspaceManifest,
      });
    }
  }
  return manifests;
}

export function checkDependencyHealth(input: {
  root: string;
  files: SourceFileRecord[];
  manifests: Array<{ path: string; manifest: WorkspaceManifest }>;
}): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  const filesByWorkspace = new Map<string, SourceFileRecord[]>();
  for (const file of input.files) {
    const list = filesByWorkspace.get(file.workspace) ?? [];
    list.push(file);
    filesByWorkspace.set(file.workspace, list);
  }

  for (const { path: manifestPath, manifest } of input.manifests) {
    const workspace = dirname(manifestPath).split(sep).join("/");
    const files = filesByWorkspace.get(workspace) ?? [];
    const workspaceDir = join(input.root, workspace);
    const dependencies = manifest.dependencies ?? {};
    const devDependencies = manifest.devDependencies ?? {};
    const optionalDependencies = manifest.optionalDependencies ?? {};
    const peerDependencies = manifest.peerDependencies ?? {};
    const declared = new Set([
      ...Object.keys(dependencies),
      ...Object.keys(devDependencies),
      ...Object.keys(optionalDependencies),
      ...Object.keys(peerDependencies),
    ]);

    const usedRoots = new Set<string>();
    const runtimeRoots = new Set<string>();
    const runtimeRootLines = new Map<string, { line: number; specifier: string }>();

    for (const file of files) {
      for (const info of collectImports(file.ast)) {
        const root = packageRootName(info.specifier);
        if (!root) continue;
        usedRoots.add(root);
        if (!info.typeOnly) {
          runtimeRoots.add(root);
          if (!runtimeRootLines.has(root)) {
            runtimeRootLines.set(root, { line: info.line, specifier: info.specifier });
          }
        }
        if (!declared.has(root)) {
          violations.push({
            rule: "dependency-health",
            file: file.path,
            line: info.line,
            message: `Production source imports undeclared package "${root}" (${info.specifier}). Add it to ${manifestPath}.`,
          });
        } else if (
          runtimeRoots.has(root) &&
          devDependencies[root] &&
          !dependencies[root] &&
          !optionalDependencies[root] &&
          !peerDependencies[root]
        ) {
          const ref = runtimeRootLines.get(root)!;
          violations.push({
            rule: "dependency-health",
            file: file.path,
            line: ref.line,
            message: `Production source imports "${root}" at runtime, but it is only declared in devDependencies of ${manifestPath}.`,
          });
        }
      }
    }

    for (const cssFile of walkFiles(join(workspaceDir, "src"), (path) => path.endsWith(".css"))) {
      for (const root of extractPackageImportsFromCss(readFileSync(cssFile, "utf8"))) {
        usedRoots.add(root);
      }
    }

    for (const dependency of Object.keys(dependencies).sort()) {
      if (!usedRoots.has(dependency)) {
        violations.push({
          rule: "dependency-health",
          file: manifestPath,
          message: `Dependency "${dependency}" is declared in dependencies but never imported by ${workspace}/src. Remove it or move it to the consuming workspace.`,
        });
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Rule 6b: circular imports
// ---------------------------------------------------------------------------

export function buildWorkspaceExports(
  manifests: Array<{ workspace: string; manifest: WorkspaceManifest }>,
): Map<string, Map<string, string>> {
  const exports = new Map<string, Map<string, string>>();
  for (const { workspace, manifest } of manifests) {
    if (!manifest.name) continue;
    const entries = new Map<string, string>();
    if (manifest.exports && typeof manifest.exports === "object") {
      for (const [key, target] of Object.entries(manifest.exports)) {
        if (typeof target === "string") {
          entries.set(key, toPosix(join(workspace, target)).replace(/^\.\//, ""));
        }
      }
    } else {
      entries.set(".", `${workspace}/src/index.ts`);
    }
    exports.set(manifest.name, entries);
  }
  return exports;
}

function resolveImportPath(
  fromPath: string,
  specifier: string,
  filesByPath: ReadonlyMap<string, SourceFileRecord>,
  workspaceExports: ReadonlyMap<string, Map<string, string>>,
): string | null {
  const candidates: string[] = [];
  if (specifier.startsWith(".")) {
    const base = toPosix(normalize(join(dirname(fromPath), specifier))).replace(/^\.\//, "");
    candidates.push(base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`);
  } else {
    const root = packageRootName(specifier);
    if (!root) return null;
    const entryMap = workspaceExports.get(root);
    if (!entryMap) return null;
    const subpath = specifier === root ? "." : `./${specifier.slice(root.length + 1)}`;
    const target = entryMap.get(subpath) ?? entryMap.get(".");
    if (target) candidates.push(target);
  }
  for (const candidate of candidates) {
    if (filesByPath.has(candidate)) return candidate;
  }
  return null;
}

export function checkModuleCycles(
  files: SourceFileRecord[],
  workspaceExports: ReadonlyMap<string, Map<string, string>> = new Map(),
): ArchitectureViolation[] {
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const edges = new Set<string>();
    for (const info of collectImports(file.ast)) {
      if (info.typeOnly || info.dynamic) continue;
      const target = resolveImportPath(file.path, info.specifier, filesByPath, workspaceExports);
      if (target && target !== file.path) edges.add(target);
    }
    graph.set(file.path, [...edges].sort());
  }

  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles = new Map<string, string[]>();

  const visit = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 0) {
        visit(next);
      } else if (nextState === 1) {
        const cycle = stack.slice(stack.indexOf(next));
        let minIndex = 0;
        for (let i = 1; i < cycle.length; i++) {
          if (cycle[i]! < cycle[minIndex]!) minIndex = i;
        }
        const rotated = [...cycle.slice(minIndex), ...cycle.slice(0, minIndex)];
        cycles.set(rotated.join(" -> "), rotated);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of [...graph.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) visit(node);
  }

  return [...cycles.values()].map((cycle) => ({
    rule: "dependency-health" as const,
    file: cycle[0]!,
    message: `Circular runtime import cycle: ${[...cycle, cycle[0]!].join(" -> ")}.`,
  }));
}

// ---------------------------------------------------------------------------
// Rule 6c: exact duplicate function bodies
// ---------------------------------------------------------------------------

const DUPLICATE_BODY_MIN_TOKENS = 80;

function normalizedTokenStream(node: ts.Node): string[] {
  const text = node.getText();
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  while (true) {
    const kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (
      kind === ts.SyntaxKind.WhitespaceTrivia ||
      kind === ts.SyntaxKind.NewLineTrivia ||
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue;
    }
    tokens.push(`${kind}:${scanner.getTokenText()}`);
  }
  return tokens;
}

function functionBodyNode(declaration: TopLevelDeclaration): ts.Node | null {
  if (declaration.kind === "function" && ts.isFunctionDeclaration(declaration.node)) {
    return declaration.node.body ?? null;
  }
  if (declaration.kind === "variable" && ts.isVariableDeclaration(declaration.node)) {
    const initializer = declaration.node.initializer;
    if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
      return initializer.body;
    }
  }
  return null;
}

export function checkDuplicateFunctionBodies(files: SourceFileRecord[]): ArchitectureViolation[] {
  const groups = new Map<
    string,
    Array<{ file: string; line: number; name: string; tokenCount: number }>
  >();

  for (const file of files) {
    for (const declaration of collectTopLevelDeclarations(file.ast)) {
      if (declaration.kind !== "function" && declaration.kind !== "variable") continue;
      const body = functionBodyNode(declaration);
      if (!body) continue;
      const tokens = normalizedTokenStream(body);
      if (tokens.length < DUPLICATE_BODY_MIN_TOKENS) continue;
      const hash = createHash("sha256").update(tokens.join("\u0000")).digest("hex");
      const group = groups.get(hash) ?? [];
      group.push({
        file: file.path,
        line: declaration.line,
        name: declaration.name,
        tokenCount: tokens.length,
      });
      groups.set(hash, group);
    }
  }

  const violations: ArchitectureViolation[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0]!;
    for (const duplicate of group.slice(1)) {
      violations.push({
        rule: "dependency-health",
        file: duplicate.file,
        line: duplicate.line,
        message: `Function "${duplicate.name}" duplicates "${first.name}" (${first.file}:${first.line}, ${duplicate.tokenCount} normalized tokens). Extract/share one implementation.`,
      });
    }
  }
  return violations.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`));
}

// ---------------------------------------------------------------------------
// Rule 7: no independent Agent Loop / Workflow Engine
// ---------------------------------------------------------------------------

function isAllowedWorkflowModule(path: string): boolean {
  return ALLOWED_WORKFLOW_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix,
  );
}

export function checkCustomRuntimeBoundaries(file: SourceFileRecord): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];

  for (const info of collectImports(file.ast)) {
    const rawGenerationImport =
      (info.specifier === "ai" ||
        info.specifier.startsWith("ai/") ||
        info.specifier.startsWith("@ai-sdk/") ||
        info.specifier === "@mastra/core" ||
        info.specifier.startsWith("@mastra/core/")) &&
      info.names.some((name) => RAW_LLM_PRIMITIVES.has(name));
    if (rawGenerationImport) {
      violations.push({
        rule: "no-custom-agent-loop",
        file: file.path,
        line: info.line,
        message: `Raw generation primitive import (${info.names.join(", ")}) from "${info.specifier}" is forbidden. Use Mastra Agent.stream()/generate() instead of a custom Agent Loop.`,
      });
    }

    if (info.names.some((name) => name === "createWorkflow" || name === "createStep")) {
      if (info.specifier !== "@mastra/core/workflows") {
        violations.push({
          rule: "no-custom-workflow-engine",
          file: file.path,
          line: info.line,
          message: `Workflow primitives must come from native "@mastra/core/workflows", not "${info.specifier}".`,
        });
      } else if (!isAllowedWorkflowModule(file.path)) {
        violations.push({
          rule: "no-custom-workflow-engine",
          file: file.path,
          line: info.line,
          message:
            "Native createWorkflow/createStep are only allowed in registered Mastra workflows (src/mastra/workflows/* or eval batch workflow).",
        });
      }
    }
  }

  for (const declaration of collectTopLevelDeclarations(file.ast)) {
    if (declaration.kind === "class" && CUSTOM_RUNTIME_CLASS_PATTERN.test(declaration.name)) {
      violations.push({
        rule: declaration.name.endsWith("WorkflowEngine")
          ? "no-custom-workflow-engine"
          : "no-custom-agent-loop",
        file: file.path,
        line: declaration.line,
        message: `Declares custom runtime class "${declaration.name}". Use Mastra Agent/Workflow primitives instead of adding an independent loop/engine.`,
      });
    }
  }

  forEachNode(file.ast, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "createWorkflow" ||
        node.expression.name.text === "createStep") &&
      !isAllowedWorkflowModule(file.path)
    ) {
      violations.push({
        rule: "no-custom-workflow-engine",
        file: file.path,
        line: lineOf(file.ast, node),
        message: `Custom workflow builder call "${node.expression.name.text}()" is only allowed in registered Mastra workflow modules.`,
      });
    }

    if (
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      forEachNode(node, (inner) => {
        if (!ts.isCallExpression(inner)) return;
        const callee = inner.expression;
        let primitive: string | null = null;
        if (ts.isIdentifier(callee) && RAW_LLM_PRIMITIVES.has(callee.text)) {
          primitive = callee.text;
        } else if (
          ts.isPropertyAccessExpression(callee) &&
          LOOP_GENERATION_METHODS.has(callee.name.text)
        ) {
          primitive = `.${callee.name.text}()`;
        }
        if (primitive) {
          violations.push({
            rule: "no-custom-agent-loop",
            file: file.path,
            line: lineOf(file.ast, inner),
            message: `Loop directly invokes generation primitive ${primitive}. Use Mastra Agent/Workflow orchestration instead of hand-rolling an Agent Loop.`,
          });
        }
      });
    }
  });

  return violations;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ArchitectureCheckOptions {
  root?: string;
  repoRoot?: string;
  files?: SourceFileRecord[];
  compatModules?: readonly MastraCompatModule[];
  verifiedVersions?: Record<MastraCompatPackage, string>;
}

export function runArchitectureChecks(
  options: ArchitectureCheckOptions = {},
): ArchitectureViolation[] {
  const root = options.root ?? TS_STACK_ROOT;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const files = options.files ?? collectProductionSourceFiles(root);
  const generatedNames = collectGeneratedContractNames(root);
  const manifests = loadWorkspaceManifests(root);

  const violations: ArchitectureViolation[] = [];
  for (const file of files) {
    violations.push(
      ...checkProductionTestDoubles(file),
      ...checkDirectMastraTableAccess(file),
      ...checkDuplicateContractTypes(file, generatedNames),
      ...checkOpenCodeSdkImports(file),
      ...checkCustomRuntimeBoundaries(file),
    );
  }

  violations.push(
    ...checkSqlFilesForMastraTables(repoRoot),
    ...checkOpenCodeSdkManifests(manifests),
    ...checkCompatRegistryIntegrity({
      root,
      modules: options.compatModules,
      verifiedVersions: options.verifiedVersions,
    }),
    ...checkDependencyHealth({ root, files, manifests }),
    ...checkModuleCycles(files, buildWorkspaceExports(manifests)),
    ...checkDuplicateFunctionBodies(files),
  );

  return violations;
}

function formatViolation(violation: ArchitectureViolation): string {
  const location = violation.line ? `${violation.file}:${violation.line}` : violation.file;
  return `[${violation.rule}] ${location}: ${violation.message}`;
}

if (import.meta.main) {
  const json = process.argv.includes("--json");
  const violations = runArchitectureChecks();
  if (json) {
    console.log(JSON.stringify({ ok: violations.length === 0, violations }, null, 2));
  } else if (violations.length === 0) {
    console.log("Architecture checks passed (all rules satisfied).");
  } else {
    console.error(`Architecture checks failed with ${violations.length} violation(s):`);
    const grouped = new Map<ArchitectureRuleId, ArchitectureViolation[]>();
    for (const violation of violations) {
      const list = grouped.get(violation.rule) ?? [];
      list.push(violation);
      grouped.set(violation.rule, list);
    }
    for (const [rule, items] of grouped) {
      console.error(`\n${rule}:`);
      for (const item of items) console.error(`  - ${formatViolation(item)}`);
    }
  }
  if (violations.length > 0) process.exit(1);
}
