/**
 * Minimal ephemeral TypeScript LanguageService worker for `project_lsp`.
 * Intentionally capped to `definition` and `references` on explicitly supplied
 * JS/TS snapshots (`noLib: true`, no filesystem traversal, no diagnostics/rename).
 * Repo-wide semantic analysis and multi-language LSP belong in OpenCode.
 */
import ts from "typescript";
import * as lsp from "vscode-languageserver-protocol/browser";

const port = self as unknown as Worker;
const rpc = lsp.createProtocolConnection(new lsp.BrowserMessageReader(port), new lsp.BrowserMessageWriter(port));
const files = new Map<string, string>();
const service = ts.createLanguageService({
  getCompilationSettings: () => ({
    allowJs: true, jsx: ts.JsxEmit.Preserve, noLib: true, types: [],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
  }),
  getCurrentDirectory: () => "/",
  getDefaultLibFileName: () => "",
  getScriptFileNames: () => [...files.keys()],
  getScriptVersion: () => "1",
  getScriptSnapshot: path => files.has(path) ? ts.ScriptSnapshot.fromString(files.get(path)!) : undefined,
  fileExists: path => files.has(path),
  readFile: path => files.get(path),
});

rpc.onRequest(lsp.InitializeRequest.type, (): lsp.InitializeResult => ({
  capabilities: { definitionProvider: true, referencesProvider: true, textDocumentSync: lsp.TextDocumentSyncKind.Full },
}));
rpc.onNotification(lsp.DidOpenTextDocumentNotification.type, ({ textDocument }) => {
  files.set(decodeURIComponent(new URL(textDocument.uri).pathname), textDocument.text);
});

function lookup(params: lsp.TextDocumentPositionParams, references: boolean) {
  const path = decodeURIComponent(new URL(params.textDocument.uri).pathname);
  const program = service.getProgram()!;
  const source = program.getSourceFile(path)!;
  const { line, character } = params.position;
  const start = source.getLineStarts()[line];
  if (start === undefined || character > source.getLineEndOfPosition(start) - start) {
    throw new Error("Invalid source position");
  }
  const offset = start + character;
  const matches = references ? service.getReferencesAtPosition(path, offset) : service.getDefinitionAtPosition(path, offset);
  return (matches ?? []).slice(0, 81).map(({ fileName, textSpan }) => {
    const file = program.getSourceFile(fileName)!;
    const uri = "file://" + fileName.split("/").map(encodeURIComponent).join("/");
    return lsp.Location.create(uri, {
      start: file.getLineAndCharacterOfPosition(textSpan.start),
      end: file.getLineAndCharacterOfPosition(textSpan.start + textSpan.length),
    });
  });
}

rpc.onRequest(lsp.DefinitionRequest.type, params => lookup(params, false));
rpc.onRequest(lsp.ReferencesRequest.type, params => lookup(params, true));
rpc.listen();
