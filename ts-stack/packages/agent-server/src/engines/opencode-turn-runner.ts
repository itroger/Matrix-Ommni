import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { CoreConfig, MatrixPostgresStore } from "@matrix-agent/core-infra";
import { isSensitiveFilePath, resolveInsideRoot } from "@matrix-agent/core-infra";
import type {
  ApprovalRiskLevel,
  OpenCodeAgentMention,
  OpenCodeFileReference,
  OpenCodeSkillMention,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import type { ModelRef, OpenCodeClient } from "@opencode/client";
import type { ApprovalGate } from "../approval/gate.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { ModelDegenerationError, RepetitionGuard } from "../streaming/degeneration-guard.ts";
import { mapOpencodeForm } from "./opencode-forms.ts";
import { extractOpenCodeToolResult, type ReconciledTurn, reconcileTurn } from "./opencode-parts.ts";
import {
  createEphemeralTaskSession,
  type EnsuredSessionCache,
  ensurePersistentRemoteSession,
} from "./opencode-session-lifecycle.ts";
import { StreamPartAccumulator } from "./stream-part-accumulator.ts";
import { TurnDeadline } from "./turn-deadline.ts";

/**
 * Shared engine context for OpenCode turns (both ephemeral delegated tasks and
 * persistent native command/skill turns).
 */
export interface OpenCodeBaseTurnContext {
  config: CoreConfig;
  bus: SSEEventBus;
  approvalGate: ApprovalGate;
  resolveClient: () => Promise<OpenCodeClient>;
}

/**
 * Extended context for persistent remote OpenCode turns (native commands and
 * skills) that track a long-lived `opencodeSessionId` in Postgres and the
 * engine's bounded LRU cache.
 */
export interface OpenCodePersistentTurnContext extends OpenCodeBaseTurnContext {
  store: MatrixPostgresStore;
  ensuredSessions: EnsuredSessionCache;
}

export type OpenCodeTurnDispatch =
  | {
      kind: "prompt";
      text: string;
      files?: OpenCodeFileReference[];
      agents?: OpenCodeAgentMention[];
      skills?: OpenCodeSkillMention[];
    }
  | {
      kind: "command";
      name: string;
      text: string;
      files?: OpenCodeFileReference[];
      agents?: OpenCodeAgentMention[];
      skills?: OpenCodeSkillMention[];
      delivery?: "steer" | "queue";
    }
  | {
      kind: "skill";
      id: string;
      resume: boolean;
    };

/**
 * Classifies an OpenCode `permission.asked` payload.
 *
 * OpenCode 2.x only asks for read-ish actions when they leave the Location /
 * worktree (`external_directory`) or touch protected files (`.env*`, `id_*`,
 * …). A "read" action string alone is therefore NOT evidence of a safe,
 * in-workspace read — the resources decide:
 * - mutating actions, `external_directory` and sensitive files → high;
 * - reads/greps/globs whose resources resolve outside the workspace → high;
 * - everything unrecognized → medium (still requires approval).
 */
export function classifyOpencodePermissionRisk(
  action: string,
  resources: string[],
  workspacePath: string,
): ApprovalRiskLevel {
  if (
    /shell|bash|exec|execute|edit|write|patch|delete|remove|generate_|subagent|skill|external_directory/i.test(
      action,
    )
  ) {
    return "high";
  }

  if (/webfetch|websearch|mcp_/i.test(action)) {
    return "medium";
  }

  if (/read|list|grep|glob|search/i.test(action)) {
    const nonEmptyResources = resources.map((r) => r.trim()).filter(Boolean);
    if (nonEmptyResources.length === 0) {
      return "medium";
    }
    for (const resource of nonEmptyResources) {
      if (isSensitiveFilePath(resource)) return "high";
      const expanded = resource.replace(/^~\/|\$HOME\/?/i, `${homedir()}/`);
      try {
        const resolved = resolveInsideRoot(workspacePath, expanded);
        let realTarget = resolved;
        try {
          realTarget = realpathSync(resolved);
        } catch {
          // Non-existent path or glob pattern; resolveInsideRoot already checked existing ancestors.
        }
        if (isSensitiveFilePath(resolved) || isSensitiveFilePath(realTarget)) {
          return "high";
        }
      } catch {
        return "high";
      }
    }
    return "low";
  }

  return "medium";
}

export interface OpenCodeTurnResult {
  text: string;
  reasoning: string;
  usage?: { promptTokens: number; completionTokens: number };
  interrupted: boolean;
  parts: TranscriptPart[];
  finish?: string;
  error?: { type: string; message: string };
  authoritative: boolean;
}

/**
 * Executes a single delegated coding dispatch (`prompt`, `command`, or `skill`)
 * in an isolated ephemeral OpenCode session. Does not stream live transcript
 * parts onto the Matrix bus (Mastra synthesizes the final response) and never
 * touches persistent `opencodeSessionId` state.
 */
export async function runEphemeralOpenCodeDispatch(
  ctx: OpenCodeBaseTurnContext,
  session: Session,
  workspacePath: string,
  dispatch: OpenCodeTurnDispatch,
  assistantMessageId: string,
  model: ModelRef,
  signal: AbortSignal | undefined,
  onSessionCreated?: (remoteId: string, client: OpenCodeClient) => void,
): Promise<OpenCodeTurnResult> {
  return runOpenCodeTurnInternal(
    ctx,
    session,
    workspacePath,
    dispatch,
    assistantMessageId,
    model,
    signal,
    {
      emitTranscriptParts: false,
      acquireSession: async (client) => {
        const remoteId = await createEphemeralTaskSession(client, workspacePath, model);
        onSessionCreated?.(remoteId, client);
        return remoteId;
      },
    },
  );
}

/**
 * Executes a native OpenCode command or skill turn against a persistent remote
 * OpenCode session, streaming live transcript parts onto the Matrix SSE bus.
 */
export async function runPersistentOpenCodeTurn(
  ctx: OpenCodePersistentTurnContext,
  session: Session,
  workspacePath: string,
  dispatch: OpenCodeTurnDispatch,
  assistantMessageId: string,
  model: ModelRef,
  signal?: AbortSignal,
): Promise<OpenCodeTurnResult> {
  return runOpenCodeTurnInternal(
    ctx,
    session,
    workspacePath,
    dispatch,
    assistantMessageId,
    model,
    signal,
    {
      emitTranscriptParts: true,
      acquireSession: (client) =>
        ensurePersistentRemoteSession(
          { store: ctx.store, ensuredSessions: ctx.ensuredSessions },
          client,
          session,
          workspacePath,
          model,
        ),
    },
  );
}

/**
 * Shared SSE execution loop against OpenCode 2.x Serve using `@opencode/client`:
 * subscribes to the V2 SSE event stream, dispatches the prompt/command/skill,
 * bridges tools/diffs/permissions, and supports `signal` interruption via `session.interrupt()`.
 */
async function runOpenCodeTurnInternal(
  ctx: OpenCodeBaseTurnContext,
  session: Session,
  workspacePath: string,
  dispatch: OpenCodeTurnDispatch,
  assistantMessageId: string,
  model: ModelRef,
  signal: AbortSignal | undefined,
  mode: {
    emitTranscriptParts: boolean;
    acquireSession: (client: OpenCodeClient) => Promise<string>;
  },
): Promise<OpenCodeTurnResult> {
  const timeoutMs = ctx.config.OPENCODE_TIMEOUT_MS;
  // This is an idle budget, not a wall-clock limit: active turns may run for
  // longer than five minutes as long as OpenCode keeps reporting progress.
  const deadline = new TurnDeadline(timeoutMs, signal);
  const combinedSignal = deadline.signal;
  const isTimedOut = () =>
    combinedSignal.reason instanceof DOMException && combinedSignal.reason.name === "TimeoutError";

  if (combinedSignal.aborted) {
    deadline.dispose();
    throw new Error("OpenCode turn aborted before start");
  }

  let client: OpenCodeClient;
  let opencodeSessionId: string;
  try {
    client = await ctx.resolveClient();
    combinedSignal.throwIfAborted();
    opencodeSessionId = await mode.acquireSession(client);
  } catch (error) {
    deadline.dispose();
    throw error;
  }

  const streamController = new AbortController();
  // Separate controller so a pending prompt HTTP request can be cancelled when
  // the turn returns without accidentally aborting it on a normal stream drain.
  const promptController = new AbortController();
  const promptSignal = AbortSignal.any([combinedSignal, promptController.signal]);

  // Track these lifecycle facts independently. In particular, an HTTP prompt
  // request settling only describes the request transport; it does NOT prove
  // the remote agent finished (or failed). A disconnect after the HTTP request
  // returns is still a disconnect until an agent terminal event is observed.
  const promptRequest: { state: "pending" | "fulfilled" | "rejected" } = { state: "pending" };
  let promptError: unknown;
  /** A terminal execution event was received over SSE. */
  let terminalEventObserved = false;
  /** Remote session reported idle over SSE. */
  let sseSessionIdleObserved = false;
  /** Whether the SSE subscription ended while not locally aborted. */
  let sseStreamEnded = false;

  let executionError: Error | null = null;
  let interrupted = false;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  let usage: { promptTokens: number; completionTokens: number } | undefined;
  const assistantMessageIds = new Set<string>();
  let turnStartedAt = Date.now();
  let turnUserMessageId: string | undefined;
  const handledPermissionIds = new Set<string>();
  let remoteInterrupted = false;

  const interruptRemoteSession = () => {
    if (remoteInterrupted) return;
    remoteInterrupted = true;
    void client.session
      .interrupt({ sessionID: opencodeSessionId }, { signal: AbortSignal.timeout(5000) })
      .catch(() => {});
  };

  const closeEventStream = () => {
    if (!streamController.signal.aborted) streamController.abort();
  };

  const onParentAbort = () => {
    interruptRemoteSession();
    closeEventStream();
  };
  combinedSignal.addEventListener("abort", onParentAbort, { once: true });

  if (combinedSignal.aborted) {
    onParentAbort();
    combinedSignal.removeEventListener("abort", onParentAbort);
    deadline.dispose();
    throw new Error(
      isTimedOut()
        ? `OpenCode turn timed out after ${timeoutMs}ms`
        : "OpenCode turn aborted before start",
    );
  }

  // Give trailing durable events (text/tool .ended/.success) a moment to
  // arrive before closing the subscription.
  const scheduleEnd = (delayMs: number) => {
    if (endTimer) clearTimeout(endTimer);
    endTimer = setTimeout(closeEventStream, delayMs);
  };
  const toolNames = new Map<string, string>();
  type StreamChannel = {
    kind: "text" | "reasoning";
    stream: StreamPartAccumulator;
    guards: Map<string, RepetitionGuard>;
    started: Set<string>;
    ended: Set<string>;
  };
  const createChannel = (kind: StreamChannel["kind"]): StreamChannel => ({
    kind,
    stream: new StreamPartAccumulator(),
    guards: new Map(),
    started: new Set(),
    ended: new Set(),
  });
  const textChannel = createChannel("text");
  const reasoningChannel = createChannel("reasoning");
  const liveToolParts = new Map<string, Extract<TranscriptPart, { kind: "tool" }>>();
  const runningToolIds = new Set<string>();
  const completedToolIds = new Set<string>();

  const emitPartStarted = (part: TranscriptPart) => {
    if (!mode.emitTranscriptParts) return;
    ctx.bus.emit(session.id, "message.part.started", {
      messageId: assistantMessageId,
      part,
    });
  };

  const emitPartUpdated = (part: TranscriptPart) => {
    if (!mode.emitTranscriptParts) return;
    ctx.bus.emit(session.id, "message.part.updated", {
      messageId: assistantMessageId,
      part,
    });
  };

  const emitPartDelta = (partId: string, kind: "text" | "reasoning", delta: string) => {
    if (!mode.emitTranscriptParts) return;
    if (!delta) return;
    ctx.bus.emit(session.id, "message.part.delta", {
      messageId: assistantMessageId,
      partId,
      kind,
      delta,
    });
  };

  const partKey = (data: Record<string, unknown>): string =>
    `${String(data.assistantMessageID ?? data.messageID ?? "message")}:${Number(
      data.ordinal ?? 0,
    )}`;

  /**
   * Abort the turn when a model degenerates into a repetition loop: replace
   * the live garbage with the clean prefix snapshot, surface an explicit
   * error, and stop both the SSE subscription and the remote session.
   */
  const abortForDegeneration = (
    channel: StreamChannel,
    key: string,
    verdict: { cleanLength: number; preview: string },
  ) => {
    const cleanText = channel.stream.partText(key).slice(0, verdict.cleanLength);
    channel.ended.add(key);
    if (cleanText) channel.stream.end(key, cleanText);
    emitPartUpdated({ kind: channel.kind, partId: key, text: cleanText });
    if (!executionError) {
      executionError = new ModelDegenerationError(verdict.preview);
    }
    interruptRemoteSession();
    closeEventStream();
  };

  const handleStreamStarted = (channel: StreamChannel, data: Record<string, unknown>) => {
    const key = partKey(data);
    if (channel.ended.has(key)) return;
    channel.stream.start(key);
    if (!channel.started.has(key)) {
      channel.started.add(key);
      emitPartStarted({ kind: channel.kind, partId: key, text: "" });
    }
  };

  const handleStreamDelta = (channel: StreamChannel, data: Record<string, unknown>) => {
    const key = partKey(data);
    if (channel.ended.has(key)) return;
    const delta = typeof data.delta === "string" ? data.delta : "";
    channel.stream.delta(key, delta);
    let guard = channel.guards.get(key);
    if (!guard) {
      guard = new RepetitionGuard();
      channel.guards.set(key, guard);
    }
    const verdict = guard.observe(delta);
    if (verdict.tripped) {
      abortForDegeneration(channel, key, verdict);
      return;
    }
    emitPartDelta(key, channel.kind, delta);
  };

  const handleStreamEnded = (channel: StreamChannel, data: Record<string, unknown>) => {
    const key = partKey(data);
    if (channel.ended.has(key)) return;
    const finalText = typeof data.text === "string" ? data.text : "";
    channel.stream.end(key, finalText);
    channel.ended.add(key);
    if (finalText) {
      emitPartUpdated({ kind: channel.kind, partId: key, text: finalText });
    }
  };

  const resolveToolName = (data: Record<string, unknown>): string => {
    const id = String(data.id ?? "");
    const cached = id ? toolNames.get(id) : undefined;
    if (cached) return cached;
    const native = data.native as { name?: unknown } | undefined;
    const name = data.name ?? native?.name;
    return typeof name === "string" && name.length > 0 ? name : "tool";
  };

  /** Unifies authoritative reconciled results and live-accumulator fallbacks. */
  const buildTurnResult = (
    reconciled: ReconciledTurn | null,
    forceInterrupted?: boolean,
  ): OpenCodeTurnResult => {
    const resolvedInterrupted = forceInterrupted ?? interrupted;
    if (reconciled?.authoritative) {
      return {
        text: reconciled.text,
        reasoning: reconciled.reasoning,
        usage: reconciled.usage ?? usage,
        interrupted: resolvedInterrupted || reconciled.interrupted,
        parts: reconciled.parts,
        ...(reconciled.finish ? { finish: reconciled.finish } : {}),
        ...(reconciled.error ? { error: reconciled.error } : {}),
        authoritative: true,
      };
    }
    return {
      text: textChannel.stream.finalText(),
      reasoning: reasoningChannel.stream.finalText(),
      usage,
      interrupted: resolvedInterrupted,
      parts: [],
      authoritative: false,
    };
  };

  const handleEvent = (evt: { type?: string; data?: Record<string, unknown> }) => {
    const data = evt.data ?? {};
    if (data.sessionID && data.sessionID !== opencodeSessionId) return;
    deadline.touch();

    const assistantMessageID =
      typeof data.assistantMessageID === "string"
        ? data.assistantMessageID
        : typeof data.messageID === "string"
          ? data.messageID
          : undefined;
    if (assistantMessageID) assistantMessageIds.add(assistantMessageID);

    switch (evt.type) {
      case "session.text.started":
      case "session.reasoning.started":
        handleStreamStarted(
          evt.type === "session.reasoning.started" ? reasoningChannel : textChannel,
          data,
        );
        break;

      case "session.text.delta":
      case "session.reasoning.delta":
        handleStreamDelta(
          evt.type === "session.reasoning.delta" ? reasoningChannel : textChannel,
          data,
        );
        break;

      case "session.text.ended":
      case "session.reasoning.ended":
        handleStreamEnded(
          evt.type === "session.reasoning.ended" ? reasoningChannel : textChannel,
          data,
        );
        break;

      case "session.tool.input.started": {
        const id = String(data.id ?? "");
        const name = typeof data.name === "string" ? data.name : undefined;
        if (id && name) toolNames.set(id, name);
        if (id) {
          const part: Extract<TranscriptPart, { kind: "tool" }> = {
            kind: "tool",
            partId: id,
            callId: id,
            toolName: name ?? "tool",
            args: {},
            status: "running",
            startedAt: new Date().toISOString(),
          };
          liveToolParts.set(id, part);
          emitPartStarted(part);
        }
        break;
      }

      case "session.tool.called": {
        const callId = String(data.id ?? crypto.randomUUID());
        if (completedToolIds.has(callId)) break;
        if (!runningToolIds.has(callId)) {
          runningToolIds.add(callId);
          deadline.suspend();
        }
        const previous = liveToolParts.get(callId);
        const part: Extract<TranscriptPart, { kind: "tool" }> = {
          kind: "tool",
          partId: callId,
          callId,
          toolName: resolveToolName(data),
          args: (data.input as Record<string, unknown>) ?? {},
          status: "running",
          startedAt: previous?.startedAt ?? new Date().toISOString(),
        };
        liveToolParts.set(callId, part);
        emitPartUpdated(part);
        break;
      }

      case "session.tool.success":
      case "session.tool.failed":
      case "session.tool.error": {
        const callId = String(data.id ?? "");
        if (callId && completedToolIds.has(callId)) break;
        if (callId) completedToolIds.add(callId);
        if (runningToolIds.delete(callId)) deadline.resume();
        const previous = liveToolParts.get(callId);
        const result = extractOpenCodeToolResult({
          content: data.content,
          error: data.error,
          output: data.output,
        });
        const part: Extract<TranscriptPart, { kind: "tool" }> = {
          kind: "tool",
          partId: callId,
          callId,
          toolName: resolveToolName(data),
          args: previous?.args ?? {},
          status: evt.type === "session.tool.success" ? "success" : "error",
          ...(result !== undefined ? { result } : {}),
          startedAt: previous?.startedAt ?? new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
        liveToolParts.set(callId, part);
        emitPartUpdated(part);
        if (callId) toolNames.delete(callId);
        break;
      }

      case "form.created": {
        const form = data.form as Record<string, unknown> | undefined;
        if (form) {
          const mapped = mapOpencodeForm(form);
          ctx.bus.emit(session.id, "form.requested", {
            form: { ...mapped, sessionId: session.id },
          });
        }
        break;
      }

      case "form.replied":
      case "form.cancelled": {
        const formId = String(data.id ?? "");
        if (formId) {
          ctx.bus.emit(session.id, "form.resolved", {
            formId,
            status: evt.type === "form.replied" ? "answered" : "cancelled",
          });
        }
        break;
      }

      case "session.usage.updated": {
        const tokens = data.tokens as
          | { input?: unknown; output?: unknown; reasoning?: unknown }
          | undefined;
        const input = Number(tokens?.input ?? 0);
        const output = Number(tokens?.output ?? 0);
        const reasoning = Number(tokens?.reasoning ?? 0);
        if (Number.isFinite(input) && Number.isFinite(output)) {
          usage = {
            promptTokens: Math.max(0, Math.trunc(input)),
            completionTokens: Math.max(0, Math.trunc(output + reasoning)),
          };
        }
        break;
      }

      case "session.execution.succeeded": {
        terminalEventObserved = true;
        // Do not abort immediately: durable text.ended/tool.success events
        // may still be in flight. `session.idle` normally shortens this.
        scheduleEnd(1_500);
        break;
      }

      case "session.execution.interrupted": {
        terminalEventObserved = true;
        interrupted = true;
        scheduleEnd(500);
        break;
      }

      case "permission.asked":
      case "permission.requested": {
        const requestID = String(data.id ?? "");
        if (requestID && !handledPermissionIds.has(requestID)) {
          handledPermissionIds.add(requestID);
          const action = String(data.action ?? "opencode.permission");
          const resources = Array.isArray(data.resources) ? data.resources.map(String) : [];
          const resourcesLabel = resources.join(", ");
          const riskLevel = classifyOpencodePermissionRisk(action, resources, workspacePath);
          // Session grants are pinned to the exact resource (command, URL or
          // path), never to the bare action, so one approval cannot whitelist
          // every later argument of the same tool.
          const scope = JSON.stringify([workspacePath, action, resourcesLabel]);
          deadline.suspend();
          void ctx.approvalGate
            .requireApproval({
              sessionId: session.id,
              engine: "opencode",
              toolName: action,
              riskLevel,
              summary: String(
                data.message ??
                  `OpenCode permission: ${action}${resourcesLabel ? ` (${resourcesLabel})` : ""}`,
              ),
              payload: data,
              scope,
              signal: combinedSignal,
            })
            .then(({ approved }) => {
              if (combinedSignal.aborted) return;
              // Never reply "always": OpenCode persists those as durable
              // project-scoped allow rules, which outlive the session. The
              // gate's own session allowlist (scope-pinned, in-memory)
              // already covers repeats within this session.
              return client.permission.reply({
                sessionID: opencodeSessionId,
                requestID,
                decision: approved ? "once" : "reject",
              });
            })
            .catch(() => {})
            .finally(() => deadline.resume());
        }
        break;
      }

      case "session.idle": {
        sseSessionIdleObserved = true;
        // Idle is the normal end signal; keep a short drain window for any
        // trailing durable events that arrive just after it.
        scheduleEnd(250);
        break;
      }

      case "session.execution.failed": {
        const errObj = data.error as { message?: string; type?: string } | string | undefined;
        const errMsg =
          typeof data.message === "string"
            ? data.message
            : typeof errObj === "string"
              ? errObj
              : typeof errObj?.message === "string"
                ? errObj.message
                : "OpenCode V2 execution failed";
        terminalEventObserved = true;
        executionError = new Error(errMsg);
        closeEventStream();
        break;
      }

      default:
        break;
    }
  };

  // Public `OpenCode.make` wraps `event.subscribe` as a single options object
  // with a native `signal`; SharedEvents forwards it to the raw SSE fetch.
  const events = client.event.subscribe({ signal: streamController.signal });
  const iterator = events[Symbol.asyncIterator]();

  const reconcile = async () => {
    try {
      const result = await reconcileTurn({
        client,
        sessionID: opencodeSessionId,
        assistantMessageIds,
        turnStartedAt,
      });
      if (result.authoritative) {
        turnUserMessageId = result.turnUserMessageId;
      }
      return result;
    } catch {
      return null;
    }
  };

  try {
    // The shared event subscription is lazy: it only connects on the first
    // next(). Wait for the connection before submitting the prompt, otherwise
    // the fastest cloud tokens/tool events are emitted before we are listening.
    //
    // Keep this Promise.race instead of an SDK timeout signal: RequestOptions
    // .signal governs the entire SSE subscription, and the SDK exposes no
    // per-next() connect timeout. Applying AbortSignal.timeout to subscribe()
    // would kill a healthy long-lived stream after 10s. On timeout the outer
    // finally aborts streamController, which cancels the pending fetch.
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    const readyTimeout = new Promise<never>((_, reject) => {
      readyTimer = setTimeout(
        () => reject(new Error("OpenCode event stream did not connect within 10s")),
        10_000,
      );
    });
    let prime: IteratorResult<{ type?: string; data?: Record<string, unknown> }>;
    try {
      prime = (await Promise.race([iterator.next(), readyTimeout])) as IteratorResult<{
        type?: string;
        data?: Record<string, unknown>;
      }>;
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
    }
    combinedSignal.throwIfAborted();
    if (prime.done) {
      throw new Error("OpenCode event stream closed before connecting");
    }

    turnStartedAt = Date.now();
    // SDK SharedEvents normally yields a connection handshake first; if a real
    // event arrives first (fast local provider), preserve it instead of dropping it.
    if (prime.value.type !== "server.connected" && prime.value.type !== "connected") {
      handleEvent(prime.value);
    }

    const dispatchTextFields =
      dispatch.kind === "skill"
        ? {}
        : {
            ...(dispatch.files?.length ? { files: dispatch.files } : {}),
            ...(dispatch.agents?.length ? { agents: dispatch.agents } : {}),
            ...(dispatch.skills?.length ? { skills: dispatch.skills } : {}),
          };
    let promptPromise: Promise<unknown>;
    if (dispatch.kind === "command") {
      promptPromise = client.session.command(
        {
          sessionID: opencodeSessionId,
          name: dispatch.name,
          text: dispatch.text,
          ...dispatchTextFields,
          ...(dispatch.delivery ? { delivery: dispatch.delivery } : {}),
        },
        { signal: promptSignal },
      );
    } else if (dispatch.kind === "skill") {
      promptPromise = client.experimental.session.skill(
        {
          sessionID: opencodeSessionId,
          id: dispatch.id,
          resume: dispatch.resume,
        },
        { signal: promptSignal },
      );
    } else {
      promptPromise = client.session.prompt(
        {
          sessionID: opencodeSessionId,
          text: dispatch.text,
          ...dispatchTextFields,
        },
        { signal: promptSignal },
      );
    }
    void promptPromise.then(
      () => {
        promptRequest.state = "fulfilled";
      },
      (err) => {
        promptRequest.state = "rejected";
        promptError = err;
        // A transport failure only aborts the turn while no agent terminal
        // signal has been observed; a completed agent may still be reconciled.
        if (!terminalEventObserved && !sseSessionIdleObserved) {
          closeEventStream();
        }
      },
    );

    let streamError: unknown = null;
    while (!streamController.signal.aborted) {
      let next: IteratorResult<{ type?: string; data?: Record<string, unknown> }>;
      try {
        next = (await iterator.next()) as IteratorResult<{
          type?: string;
          data?: Record<string, unknown>;
        }>;
      } catch (err) {
        // A local close (drain/cancel) is expected; otherwise the transport
        // dropped, which is classified below independently of the prompt HTTP
        // request's state.
        if (streamController.signal.aborted) break;
        sseStreamEnded = true;
        streamError = err;
        break;
      }
      if (next.done) {
        sseStreamEnded = true;
        break;
      }
      handleEvent(next.value);
    }

    const timedOut = isTimedOut();
    if (timedOut) throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
    if (signal?.aborted) {
      throw new DOMException("OpenCode turn aborted by caller", "AbortError");
    }

    const terminalSignalReceived =
      terminalEventObserved || sseSessionIdleObserved || executionError !== null;

    // The SSE connection ended on its own before any terminal signal. This is
    // a disconnect even when the HTTP prompt request already returned: HTTP
    // completion alone does not prove the remote agent stopped. Interrupt the
    // remote session so it cannot keep running unobserved.
    if (sseStreamEnded && !streamController.signal.aborted && !terminalSignalReceived) {
      interruptRemoteSession();
      throw new Error(
        "OpenCode event stream disconnected before the turn completed",
        streamError !== null ? { cause: streamError } : undefined,
      );
    }

    if (executionError) throw executionError;

    if (promptRequest.state === "rejected" && !terminalSignalReceived) {
      throw promptError ?? new Error("OpenCode prompt request failed");
    }

    // Agent completion and remote idle are separate facts. Even after a
    // terminal SSE event, confirm the remote session is idle before reading
    // the final messages, with a short timeout so a wedged server cannot stall
    // turn completion forever.
    let remoteSessionIdleConfirmed = sseSessionIdleObserved;
    if (!timedOut && !signal?.aborted) {
      try {
        // Honor both cancellation/idle deadline and the bounded wait budget;
        // aborting the signal cancels the underlying HTTP request via the SDK.
        await client.session.wait(
          { sessionID: opencodeSessionId },
          { signal: AbortSignal.any([combinedSignal, AbortSignal.timeout(5_000)]) },
        );
        remoteSessionIdleConfirmed = true;
      } catch {
        // Best-effort idle confirmation; timeout/cancel falls through to interrupt.
      }
    }
    if (signal?.aborted) {
      throw new DOMException("OpenCode turn aborted by caller", "AbortError");
    }
    if (!remoteSessionIdleConfirmed && !timedOut && !signal?.aborted) {
      // A terminal SSE event arrived but the remote session did not confirm
      // idle within the wait budget; stop it so it cannot keep running
      // unobserved while the turn is finalized from SSE/reconciliation.
      interruptRemoteSession();
    }
    if (isTimedOut()) throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
    if (executionError) throw executionError;

    const reconciled = await reconcile();
    return buildTurnResult(reconciled);
  } catch (err) {
    if (executionError) throw executionError;
    if (isTimedOut()) throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
    if (promptError && !signal?.aborted) throw promptError;
    if (signal?.aborted) {
      return buildTurnResult(await reconcile(), true);
    }
    if (!streamController.signal.aborted) throw err;
    return buildTurnResult(await reconcile(), true);
  } finally {
    // Sync workspace file diffs even when the turn was aborted or failed:
    // OpenCode may already have written files before the interruption. This
    // cleanup request must NOT inherit the already-aborted turn signal, so it
    // gets its own bounded timeout that cancels only the diff fetch.
    const diffs = await client.session
      .diff(
        {
          sessionID: opencodeSessionId,
          ...(turnUserMessageId ? { from: turnUserMessageId } : {}),
        },
        { signal: AbortSignal.timeout(5_000) },
      )
      .catch(() => []);
    for (const fileDiff of diffs) {
      if (!fileDiff.patch) continue;
      ctx.bus.emit(session.id, "code.diff", {
        filePath: fileDiff.file,
        originalContent: "",
        modifiedContent: "",
        unifiedDiff: fileDiff.patch,
        additions: fileDiff.additions,
        deletions: fileDiff.deletions,
        status: fileDiff.status,
        messageId: assistantMessageId,
      });
    }

    if (endTimer) clearTimeout(endTimer);
    combinedSignal.removeEventListener("abort", onParentAbort);
    deadline.dispose();
    closeEventStream();
    try {
      await iterator.return?.();
    } catch {
      // Subscription is already aborted; cleanup is best-effort.
    }
    promptController.abort();
  }
}
