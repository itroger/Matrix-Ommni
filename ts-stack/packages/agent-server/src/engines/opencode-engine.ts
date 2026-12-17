import {
  BoundedMap,
  type CoreConfig,
  type MatrixPostgresStore,
  type ModelRouter,
  type ResolvedModel,
} from "@matrix-agent/core-infra";
import type {
  ClientPlatform,
  FormRequest,
  ModelTier,
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFileReference,
  OpenCodeFsEntry,
  OpenCodeFsWriteResult,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  SendMessageRequest,
  Session,
  SessionCommandRequest,
  SessionSkillRequest,
} from "@matrix-agent/shared-types";
import {
  ClientError,
  isFileNotFoundError,
  isForbiddenError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isUnauthorizedError,
  OpenCode,
  type OpenCodeClient,
} from "@opencode/client";
import { Service } from "@opencode/client/service";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { persistAndCompleteOpenCodeMessage } from "../mastra/adapters/message-adapter.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import { filterWorkspaceEntries } from "../workspace/coding-policy.ts";
import { fileSuggestions } from "../workspace/file-suggestions.ts";
import type {
  CodingCommandTask,
  CodingExecutionContext,
  CodingExecutor,
  CodingResult,
  CodingSkillTask,
  CodingTask,
} from "./coding-executor.ts";
import {
  findOpencodeFiles,
  listOpencodeCommands,
  listOpencodeFiles,
  listOpencodeReferences,
  listOpencodeSkills,
  readOpencodeFile,
  readOpencodeSkillFile,
  writeOpencodeFile,
} from "./opencode-capabilities.ts";
import {
  OpenCodeProviderSync,
  resolveOpenCodeWorkspace,
  runOpenCodeWithModel,
  toOpenCodeModelSelection,
} from "./opencode-execution.ts";
import { mapOpencodeForm } from "./opencode-forms.ts";
import {
  ensurePersistentRemoteSession,
  removeRemoteSession as removeOpencodeRemoteSession,
  revertRemoteToUserTurnCount as revertOpencodeRemoteSession,
} from "./opencode-session-lifecycle.ts";
import {
  type OpenCodeBaseTurnContext,
  type OpenCodePersistentTurnContext,
  type OpenCodeTurnDispatch,
  runEphemeralOpenCodeDispatch,
  runPersistentOpenCodeTurn,
} from "./opencode-turn-runner.ts";

export interface OpenCodeEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Manages the MLX Swift VLM server weights when MLX_VLM_MODEL is selected. */
  vlmModels: LocalMlxVlmManager;
  store: MatrixPostgresStore;
  approvalGate: ApprovalGate;
  memoryBridge: MemoryBridge;
  bus: SSEEventBus;
}

/**
 * Optional specialist coding executor and OpenCode 2.x native adapter
 * (`@opencode/client`).
 *
 * - Ordinary Chat and Code messages are handled by Mastra (`MastraChatEngine`).
 * - Implements `CodingExecutor` (`available`, `execute`, `cancel`) for delegated
 *   advanced coding tasks, running each task in an isolated ephemeral OpenCode
 *   session that is cleaned up after completion.
 * - Also bridges OpenCode 2.x native operations (commands, skills, capability
 *   discovery, forms, and persistent remote session sync/revert) when invoked
 *   through the explicit OpenCode routes.
 * - When OpenCode Serve is offline, delegated tasks and native operations fail
 *   with an explicit error instead of silently falling back.
 *
 * The heavy lifting lives in sibling modules: provider registration
 * (`opencode-provider-config.ts`), form bridging (`opencode-forms.ts`), session
 * lifecycle (`opencode-session-lifecycle.ts`, `opencode-session-sync.ts`), and
 * the SSE turn runner (`opencode-turn-runner.ts`).
 */
/** Max remote OpenCode sessions tracked in the engine's ensured-session cache. */
const ENSURED_SESSIONS_LIMIT = 256;

const CONNECTION_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
]);

const CONNECTION_FAILURE_CODE_PATTERN = new RegExp(
  `\\b(?:${[...CONNECTION_FAILURE_CODES].join("|")})\\b`,
);

/**
 * Errors that describe a rejected request or missing resource rather than an
 * unavailable OpenCode dependency. Neither local file fallback nor service
 * discovery may mask these errors. Classify by SDK error shape instead of
 * matching natural-language top-level messages, which can mention
 * "unavailable" or "socket" while still being an authorization failure.
 */
function isNonFallbackOpenCodeError(error: unknown): boolean {
  return (
    isForbiddenError(error) ||
    isUnauthorizedError(error) ||
    isInvalidRequestError(error) ||
    isFileNotFoundError(error) ||
    isLocationNotFoundError(error)
  );
}

function causesOf(error: unknown): readonly unknown[] {
  const causes: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    causes.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return causes;
}

function isConnectionFailureCause(error: unknown): boolean {
  for (const cause of causesOf(error)) {
    if (!(cause instanceof Error)) continue;
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string" && CONNECTION_FAILURE_CODES.has(code)) return true;
    if (CONNECTION_FAILURE_CODE_PATTERN.test(cause.message)) return true;
  }
  return false;
}

function isTimeoutCause(error: unknown): boolean {
  return causesOf(error).some(
    (cause) =>
      typeof cause === "object" &&
      cause !== null &&
      (cause as { name?: unknown }).name === "TimeoutError",
  );
}

function isServiceUnavailableFailure(error: unknown): boolean {
  if (isServiceUnavailableError(error)) return true;
  // server.info returns undeclared 503 as ClientError("UnexpectedStatus").
  return (
    error instanceof ClientError &&
    error.reason === "UnexpectedStatus" &&
    (error.cause as { status?: unknown } | undefined)?.status === 503
  );
}

/**
 * Local file search may degrade on structured transport/offline failures.
 * Permission, authentication, validation and not-found errors must surface
 * intact, and unknown errors are rethrown unchanged.
 */
function canFallbackToLocalFiles(error: unknown): boolean {
  if (isNonFallbackOpenCodeError(error)) return false;
  if (error instanceof ClientError && error.reason === "Transport") return true;
  return isServiceUnavailableFailure(error);
}

/**
 * Service discovery may switch to another OpenCode instance only when the
 * configured server clearly cannot serve the request: an explicit connection
 * failure, a structured service-unavailable failure, or the expected 800ms
 * probe timeout. Authentication failures, unexpected HTTP statuses, aborts and
 * unknown transport failures must surface instead of silently switching.
 */
function canDiscoverAlternative(error: unknown): boolean {
  if (isNonFallbackOpenCodeError(error)) return false;
  if (isServiceUnavailableFailure(error)) return true;
  if (isTimeoutCause(error)) return true;
  if (!(error instanceof ClientError) || error.reason !== "Transport") return false;
  return isConnectionFailureCause(error.cause);
}

function finalizeFsEntries(
  entries: OpenCodeFsEntry[],
  options: {
    type?: OpenCodeFsEntry["type"];
    limit?: number;
    workspacePath?: string;
  },
): OpenCodeFsEntry[] {
  const scoped = options.workspacePath
    ? filterWorkspaceEntries(options.workspacePath, entries)
    : entries;
  const typed = options.type
    ? scoped.filter((entry) => entry.type === options.type)
    : scoped;
  return options.limit !== undefined ? typed.slice(0, options.limit) : typed;
}

export class OpenCodeV2Engine implements CodingExecutor {
  readonly id = "opencode";
  private readonly deps: OpenCodeEngineDeps;
  private readonly configuredClient: OpenCodeClient;
  private readonly configuredUrl: string;
  private opencodeClient: OpenCodeClient;
  private discoveredUrl: string | null = null;
  private readonly providerSync: OpenCodeProviderSync;
  private readonly ensuredSessions = new BoundedMap<
    string,
    { workspacePath: string; modelKey?: string }
  >(ENSURED_SESSIONS_LIMIT);

  constructor(deps: OpenCodeEngineDeps) {
    this.deps = deps;
    this.configuredUrl = deps.config.OPENCODE_SERVER_URL.replace(/\/+$/, "");
    const configuredHeaders = deps.config.OPENCODE_SERVER_PASSWORD
      ? {
          authorization: `Basic ${Buffer.from(
            `${deps.config.OPENCODE_SERVER_USERNAME}:${deps.config.OPENCODE_SERVER_PASSWORD}`,
          ).toString("base64")}`,
        }
      : undefined;
    this.configuredClient = OpenCode.make({
      baseUrl: this.configuredUrl,
      ...(configuredHeaders ? { headers: configuredHeaders } : {}),
    });
    this.opencodeClient = this.configuredClient;
    this.providerSync = new OpenCodeProviderSync(deps.config);
  }

  /**
   * Resolves the OpenCode client. An explicitly configured `OPENCODE_SERVER_URL`
   * always wins when reachable, so local OpenCode delegations and native calls
   * cannot silently attach to an unrelated auto-discovered OpenCode instance.
   * `Service.discover()` is only a fallback for an explicit connection failure,
   * service unavailable, or the expected probe timeout; authentication and
   * other errors from the configured server must surface unchanged.
   */
  private async resolveClient(): Promise<OpenCodeClient> {
    if (this.deps.config.OPENCODE_ENABLED === false) throw new Error("OpenCode disabled");
    try {
      await this.configuredClient.server.info({ signal: AbortSignal.timeout(800) });
      if (this.discoveredUrl !== this.configuredUrl) {
        this.opencodeClient = this.configuredClient;
        this.discoveredUrl = this.configuredUrl;
      }
      return this.opencodeClient;
    } catch (error) {
      if (!canDiscoverAlternative(error)) throw error;
      // Fall through to service discovery
    }

    try {
      const endpoint = await Service.discover();
      if (endpoint?.url) {
        if (this.discoveredUrl !== endpoint.url) {
          this.opencodeClient = OpenCode.make({
            baseUrl: endpoint.url.replace(/\/+$/, ""),
            headers: Service.headers(endpoint),
          });
          this.discoveredUrl = endpoint.url;
        }
        return this.opencodeClient;
      }
    } catch {
      // Fall back to configured OPENCODE_SERVER_URL
    }
    return this.opencodeClient;
  }

  async checkHealth(): Promise<{ ok: boolean; version?: string; url?: string; error?: string }> {
    try {
      const client = await this.resolveClient();
      const info = await client.server.info({
        signal: AbortSignal.timeout(1500),
      });
      return {
        ok: true,
        version: info.version,
        url: this.discoveredUrl ?? this.deps.config.OPENCODE_SERVER_URL,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Share discovery across simultaneous Code turns, including offline results.
  // Actual dispatch still checks the service again before executing.
  private availability?: { until: number; probe: Promise<boolean> };

  async available(): Promise<boolean> {
    if (this.deps.config.OPENCODE_ENABLED === false) return false;
    const now = Date.now();
    if (!this.availability || now >= this.availability.until) {
      this.availability = {
        until: now + 5000,
        probe: this.checkHealth().then(
          ({ ok }) => ok,
          () => false,
        ),
      };
    }
    return this.availability.probe;
  }

  private ephemeralTurnContext(): OpenCodeBaseTurnContext {
    return {
      config: this.deps.config,
      bus: this.deps.bus,
      approvalGate: this.deps.approvalGate,
      resolveClient: () => this.resolveClient(),
    };
  }

  private persistentTurnContext(): OpenCodePersistentTurnContext {
    return {
      ...this.ephemeralTurnContext(),
      store: this.deps.store,
      ensuredSessions: {
        get: (remoteId) => this.ensuredSessions.get(remoteId),
        // BoundedMap re-inserts on set to maintain LRU eviction order.
        set: (remoteId, state) => this.ensuredSessions.set(remoteId, state),
      },
    };
  }

  private async prepareExecution(
    session: Session,
    options: {
      modelTier?: ModelTier;
      localModelId?: string;
    },
    parentModel?: ResolvedModel,
  ) {
    const workspacePath = resolveOpenCodeWorkspace(session, this.deps.config);
    const tier = options.modelTier ?? session.modelTier;
    const resolved =
      parentModel ?? this.deps.modelRouter.resolve(tier, "code", options.localModelId);

    const opencodeHealth = await this.checkHealth();
    if (!opencodeHealth.ok) {
      throw new Error(
        `OpenCode Serve is unavailable at ${
          opencodeHealth.url ?? this.deps.config.OPENCODE_SERVER_URL
        }${opencodeHealth.error ? ` (${opencodeHealth.error})` : ""}. ` +
          "This delegation requires OpenCode 2.x. Ordinary Code messages use Mastra.",
      );
    }

    await this.providerSync.ensureFor(resolved);
    const openCodeModel = toOpenCodeModelSelection(resolved);

    return { workspacePath, resolved, opencodeHealth, openCodeModel };
  }

  private async buildContextPromptFiles(
    session: Session,
    context?: SendMessageRequest["context"],
    attachments?: SendMessageRequest["attachments"],
  ): Promise<OpenCodeFileReference[]> {
    const memoryContext = await this.deps.memoryBridge.getPromptContext(session.id, "code");
    const editorContext = context?.activeFilePath
      ? `[Editor Context] File: ${context.activeFilePath}${
          context.cursorLine ? `:${context.cursorLine}` : ""
        }`
      : "";
    const contextPreamble = [memoryContext, editorContext].filter(Boolean).join("\n\n");
    return [
      ...(contextPreamble
        ? [
            {
              uri: `data:text/markdown;base64,${Buffer.from(contextPreamble, "utf8").toString("base64")}`,
              source: { type: "inline" as const },
              name: "matrix-context.md",
              description: "Matrix memory and editor context",
            },
          ]
        : []),
      ...(attachments ?? []).map((attachment) => ({
        uri: `data:${attachment.mime};base64,${attachment.data}`,
        source: { type: "inline" as const },
        name: attachment.name,
        description: "User attachment",
      })),
    ];
  }

  private async executeOpenCodeTurn(
    session: Session,
    options: {
      platform: ClientPlatform;
      modelTier?: ModelTier;
      localModelId?: string;
      dispatch: OpenCodeTurnDispatch;
      assistantMessageId: string;
      signal?: AbortSignal;
      extraMetadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const { workspacePath, resolved, opencodeHealth, openCodeModel } = await this.prepareExecution(
      session,
      {
        modelTier: options.modelTier,
        localModelId: options.localModelId,
      },
    );

    this.deps.bus.emit(session.id, "message.started", {
      messageId: options.assistantMessageId,
      engine: "opencode",
      modelId: resolved.modelId,
    });

    const result = await runOpenCodeWithModel({
      deps: this.deps,
      resolved,
      session,
      modelTier: options.modelTier,
      signal: options.signal,
      run: () =>
        runPersistentOpenCodeTurn(
          this.persistentTurnContext(),
          session,
          workspacePath,
          options.dispatch,
          options.assistantMessageId,
          openCodeModel,
          options.signal,
        ),
    });

    await persistAndCompleteOpenCodeMessage({
      store: this.deps.store,
      bus: this.deps.bus,
      session,
      platform: options.platform,
      assistantMessageId: options.assistantMessageId,
      workspacePath,
      modelId: resolved.modelId,
      opencodeVersion: opencodeHealth.version,
      result,
      extraMetadata: options.extraMetadata,
      signal: options.signal,
    });
  }

  // ---------------------------------------------------------------------------
  // CodingExecutor (ephemeral delegated task execution)
  // ---------------------------------------------------------------------------

  private readonly activeTasks = new Map<
    string,
    {
      sessionId: string;
      controller: AbortController;
      remote?: { client: OpenCodeClient; remoteId: string };
    }
  >();

  private async runEphemeralDispatch(
    task: {
      id: string;
      workspacePath: string;
      modelTier?: ModelTier;
      localModelId?: string;
    },
    dispatch: OpenCodeTurnDispatch,
    context: CodingExecutionContext,
  ): Promise<CodingResult> {
    context.signal.throwIfAborted();
    if (this.activeTasks.has(task.id)) throw new Error("Duplicate OpenCode task ID");
    const controller = new AbortController();
    const signal = AbortSignal.any([context.signal, controller.signal]);
    this.activeTasks.set(task.id, { sessionId: context.session.id, controller });
    try {
      const { workspacePath, resolved, openCodeModel } = await this.prepareExecution(
        { ...context.session, workspacePath: task.workspacePath },
        { modelTier: task.modelTier, localModelId: task.localModelId },
        context.parentModel,
      );
      signal.throwIfAborted();
      const result = await runOpenCodeWithModel({
        deps: this.deps,
        resolved,
        session: { ...context.session, workspacePath: task.workspacePath },
        modelTier: task.modelTier,
        signal,
        run: () =>
          runEphemeralOpenCodeDispatch(
            this.ephemeralTurnContext(),
            context.session,
            workspacePath,
            dispatch,
            context.assistantMessageId,
            openCodeModel,
            signal,
            (remoteId, client) => {
              // Discovery may change while a task runs. Forms and cleanup must
              // use the same server that created this isolated session.
              this.activeTasks.get(task.id)!.remote = { remoteId, client };
            },
          ),
      });
      signal.throwIfAborted();
      return {
        ok: !result.error && !result.interrupted,
        interrupted: result.interrupted,
        error: result.error,
        text: result.text.slice(0, 16000),
        truncated: result.text.length > 16000,
      };
    } finally {
      const remote = this.activeTasks.get(task.id)?.remote;
      this.activeTasks.delete(task.id);
      if (remote) {
        await removeOpencodeRemoteSession(remote.client, remote.remoteId).catch(() => {});
      }
    }
  }

  async execute(task: CodingTask, context: CodingExecutionContext): Promise<CodingResult> {
    return this.runEphemeralDispatch(task, { kind: "prompt", text: task.prompt }, context);
  }

  async executeCommand(
    task: CodingCommandTask,
    context: CodingExecutionContext,
  ): Promise<CodingResult> {
    const commandName = task.name.replace(/^\/+/, "").trim();
    return this.runEphemeralDispatch(
      task,
      { kind: "command", name: commandName, text: task.text },
      context,
    );
  }

  async executeSkill(
    task: CodingSkillTask,
    context: CodingExecutionContext,
  ): Promise<CodingResult> {
    return this.runEphemeralDispatch(
      task,
      { kind: "skill", id: task.skillId, resume: true },
      context,
    );
  }

  async cancel(taskId: string): Promise<void> {
    // The turn runner owns remote interruption for both cancellation paths.
    this.activeTasks.get(taskId)?.controller.abort();
  }

  // ---------------------------------------------------------------------------
  // Persistent OpenCode native operations (commands & skills)
  // ---------------------------------------------------------------------------

  /** Executes an OpenCode slash command (`session.command`) as a full streaming turn. */
  async handleCommand(
    session: Session,
    input: SessionCommandRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const commandName = input.name.replace(/^\/+/, "");
    const contextFiles = await this.buildContextPromptFiles(
      session,
      input.context,
      input.attachments,
    );
    const mergedFiles: OpenCodeFileReference[] = [...contextFiles, ...(input.files ?? [])];
    await this.executeOpenCodeTurn(session, {
      platform: input.platform,
      modelTier: input.modelTier,
      localModelId: input.localModelId,
      assistantMessageId,
      signal,
      extraMetadata: { opencodeCommand: { name: commandName, text: input.text } },
      dispatch: {
        kind: "command",
        name: commandName,
        text: input.text,
        ...(mergedFiles.length ? { files: mergedFiles } : {}),
        ...(input.agents?.length ? { agents: input.agents } : {}),
        ...(input.skills?.length ? { skills: input.skills } : {}),
        ...(input.delivery ? { delivery: input.delivery } : {}),
      },
    });
  }

  /** Activates an OpenCode skill (`session.skill`) without starting a resumed turn. */
  async activateSkill(
    session: Session,
    input: SessionSkillRequest,
  ): Promise<{ opencodeSessionId: string }> {
    const { workspacePath, openCodeModel } = await this.prepareExecution(session, {
      modelTier: input.modelTier,
      localModelId: input.localModelId,
    });
    const client = await this.resolveClient();
    const opencodeSessionId = await ensurePersistentRemoteSession(
      this.persistentTurnContext(),
      client,
      session,
      workspacePath,
      openCodeModel,
    );
    await client.experimental.session.skill({
      sessionID: opencodeSessionId,
      id: input.id,
      resume: false,
    });
    return { opencodeSessionId };
  }

  /** Activates an OpenCode skill (`session.skill` with `resume: true`) as a streaming turn. */
  async handleSkillResume(
    session: Session,
    input: SessionSkillRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.executeOpenCodeTurn(session, {
      platform: input.platform,
      modelTier: input.modelTier,
      localModelId: input.localModelId,
      assistantMessageId,
      signal,
      extraMetadata: { opencodeSkill: { id: input.id, resume: true } },
      dispatch: {
        kind: "skill",
        id: input.id,
        resume: true,
      },
    });
  }

  /**
   * Mirrors a Matrix truncate/recall/regenerate onto the OpenCode session.
   *
   * `keepUserTurns` is the number of user turns that remain after truncation.
   * The first removed user message is staged+committed via OpenCode's revert
   * API, so the model no longer sees messages the UI has withdrawn.
   */
  async revertRemoteToUserTurnCount(
    session: Session,
    keepUserTurns: number,
    restoreFiles = this.deps.config.OPENCODE_REVERT_FILES,
  ): Promise<{ reverted: boolean; error?: string }> {
    if (!session.opencodeSessionId) {
      return { reverted: false };
    }

    try {
      const client = await this.resolveClient();
      return await revertOpencodeRemoteSession(
        client,
        session.opencodeSessionId,
        keepUserTurns,
        restoreFiles,
      );
    } catch (err) {
      return {
        reverted: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listForms(session: Session): Promise<FormRequest[]> {
    try {
      const remote = await this.formSession(session);
      if (!remote) return [];
      const forms = await remote.client.session.form.list({ sessionID: remote.remoteId });
      return forms.map((form) => ({ ...mapOpencodeForm(form), sessionId: session.id }));
    } catch {
      return [];
    }
  }

  private async formSession(session: Session) {
    for (const active of this.activeTasks.values()) {
      if (active.sessionId === session.id) return active.remote;
    }
    if (!session.opencodeSessionId) return undefined;
    return { client: await this.resolveClient(), remoteId: session.opencodeSessionId };
  }

  async replyForm(
    session: Session,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const remote = await this.formSession(session);
    if (!remote) return;
    await remote.client.session.form.reply({
      sessionID: remote.remoteId,
      formID: formId,
      answer,
    });
  }

  async cancelForm(session: Session, formId: string, message?: string): Promise<void> {
    const remote = await this.formSession(session);
    if (!remote) return;
    await remote.client.session.form.cancel({
      sessionID: remote.remoteId,
      formID: formId,
      ...(message ? { message } : {}),
    });
  }

  /** Lists MCP servers registered inside OpenCode. */
  async listMcpServers(
    workspacePath?: string,
  ): Promise<Array<{ name: string; title?: string; status: string }>> {
    try {
      const client = await this.resolveClient();
      const result = await client.mcp.list(
        workspacePath ? { location: { directory: workspacePath } } : {},
      );
      return result.data.map((server) => ({
        name: server.name,
        ...(server.title ? { title: server.title } : {}),
        status: server.status.status,
      }));
    } catch {
      return [];
    }
  }

  /** Lists slash commands registered in OpenCode for the given workspace. */
  async listCommands(workspacePath?: string): Promise<OpenCodeCommandInfo[]> {
    try {
      const client = await this.resolveClient();
      return await listOpencodeCommands(client, workspacePath);
    } catch {
      return [];
    }
  }

  /** Lists skills registered in OpenCode for the given workspace. */
  async listSkills(workspacePath?: string): Promise<OpenCodeSkillInfo[]> {
    try {
      const client = await this.resolveClient();
      return await listOpencodeSkills(client, workspacePath);
    } catch {
      return [];
    }
  }

  /** Reads a file bundled inside an OpenCode skill directory. */
  async readSkillFile(
    skillId: string,
    path: string,
    workspacePath?: string,
  ): Promise<OpenCodeFileReadResult> {
    const client = await this.resolveClient();
    return readOpencodeSkillFile(client, skillId, path, workspacePath);
  }

  /** Lists references registered in OpenCode for the given workspace. */
  async listReferences(workspacePath?: string): Promise<OpenCodeReferenceInfo[]> {
    try {
      const client = await this.resolveClient();
      return await listOpencodeReferences(client, workspacePath);
    } catch {
      return [];
    }
  }

  /** Searches workspace files/directories via OpenCode's `fs.find` API. */
  async findFiles(options: {
    query: string;
    type?: "file" | "directory";
    limit?: number;
    workspacePath?: string;
  }): Promise<OpenCodeFsEntry[]> {
    if (this.deps.config.OPENCODE_ENABLED === false && options.workspacePath) {
      return fileSuggestions(options.workspacePath, options);
    }
    try {
      const entries = await findOpencodeFiles(await this.resolveClient(), options);
      return finalizeFsEntries(entries, options);
    } catch (error) {
      if (options.workspacePath && canFallbackToLocalFiles(error)) {
        return finalizeFsEntries(
          await fileSuggestions(options.workspacePath, options),
          options,
        );
      }
      throw error;
    }
  }

  /** Lists entries in a workspace directory via OpenCode's `fs.list` API. */
  async listFiles(options?: {
    path?: string;
    type?: OpenCodeFsEntry["type"];
    limit?: number;
    workspacePath?: string;
  }): Promise<OpenCodeFsEntry[]> {
    if (this.deps.config.OPENCODE_ENABLED === false && options?.workspacePath) {
      return finalizeFsEntries(
        await fileSuggestions(options.workspacePath, options),
        options,
      );
    }
    try {
      const entries = await listOpencodeFiles(await this.resolveClient(), options);
      return finalizeFsEntries(entries, options ?? {});
    } catch (error) {
      if (options?.workspacePath && canFallbackToLocalFiles(error)) {
        return finalizeFsEntries(
          await fileSuggestions(options.workspacePath, options),
          options,
        );
      }
      throw error;
    }
  }

  /** Reads a workspace file via OpenCode's `fs.read` API. */
  async readFile(path: string, workspacePath?: string): Promise<OpenCodeFileReadResult> {
    const client = await this.resolveClient();
    return readOpencodeFile(client, path, workspacePath);
  }

  /** Writes a workspace file via OpenCode's `fs.write` API. */
  async writeFile(
    path: string,
    content: string,
    encoding: "utf8" | "base64",
    workspacePath?: string,
  ): Promise<OpenCodeFsWriteResult> {
    const client = await this.resolveClient();
    return writeOpencodeFile(client, path, content, encoding, workspacePath);
  }

  /** Best-effort title sync so OpenCode TUI/history matches Matrix. */
  async syncSessionTitle(session: Session, title: string): Promise<void> {
    if (!session.opencodeSessionId) return;
    try {
      const client = await this.resolveClient();
      await client.session.update({ sessionID: session.opencodeSessionId, title });
    } catch {
      // Non-fatal: Matrix remains the source of truth for its own history.
    }
  }

  /** Best-effort removal of the matching OpenCode session when Matrix deletes one. */
  async removeRemoteSession(session: Session): Promise<void> {
    if (!session.opencodeSessionId) return;
    this.ensuredSessions.delete(session.opencodeSessionId);
    try {
      const client = await this.resolveClient();
      await removeOpencodeRemoteSession(client, session.opencodeSessionId);
    } catch {
      // Best-effort: the Matrix session is already gone; a stale remote session
      // must not block deletion.
    }
  }
}
