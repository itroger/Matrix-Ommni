import type { Mastra } from "@mastra/core";
import type { Agent, MastraLanguageModel } from "@mastra/core/agent";
import {
  BrowserContextProcessor,
  DEFAULT_BROWSER_VIEWPORT,
  MastraBrowser,
  resolveViewportSize,
  type BrowserConfig,
  type BrowserContext,
  type BrowserState,
  type BrowserTabState,
  type BrowserViewportSize,
} from "@mastra/core/browser";
import { buildBasePrompt, createCodingAgent } from "@mastra/core/coding-agent";
import {
  AgentController as Harness,
  askUserTool,
  submitPlanTool,
  taskCheckTool,
  taskCompleteTool,
  taskUpdateTool,
  taskWriteTool,
  type AgentControllerMode as HarnessMode,
} from "@mastra/core/agent-controller";
import type { MastraMemory } from "@mastra/core/memory";
import type { MastraCompositeStore } from "@mastra/core/storage";
import { createTool, type Tool } from "@mastra/core/tools";
import type { Workspace } from "@mastra/core/workspace";
import { z } from "zod";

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

export type MatrixChatHarnessModeId = "chat" | "plan" | "code";

export interface MatrixMacOSBrowserOptions {
  headless?: boolean;
  viewport?: BrowserViewportSize;
  timeout?: number;
  scope?: "shared" | "thread";
  /**
   * Optional hook to open a URL in the host macOS browser (e.g. via `open -a`
   * or MCP). When omitted, navigation still updates the tracked MastraBrowser
   * thread state cleanly without spawning external processes (safe for tests).
   */
  openExternalUrl?: (url: string, browserApp?: string) => Promise<void>;
}

/**
 * Concrete `@mastra/core/browser` `MastraBrowser` provider for Matrix Chat Mode.
 *
 * Tracks thread-scoped tabs/URLs, exposes Mastra browser tools (`getTools()`),
 * provides `BrowserContextProcessor` via `getInputProcessors()`, and optionally
 * delegates real URL opening to the host macOS browser.
 */
export class MatrixMacOSBrowser extends MastraBrowser {
  readonly id = "matrix-chat-browser";
  readonly name = "Matrix Chat Browser";
  readonly provider = "matrix-macos-browser";
  readonly providerType = "sdk" as const;

  private readonly threadStates = new Map<string, BrowserState>();
  private readonly resolvedViewport: BrowserViewportSize;
  private readonly openExternalUrl?: (url: string, browserApp?: string) => Promise<void>;

  constructor(options: MatrixMacOSBrowserOptions = {}) {
    const viewport = resolveViewportSize(options.viewport ?? DEFAULT_BROWSER_VIEWPORT) ?? DEFAULT_BROWSER_VIEWPORT;
    const browserConfig: BrowserConfig = {
      headless: options.headless ?? false,
      viewport,
      timeout: options.timeout ?? 15_000,
      scope: options.scope ?? "thread",
    };
    super(browserConfig);
    this.resolvedViewport = viewport;
    this.openExternalUrl = options.openExternalUrl;
  }

  getViewport(): BrowserViewportSize {
    return this.resolvedViewport;
  }

  protected async doLaunch(): Promise<void> {
    const threadId = this.getCurrentThread();
    if (!this.threadStates.has(threadId)) {
      this.threadStates.set(threadId, {
        tabs: [],
        activeTabIndex: 0,
      });
    }
  }

  protected async doClose(): Promise<void> {
    const threadId = this.getCurrentThread();
    const existing = this.threadStates.get(threadId);
    if (existing) {
      this.lastBrowserState = {
        ...existing,
        closeReason: "agent",
      };
    }
    this.threadStates.clear();
  }

  override isBrowserRunning(threadId?: string): boolean {
    if (this.status !== "ready") return false;
    if (this.getScope() === "thread" && threadId) {
      return this.threadStates.has(threadId);
    }
    return true;
  }

  protected async getActivePage(threadId?: string): Promise<{ url(): string } | null> {
    const state = this.getBrowserStateForThread(threadId);
    const activeTab = state?.tabs[state.activeTabIndex];
    if (!activeTab) return null;
    const activeUrl = activeTab.url;
    return { url: () => activeUrl };
  }

  protected getBrowserStateForThread(threadId?: string): BrowserState | null {
    const key = threadId ?? this.getCurrentThread();
    return this.threadStates.get(key) ?? null;
  }

  override async getBrowserState(threadId?: string): Promise<BrowserState | null> {
    return this.getBrowserStateForThread(threadId);
  }

  override async getCurrentUrl(threadId?: string): Promise<string | null> {
    const state = this.getBrowserStateForThread(threadId);
    return state?.tabs[state.activeTabIndex]?.url ?? null;
  }

  override async getTabState(threadId?: string): Promise<BrowserTabState[]> {
    return this.getBrowserStateForThread(threadId)?.tabs ?? [];
  }

  override async getActiveTabIndex(threadId?: string): Promise<number> {
    return this.getBrowserStateForThread(threadId)?.activeTabIndex ?? 0;
  }

  override async closeThreadSession(threadId: string): Promise<void> {
    const existing = this.threadStates.get(threadId);
    if (existing) {
      this.lastBrowserState = {
        ...existing,
        closeReason: "agent",
      };
      this.threadStates.delete(threadId);
    }
    this.notifyBrowserClosed(threadId);
  }

  /**
   * Navigates the thread's browser state to `url` (validating http/https),
   * optionally opening it in the host macOS browser.
   */
  async navigate(params: {
    url: string;
    title?: string;
    threadId?: string;
    openInHost?: boolean;
    browserApp?: string;
    source?: "agent" | "user";
  }): Promise<{
    url: string;
    title?: string;
    threadId: string;
    tabCount: number;
    openedInHost: boolean;
  }> {
    const parsed = new URL(params.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported browser URL protocol: ${parsed.protocol}`);
    }

    const threadId = params.threadId ?? this.getCurrentThread();
    this.setCurrentThread(threadId);
    await this.ensureReady();

    let openedInHost = false;
    if (params.openInHost !== false && this.openExternalUrl) {
      await this.openExternalUrl(parsed.toString(), params.browserApp);
      openedInHost = true;
    }

    const existing = this.threadStates.get(threadId) ?? {
      tabs: [],
      activeTabIndex: 0,
    };
    const nextTabs = [...existing.tabs];
    const existingIndex = nextTabs.findIndex((t) => t.url === parsed.toString());
    let activeTabIndex: number;
    if (existingIndex >= 0) {
      activeTabIndex = existingIndex;
      if (params.title) {
        nextTabs[existingIndex] = { url: parsed.toString(), title: params.title };
      }
    } else {
      nextTabs.push({
        url: parsed.toString(),
        title: params.title ?? parsed.hostname,
      });
      activeTabIndex = nextTabs.length - 1;
    }

    const nextState: BrowserState = {
      tabs: nextTabs,
      activeTabIndex,
      activeUrlChangeSource: params.source ?? "agent",
    };
    this.threadStates.set(threadId, nextState);
    this.lastBrowserState = nextState;

    return {
      url: parsed.toString(),
      title: nextTabs[activeTabIndex]?.title,
      threadId,
      tabCount: nextTabs.length,
      openedInHost,
    };
  }

  override async navigateTo(url: string): Promise<void> {
    await this.navigate({ url });
  }

  /**
   * Builds a `BrowserContext` snapshot for `BrowserContextProcessor` /
   * `RequestContext.set("browser", ...)`.
   */
  buildBrowserContext(threadId?: string): BrowserContext {
    const effectiveThreadId = threadId ?? this.getCurrentThread();
    const state = this.getBrowserStateForThread(effectiveThreadId);
    const activeTab = state?.tabs[state.activeTabIndex];
    const isOpen = this.isBrowserRunning(effectiveThreadId);

    return {
      provider: this.provider,
      providerType: this.providerType,
      sessionId: this.getSessionId(effectiveThreadId),
      headless: this.headless,
      isOpen,
      ...(activeTab?.url ? { currentUrl: activeTab.url } : {}),
      ...(activeTab?.title ? { pageTitle: activeTab.title } : {}),
      ...(state ? { tabCount: state.tabs.length } : {}),
      ...(state?.activeUrlChangeSource
        ? { activeUrlChangeSource: state.activeUrlChangeSource }
        : {}),
      getState: async () => {
        const latest = await this.getBrowserState(effectiveThreadId);
        const latestActive = latest?.tabs[latest.activeTabIndex];
        return {
          isOpen: this.isBrowserRunning(effectiveThreadId),
          ...(latestActive?.url ? { currentUrl: latestActive.url } : {}),
          ...(latestActive?.title ? { pageTitle: latestActive.title } : {}),
          ...(latest ? { tabCount: latest.tabs.length } : {}),
          ...(latest?.activeUrlChangeSource
            ? { activeUrlChangeSource: latest.activeUrlChangeSource }
            : {}),
        };
      },
    };
  }

  getTools(): Record<string, Tool<any, any>> {
    return {
      browser_navigate: createTool({
        id: "browser_navigate",
        description:
          "Navigate the Mastra Chat Browser to an HTTP/HTTPS URL and track the active tab in browser context.",
        inputSchema: z.object({
          url: z.string().url().describe("HTTP or HTTPS URL to open"),
          title: z.string().optional().describe("Optional page title label"),
          browserApp: z
            .string()
            .optional()
            .describe("Optional macOS browser app name (e.g. Google Chrome, Safari)"),
        }),
        execute: async (input) => {
          return this.navigate({
            url: input.url,
            title: input.title,
            browserApp: input.browserApp,
            source: "agent",
          });
        },
      }),
      browser_get_state: createTool({
        id: "browser_get_state",
        description:
          "Inspect the current Mastra Chat Browser status, active URL, viewport, and open tabs for this conversation.",
        inputSchema: z.object({}),
        execute: async () => {
          const threadId = this.getCurrentThread();
          const state = await this.getBrowserState(threadId);
          const activeTab = state?.tabs[state.activeTabIndex];
          return {
            status: this.status,
            provider: this.provider,
            threadId,
            viewport: this.resolvedViewport,
            isOpen: this.isBrowserRunning(threadId),
            currentUrl: activeTab?.url ?? null,
            pageTitle: activeTab?.title ?? null,
            tabs: state?.tabs ?? [],
            activeTabIndex: state?.activeTabIndex ?? 0,
          };
        },
      }),
      browser_close: createTool({
        id: "browser_close",
        description: "Close the current conversation's Mastra Chat Browser session and clear tracked tabs.",
        inputSchema: z.object({}),
        execute: async () => {
          const threadId = this.getCurrentThread();
          await this.closeThreadSession(threadId);
          return { closed: true, threadId };
        },
      }),
    };
  }
}

export interface MatrixMastraHarnessOptions {
  basePath?: string;
  /** Default memory resourceId shared with Chat Mode memory (defaults to "matrix-chat"). */
  resourceId?: string;
  /** Unified Mastra instance shared with Chat Mode. */
  mastra?: Mastra;
  /** Storage backend for Chat Mode Harness sessions & threads. */
  storage?: MastraCompositeStore;
  /** Memory engine for Chat Mode Harness. */
  memory?: MastraMemory;
  /** Workspace for Chat Mode Harness. */
  workspace?: Workspace;
  /** Pre-constructed MastraBrowser instance (defaults to MatrixMacOSBrowser). */
  browser?: MatrixMacOSBrowser;
  /** Optional host macOS browser URL opener passed to default MatrixMacOSBrowser. */
  openExternalUrl?: (url: string, browserApp?: string) => Promise<void>;
  /** Optional Chat Agent to immediately bind to the Chat Mode Harness. */
  chatAgent?: Agent<any, any, any, any>;
}

/**
 * Chat Mode Mastra Harness (`@mastra/core/harness`), `MastraBrowser` +
 * `BrowserContextProcessor` (`@mastra/core/browser`), and opt-in
 * `createCodingAgent` (`@mastra/core/coding-agent`).
 *
 * - Chat Mode instantiates and wires `Harness` + `MatrixMacOSBrowser` +
 *   `BrowserContextProcessor` into the live `MastraChatEngine` pipeline.
 * - Code turns use Mastra with optional OpenCode delegation.
 */
export class MatrixMastraHarnessEngine {
  private readonly basePath: string;
  private readonly resourceId: string;
  private mastra?: Mastra;
  private readonly storage?: MastraCompositeStore;
  private readonly memory?: MastraMemory;
  private readonly workspace?: Workspace;
  private readonly browser: MatrixMacOSBrowser;
  private readonly browserContextProcessor: BrowserContextProcessor;
  private harness?: Harness<{ activeMode?: MatrixChatHarnessModeId }>;
  private harnessInitPromise?: Promise<void>;
  private harnessInitialized = false;
  private readonly activeSessionIds = new Set<string>();
  private modeIds: string[] = [];

  constructor(options: MatrixMastraHarnessOptions = {}) {
    this.basePath = options.basePath ?? process.cwd();
    this.resourceId = options.resourceId ?? "matrix-chat";
    this.mastra = options.mastra;
    this.storage = options.storage;
    this.memory = options.memory;
    this.workspace = options.workspace;
    this.browser =
      options.browser ??
      new MatrixMacOSBrowser({
        headless: false,
        viewport: DEFAULT_BROWSER_VIEWPORT,
        scope: "thread",
        openExternalUrl: options.openExternalUrl,
      });
    this.browserContextProcessor = new BrowserContextProcessor({
      stateSignal: true,
    });

    if (options.chatAgent) {
      this.bindChatAgent(options.chatAgent, options.mastra);
    }
  }

  /**
   * Instantiates the Chat Mode `Harness` (`AgentController`) bound to the live
   * `MastraChatEngine` singleton `Agent`, shared `Mastra` runtime, `Workspace`,
   * and `MatrixMacOSBrowser`.
   */
  bindChatAgent(
    chatAgent: Agent<any, any, any, any>,
    mastra?: Mastra,
    codingAgent?: Agent,
  ): Harness<{ activeMode?: MatrixChatHarnessModeId }> {
    if (mastra) {
      this.mastra = mastra;
    }

    const modes: HarnessMode[] = [
      {
        id: "chat",
        name: "Chat",
        default: true,
        instructions:
          "Interactive Matrix Chat Mode powered by Mastra Harness and MastraBrowser.",
      },
      {
        id: "plan",
        name: "Plan",
        instructions:
          "Structured planning mode for Matrix Chat. Break down complex requests into clear tasks and submit a plan before executing.",
      },
    ];

    if (codingAgent) modes.push({ id: "code", name: "Code", agent: codingAgent });
    const harness = new Harness<{ activeMode?: MatrixChatHarnessModeId }>({
      id: "matrix-chat-harness",
      resourceId: this.resourceId,
      agent: chatAgent,
      ...(this.storage ? { storage: this.storage } : {}),
      ...(this.memory ? { memory: this.memory } : {}),
      ...(this.workspace ? { workspace: this.workspace } : {}),
      browser: this.browser,
      registerAgents: false,
      defaultModeId: "chat",
      modes,
    });

    if (this.mastra) {
      harness.__registerMastra(this.mastra);
    }

    this.harness = harness;
    this.modeIds = modes.map(mode => mode.id);
    this.harnessInitPromise = undefined;
    this.harnessInitialized = false;
    this.activeSessionIds.clear();
    return harness;
  }

  /** Returns the instantiated Chat Mode `Harness` (if bound to a chat agent). */
  getHarness(): Harness<{ activeMode?: MatrixChatHarnessModeId }> | undefined {
    return this.harness;
  }

  /** Returns the concrete Chat Mode `MastraBrowser` instance. */
  getBrowser(): MatrixMacOSBrowser {
    return this.browser;
  }

  /** Returns the instantiated `BrowserContextProcessor` for Chat Mode. */
  getBrowserContextProcessor(): BrowserContextProcessor {
    return this.browserContextProcessor;
  }

  /** Builds a `BrowserContext` snapshot for the given Chat Mode session/thread. */
  buildBrowserContext(sessionId?: string): BrowserContext {
    return this.browser.buildBrowserContext(sessionId);
  }

  /** Idempotently initializes the Chat Mode `Harness` (`harness.init()`). */
  async ensureHarnessReady(): Promise<Harness<{ activeMode?: MatrixChatHarnessModeId }>> {
    if (!this.harness) {
      throw new Error(
        "Chat Mode Harness is not bound to a chat agent yet. Call bindChatAgent() first.",
      );
    }
    if (!this.harnessInitPromise) {
      const target = this.harness;
      this.harnessInitPromise = target.init().then(() => {
        this.harnessInitialized = true;
      });
    }
    await this.harnessInitPromise;
    return this.harness;
  }

  /**
   * Creates or retrieves an isolated live `Harness` Session for a Chat Mode
   * conversation, binding its thread and `MastraBrowser` thread context.
   */
  async getOrCreateChatSession(params: {
    sessionId: string;
    resourceId?: string;
    threadId?: string;
    modeId?: MatrixChatHarnessModeId;
  }) {
    const harness = await this.ensureHarnessReady();
    this.browser.setCurrentThread(params.threadId ?? params.sessionId);
    const session = await harness.createSession({
      id: params.sessionId,
      resourceId: params.resourceId ?? this.resourceId,
      threadId: params.threadId ?? params.sessionId,
      createInitialThread: true,
      browser: this.browser,
    });
    this.activeSessionIds.add(params.sessionId);

    if (params.modeId && session.mode.get() !== params.modeId) {
      await session.mode.switch({ modeId: params.modeId });
    }

    return session;
  }

  /** Looks up an existing live Chat Mode `Harness` Session by ID. */
  async getChatSession(sessionId: string) {
    if (!this.harness) return undefined;
    return this.harness.getSession(sessionId);
  }

  /** Switches the active mode (`chat` | `plan`) of a live Chat Mode Harness Session. */
  async switchSessionMode(sessionId: string, modeId: MatrixChatHarnessModeId) {
    const session = await this.getOrCreateChatSession({ sessionId });
    await session.mode.switch({ modeId });
    const resolvedMode = session.mode.resolve();
    return {
      sessionId,
      modeId: resolvedMode.id,
      modeName: resolvedMode.name,
    };
  }

  /** Tears down a live Chat Mode `Harness` Session and its thread browser state. */
  async deleteChatSession(sessionId: string): Promise<boolean> {
    this.activeSessionIds.delete(sessionId);
    await this.browser.closeThreadSession(sessionId).catch(() => {});
    if (!this.harness) return false;
    return this.harness.deleteSession({ sessionId });
  }

  /**
   * Synchronizes the Chat Mode `Harness` session and `MastraBrowser` thread
   * pointer at the start of a real Chat Mode turn. Best-effort so storage or
   * init errors never break chat replies.
   */
  async syncChatTurn(
    sessionId: string,
    threadId?: string,
    resourceId?: string,
  ): Promise<void> {
    const effectiveThreadId = threadId ?? sessionId;
    this.browser.setCurrentThread(effectiveThreadId);
    if (!this.harness) return;
    await this.getOrCreateChatSession({
      sessionId,
      threadId: effectiveThreadId,
      resourceId: resourceId ?? this.resourceId,
    });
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

  /** Returns the concrete `MastraBrowser` tools for Chat Mode. */
  getBrowserTools() {
    return this.browser.getTools();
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
      note: "Mastra handles Chat and Code messages with optional OpenCode delegation.",
      basePath: this.basePath,
      harness: {
        id: this.harness?.id ?? null,
        bound: Boolean(this.harness),
        initialized: this.harnessInitialized,
        modes: this.modeIds,
        activeSessions: Array.from(this.activeSessionIds),
      },
      browser: {
        id: this.browser.id,
        provider: this.browser.provider,
        providerType: this.browser.providerType,
        status: this.browser.status,
        headless: this.browser.headless,
        viewport: this.browser.getViewport(),
        contextProcessorId: this.browserContextProcessor.id,
        tools: Object.keys(this.browser.getTools()),
      },
      defaultBrowserViewport: DEFAULT_BROWSER_VIEWPORT,
      harnessTools: Object.keys(this.getHarnessTools()),
    };
  }
}
