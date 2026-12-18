/**
 * Minimal ephemeral TypeScript LanguageService worker for `project_lsp`.
 * Intentionally capped to `definition` and `references` on explicitly supplied
 * JS/TS snapshots (`noLib: true`, no filesystem traversal, no diagnostics/rename).
 * Uses a fixed internal message payload instead of an LSP protocol layer;
 * repo-wide semantic analysis and multi-language LSP belong in OpenCode.
 */
import ts from "typescript";

interface WorkerFile {
  path: string;
  text: string;
}

interface WorkerRequest {
  files: WorkerFile[];
  path: string;
  line: number;
  column: number;
  query: "definition" | "references";
}

interface WorkerMatch {
  path: string;
  line: number;
  column: number;
}

const port = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: { ok: true; matches: WorkerMatch[] } | { ok: false; error: string }): void;
};

const files = new Map<string, string>();
const service = ts.createLanguageService({
  getCompilationSettings: () => ({
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
  }),
  getCurrentDirectory: () => "/",
  getDefaultLibFileName: () => "",
  getScriptFileNames: () => [...files.keys()],
  getScriptVersion: () => "1",
  getScriptSnapshot: (path) =>
    files.has(path) ? ts.ScriptSnapshot.fromString(files.get(path)!) : undefined,
  fileExists: (path) => files.has(path),
  readFile: (path) => files.get(path),
});

function lookup(request: WorkerRequest): WorkerMatch[] {
  files.clear();
  for (const file of request.files) files.set(`/${file.path}`, file.text);
  const path = `/${request.path}`;
  const program = service.getProgram();
  const source = program?.getSourceFile(path);
  if (!program || !source) throw new Error("Invalid source position");
  const start = source.getLineStarts()[request.line];
  if (start === undefined || request.column > source.getLineEndOfPosition(start) - start) {
    throw new Error("Invalid source position");
  }
  const offset = start + request.column;
  const matches =
    request.query === "references"
      ? service.getReferencesAtPosition(path, offset)
      : service.getDefinitionAtPosition(path, offset);
  const result: WorkerMatch[] = [];
  for (const { fileName, textSpan } of (matches ?? []).slice(0, 81)) {
    const target = program.getSourceFile(fileName);
    if (!target) continue;
    const position = target.getLineAndCharacterOfPosition(textSpan.start);
    result.push({
      path: fileName.startsWith("/") ? fileName.slice(1) : fileName,
      line: position.line + 1,
      column: position.character + 1,
    });
  }
  return result;
}

port.onmessage = (event) => {
  try {
    port.postMessage({ ok: true, matches: lookup(event.data) });
  } catch (error) {
    port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
