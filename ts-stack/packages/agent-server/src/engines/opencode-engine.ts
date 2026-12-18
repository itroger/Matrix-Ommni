import {
  BoundedMap,
  type CoreConfig,
  type MatrixPostgresStore,
  type ModelRouter,
  type ResolvedModel,
} from "@matrix-agent/core-infra";
import type {
  FormRequest,
  ModelTier,
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFileReference,
  OpenCodeFsEntry,
  OpenCodeFsWriteResult,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  Session,
  SessionCommandRequest,
  SessionSkillRequest,
} from "@matrix-agent/shared-types";
import type { OpenCodeClient } from "@opencode/client";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { fileSuggestions } from "../mastra/workspace/file-suggestions.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type {
  CodingCommandTask,
  CodingExecutionContext,
  CodingExecutor,
  CodingResult,
  CodingSkillTask,
  CodingTask,
} from "./coding-executor.ts";
import {
  finalizeOpencodeFsEntries,
  findOpencodeFiles,
  listOpencodeCommands,
  listOpencodeFiles,
  listOpencodeMcpServers,
  listOpencodeReferences,
  listOpencodeSkills,
  readOpencodeFile,
  readOpencodeSkillFile,
  writeOpencodeFile,
} from "./opencode-capabilities.ts";
import {
  canFallbackToLocalFiles,
  checkOpenCodeHealth,
  createOpenCodeConnection,
  type OpenCodeConnectionState,
  type OpenCodeHealth,
  probeOpenCodeAvailability,
  resolveOpenCodeClient,
} from "./opencode-connection.ts";
import {
  buildOpenCodeContextFiles,
  executeOpenCodeEphemeralTask,
  executeOpenCodePersistentTurn,
  type OpenCodeExecutionPreparation,
  OpenCodeProviderSync,
  prepareOpenCodeExecution,
} from "./opencode-execution.ts";
import { cancelOpenCodeForm, listOpenCodeForms, replyOpenCodeForm } from "./opencode-forms.ts";
import {
  activatePersistentRemoteSkill,
  removeRemoteSession as removeOpencodeRemoteSession,
  revertRemoteToUserTurnCount as revertOpencodeRemoteSession,
  updateRemoteSessionTitle,
} from "./opencode-session-lifecycle.ts";
import type {
  OpenCodePersistentTurnContext,
  OpenCodeTurnDispatch,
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

/** Max remote OpenCode sessions tracked in the engine's ensured-session cache. */
const ENSURED_SESSIONS_LIMIT = 256;

interface ActiveOpenCodeTask {
  sessionId: string;
  controller: AbortController;
  remote?: { client: OpenCodeClient; remoteId: string };
}

interface FormSession {
  client: OpenCodeClient;
  remoteId: string;
}

/**
 * Optional specialist coding executor and OpenCode 2.x native façade
 * (`@opencode/client`).
 *
 * Responsibilities are split across focused modules:
 * - client connection/health/discovery/fallback: `opencode-connection.ts`
 * - workspace/model/provider preparation & turn execution: `opencode-execution.ts`
 * - event stream conversion: `opencode-turn-runner.ts` + `opencode-parts.ts`
 * - permission risk classification & ApprovalGate input: `opencode-approval.ts`
 * - session lifecycle/sync/revert: `opencode-session-lifecycle.ts`, `opencode-session-sync.ts`
 * - forms: `opencode-forms.ts`
 * - capability & filesystem mapping: `opencode-capabilities.ts`
 *
 * This class only wires dependencies, implements the `CodingExecutor` contract,
 * and exposes the narrow operations required by Matrix's HTTP routes.
 */
export class OpenCodeV2Engine implements CodingExecutor {
  readonly id = "opencode";
  private readonly deps: OpenCodeEngineDeps;
  private readonly connection: OpenCodeConnectionState;
  private readonly providerSync: OpenCodeProviderSync;
  private readonly ensuredSessions = new BoundedMap<
    string,
    { workspacePath: string; modelKey?: string }
  >(ENSURED_SESSIONS_LIMIT);
  private readonly activeTasks = new Map<string, ActiveOpenCodeTask>();

  constructor(deps: OpenCodeEngineDeps) {
    this.deps = deps;
    this.connection = createOpenCodeConnection(deps.config);
    this.providerSync = new OpenCodeProviderSync(deps.config);
  }

  // Test seam kept compatible with existing service-discovery fixtures.
  private get configuredClient(): OpenCodeClient {
    return this.connection.configuredClient;
  }

  private set configuredClient(client: OpenCodeClient) {
    this.connection.configuredClient = client;
  }

  private async resolveClient(): Promise<OpenCodeClient> {
    return resolveOpenCodeClient(this.connection, this.deps.config);
  }

  async checkHealth(): Promise<OpenCodeHealth> {
    return checkOpenCodeHealth(this.connection, this.deps.config, () => this.resolveClient());
  }

  async available(): Promise<boolean> {
    return probeOpenCodeAvailability(this.connection, this.deps.config, () => this.checkHealth());
  }

  private ephemeralTurnContext() {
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

  private buildContextPromptFiles(
    session: Session,
    context?: SessionCommandRequest["context"],
    attachments?: SessionCommandRequest["attachments"],
  ): Promise<OpenCodeFileReference[]> {
    return buildOpenCodeContextFiles(this.deps.memoryBridge, session, context, attachments);
  }

  private async prepareExecution(
    session: Session,
    options: { modelTier?: ModelTier; localModelId?: string },
    parentModel?: ResolvedModel,
  ): Promise<OpenCodeExecutionPreparation> {
    return prepareOpenCodeExecution({
      config: this.deps.config,
      modelRouter: this.deps.modelRouter,
      providerSync: this.providerSync,
      checkHealth: () => this.checkHealth(),
      session,
      modelTier: options.modelTier,
      localModelId: options.localModelId,
      parentModel,
    });
  }

  // ---------------------------------------------------------------------------
  // CodingExecutor (ephemeral delegated task execution)
  // ---------------------------------------------------------------------------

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
      const prepared = await this.prepareExecution(
        { ...context.session, workspacePath: task.workspacePath },
        { modelTier: task.modelTier, localModelId: task.localModelId },
        context.parentModel,
      );
      signal.throwIfAborted();
      const result = await executeOpenCodeEphemeralTask({
        deps: this.deps,
        turnContext: this.ephemeralTurnContext(),
        prepared,
        task,
        dispatch,
        context,
        signal,
        onRemoteSession: (remote) => {
          // Discovery may change while a task runs. Forms and cleanup must
          // use the same server that created this isolated session.
          const active = this.activeTasks.get(task.id);
          if (active) active.remote = remote;
        },
      });
      signal.throwIfAborted();
      return result;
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
    const prepared = await this.prepareExecution(session, {
      modelTier: input.modelTier,
      localModelId: input.localModelId,
    });
    await executeOpenCodePersistentTurn({
      deps: this.deps,
      turnContext: this.persistentTurnContext(),
      prepared,
      session,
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
    const prepared = await this.prepareExecution(session, {
      modelTier: input.modelTier,
      localModelId: input.localModelId,
    });
    const client = await this.resolveClient();
    const opencodeSessionId = await activatePersistentRemoteSkill(
      this.persistentTurnContext(),
      client,
      session,
      prepared.workspacePath,
      prepared.openCodeModel,
      input.id,
    );
    return { opencodeSessionId };
  }

  /** Activates an OpenCode skill (`session.skill` with `resume: true`) as a streaming turn. */
  async handleSkillResume(
    session: Session,
    input: SessionSkillRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const prepared = await this.prepareExecution(session, {
      modelTier: input.modelTier,
      localModelId: input.localModelId,
    });
    await executeOpenCodePersistentTurn({
      deps: this.deps,
      turnContext: this.persistentTurnContext(),
      prepared,
      session,
      platform: input.platform,
      modelTier: input.modelTier,
      localModelId: input.localModelId,
      assistantMessageId,
      signal,
      extraMetadata: { opencodeSkill: { id: input.id, resume: true } },
      dispatch: { kind: "skill", id: input.id, resume: true },
    });
  }

  /** Mirrors Matrix truncate/recall/regenerate onto the persistent OpenCode session. */
  async revertRemoteToUserTurnCount(
    session: Session,
    keepUserTurns: number,
    restoreFiles = this.deps.config.OPENCODE_REVERT_FILES,
  ): Promise<{ reverted: boolean; error?: string }> {
    if (!session.opencodeSessionId) return { reverted: false };
    try {
      const client = await this.resolveClient();
      return await revertOpencodeRemoteSession(
        client,
        session.opencodeSessionId,
        keepUserTurns,
        restoreFiles,
      );
    } catch (error) {
      return {
        reverted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Forms
  // ---------------------------------------------------------------------------

  private async formSession(session: Session): Promise<FormSession | undefined> {
    for (const active of this.activeTasks.values()) {
      if (active.sessionId === session.id) return active.remote;
    }
    if (!session.opencodeSessionId) return undefined;
    return { client: await this.resolveClient(), remoteId: session.opencodeSessionId };
  }

  async listForms(session: Session): Promise<FormRequest[]> {
    try {
      const remote = await this.formSession(session);
      if (!remote) return [];
      return await listOpenCodeForms(remote.client, session.id, remote.remoteId);
    } catch {
      return [];
    }
  }

  async replyForm(
    session: Session,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const remote = await this.formSession(session);
    if (!remote) return;
    await replyOpenCodeForm(remote.client, remote.remoteId, formId, answer);
  }

  async cancelForm(session: Session, formId: string, message?: string): Promise<void> {
    const remote = await this.formSession(session);
    if (!remote) return;
    await cancelOpenCodeForm(remote.client, remote.remoteId, formId, message);
  }

  // ---------------------------------------------------------------------------
  // Capability & filesystem discovery
  // ---------------------------------------------------------------------------

  async listMcpServers(
    workspacePath?: string,
  ): Promise<Array<{ name: string; title?: string; status: string }>> {
    try {
      return await listOpencodeMcpServers(await this.resolveClient(), workspacePath);
    } catch {
      return [];
    }
  }

  async listCommands(workspacePath?: string): Promise<OpenCodeCommandInfo[]> {
    try {
      return await listOpencodeCommands(await this.resolveClient(), workspacePath);
    } catch {
      return [];
    }
  }

  async listSkills(workspacePath?: string): Promise<OpenCodeSkillInfo[]> {
    try {
      return await listOpencodeSkills(await this.resolveClient(), workspacePath);
    } catch {
      return [];
    }
  }

  async readSkillFile(
    skillId: string,
    path: string,
    workspacePath?: string,
  ): Promise<OpenCodeFileReadResult> {
    return readOpencodeSkillFile(await this.resolveClient(), skillId, path, workspacePath);
  }

  async listReferences(workspacePath?: string): Promise<OpenCodeReferenceInfo[]> {
    try {
      return await listOpencodeReferences(await this.resolveClient(), workspacePath);
    } catch {
      return [];
    }
  }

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
      return finalizeOpencodeFsEntries(entries, options);
    } catch (error) {
      if (options.workspacePath && canFallbackToLocalFiles(error)) {
        return finalizeOpencodeFsEntries(
          await fileSuggestions(options.workspacePath, options),
          options,
        );
      }
      throw error;
    }
  }

  async listFiles(options?: {
    path?: string;
    type?: OpenCodeFsEntry["type"];
    limit?: number;
    workspacePath?: string;
  }): Promise<OpenCodeFsEntry[]> {
    if (this.deps.config.OPENCODE_ENABLED === false && options?.workspacePath) {
      return finalizeOpencodeFsEntries(
        await fileSuggestions(options.workspacePath, options),
        options,
      );
    }
    try {
      const entries = await listOpencodeFiles(await this.resolveClient(), options);
      return finalizeOpencodeFsEntries(entries, options ?? {});
    } catch (error) {
      if (options?.workspacePath && canFallbackToLocalFiles(error)) {
        return finalizeOpencodeFsEntries(
          await fileSuggestions(options.workspacePath, options),
          options,
        );
      }
      throw error;
    }
  }

  async readFile(path: string, workspacePath?: string): Promise<OpenCodeFileReadResult> {
    return readOpencodeFile(await this.resolveClient(), path, workspacePath);
  }

  async writeFile(
    path: string,
    content: string,
    encoding: "utf8" | "base64",
    workspacePath?: string,
  ): Promise<OpenCodeFsWriteResult> {
    return writeOpencodeFile(await this.resolveClient(), path, content, encoding, workspacePath);
  }

  // ---------------------------------------------------------------------------
  // Remote session sync
  // ---------------------------------------------------------------------------

  async syncSessionTitle(session: Session, title: string): Promise<void> {
    if (!session.opencodeSessionId) return;
    try {
      await updateRemoteSessionTitle(await this.resolveClient(), session.opencodeSessionId, title);
    } catch {
      // Non-fatal: Matrix remains the source of truth for its own history.
    }
  }

  async removeRemoteSession(session: Session): Promise<void> {
    if (!session.opencodeSessionId) return;
    this.ensuredSessions.delete(session.opencodeSessionId);
    try {
      await removeOpencodeRemoteSession(await this.resolveClient(), session.opencodeSessionId);
    } catch {
      // Best-effort: stale remote session must not block Matrix deletion.
    }
  }
}
