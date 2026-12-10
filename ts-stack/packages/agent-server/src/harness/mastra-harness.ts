import type { MastraLanguageModel } from "@mastra/core/agent";
import {
  BrowserContextProcessor,
  DEFAULT_BROWSER_VIEWPORT,
  MastraBrowser,
  resolveViewportSize,
} from "@mastra/core/browser";
import { buildBasePrompt, createCodingAgent } from "@mastra/core/coding-agent";
import {
  Harness,
  askUserTool,
  submitPlanTool,
  taskCheckTool,
  taskCompleteTool,
  taskUpdateTool,
  taskWriteTool,
} from "@mastra/core/harness";

export {
  BrowserContextProcessor,
  DEFAULT_BROWSER_VIEWPORT,
  Harness,
  MastraBrowser,
  askUserTool,
  buildBasePrompt,
  createCodingAgent,
  resolveViewportSize,
  submitPlanTool,
  taskCheckTool,
  taskCompleteTool,
  taskUpdateTool,
  taskWriteTool,
};

export interface MatrixMastraHarnessOptions {
  basePath?: string;
}

/**
 * Opt-in facade exposing Mastra's `@mastra/core/harness`, `@mastra/core/coding-agent`,
 * and `@mastra/core/browser` suites alongside Matrix's primary OpenCode 2.x Code Mode.
 */
export class MatrixMastraHarnessEngine {
  private readonly basePath: string;

  constructor(options: MatrixMastraHarnessOptions = {}) {
    this.basePath = options.basePath ?? process.cwd();
  }

  /**
   * Builds an opt-in Mastra Coding Agent via `@mastra/core/coding-agent`'s
   * `createCodingAgent()` rooted at `basePath`.
   */
  createOptInCodingAgent(params: {
    id?: string;
    name?: string;
    model: MastraLanguageModel;
    instructions?: string;
    basePath?: string;
  }) {
    return createCodingAgent({
      id: params.id ?? "matrix-mastra-coding-agent",
      name: params.name ?? "Matrix Mastra Coding Agent",
      model: params.model,
      instructions:
        params.instructions ??
        buildBasePrompt({
          projectPath: params.basePath ?? this.basePath,
          projectName: "Matrix-AI",
          platform: process.platform,
          date: new Date().toISOString().slice(0, 10),
          isGitRepo: true,
          shell: process.env.SHELL ?? "/bin/zsh",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any),
      basePath: params.basePath ?? this.basePath,
    });
  }

  /** Returns the built-in `@mastra/core/harness` task/plan/ask-user tool bundle. */
  getHarnessTools() {
    return {
      askUserTool,
      submitPlanTool,
      taskWriteTool,
      taskCheckTool,
      taskUpdateTool,
      taskCompleteTool,
    };
  }

  /** Resolves a normalized browser viewport via `@mastra/core/browser`. */
  resolveBrowserViewport(width?: number, height?: number) {
    return resolveViewportSize(
      width && height ? { width, height } : DEFAULT_BROWSER_VIEWPORT,
    );
  }

  getStatus() {
    return {
      engines: [
        "@mastra/core/harness",
        "@mastra/core/coding-agent",
        "@mastra/core/browser",
      ],
      note: "Opt-in Mastra harness/coding-agent/browser suite (Code Mode remains powered by OpenCode 2.x).",
      basePath: this.basePath,
      defaultBrowserViewport: DEFAULT_BROWSER_VIEWPORT,
      harnessTools: Object.keys(this.getHarnessTools()),
    };
  }
}
