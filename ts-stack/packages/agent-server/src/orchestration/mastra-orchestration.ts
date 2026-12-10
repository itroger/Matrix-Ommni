import type { Mastra } from "@mastra/core";
import { CachingPubSub, EventEmitterPubSub } from "@mastra/core/events";
import {
  AvailableHooks,
  __hookHandlerCount,
  deregisterHook,
  executeHook,
  registerHook,
} from "@mastra/core/hooks";
import {
  InMemoryNotificationsStorage,
  createNotificationInboxTool,
  dispatchDueNotifications,
  type CreateNotificationInput,
  type NotificationRecord,
} from "@mastra/core/notifications";
import {
  GoalSignalProvider,
  TaskSignalProvider,
  TimeSignalProvider,
  WebhookSignalProvider,
  createSignal,
  isCreatedAgentSignal,
  type CreatedAgentSignal,
} from "@mastra/core/signals";
import {
  InProcessStrategy,
  MastraWorker,
} from "@mastra/core/worker";
import {
  WORKFLOW_BUILDER_SUPPORTED_STEP_TYPES,
  createWorkflowBuilderAgent,
  normalizeWorkflowBuilderDefinition,
  preflightWorkflowDefinition,
} from "@mastra/core/workflows/builder";

export {
  AvailableHooks,
  CachingPubSub,
  EventEmitterPubSub,
  GoalSignalProvider,
  InMemoryNotificationsStorage,
  InProcessStrategy,
  MastraWorker,
  TaskSignalProvider,
  TimeSignalProvider,
  WORKFLOW_BUILDER_SUPPORTED_STEP_TYPES,
  WebhookSignalProvider,
  createNotificationInboxTool,
  createSignal,
  createWorkflowBuilderAgent,
  deregisterHook,
  dispatchDueNotifications,
  executeHook,
  isCreatedAgentSignal,
  normalizeWorkflowBuilderDefinition,
  preflightWorkflowDefinition,
  registerHook,
};

export interface ScorerHookAuditEntry {
  scorerId: string;
  score: number;
  entityId?: string;
  timestamp: string;
}

export interface MatrixOrchestrationEngineDeps {
  mastra: Mastra;
}

const MAX_HOOK_AUDIT = 100;
const MAX_SIGNAL_LOG = 100;

/**
 * Unifies Mastra's eventing, signals, lifecycle hooks, notification inbox,
 * declarative workflow builder, and worker introspection primitives:
 * - `@mastra/core/events` (`EventEmitterPubSub`, `CachingPubSub`)
 * - `@mastra/core/signals` (`createSignal`, `TimeSignalProvider`, `WebhookSignalProvider`, `TaskSignalProvider`, `GoalSignalProvider`)
 * - `@mastra/core/hooks` (`AvailableHooks`, `registerHook`, `deregisterHook`, `executeHook`)
 * - `@mastra/core/notifications` (`InMemoryNotificationsStorage`, `createNotificationInboxTool`, `dispatchDueNotifications`)
 * - `@mastra/core/workflows/builder` (`preflightWorkflowDefinition`, `normalizeWorkflowBuilderDefinition`, `createWorkflowBuilderAgent`)
 * - `@mastra/core/worker` (`MastraWorker`, `InProcessStrategy`)
 */
export class MatrixOrchestrationEngine {
  private readonly mastra: Mastra;
  private readonly notifications: InMemoryNotificationsStorage;
  private readonly timeSignalProvider: TimeSignalProvider;
  private readonly webhookSignalProvider: WebhookSignalProvider;
  private readonly scorerHookLog: ScorerHookAuditEntry[] = [];
  private readonly recentSignals: Array<{
    id: string;
    source: string;
    content: string;
    timestamp: string;
  }> = [];
  private readonly scorerHookHandler: (input: {
    scorer?: { id?: string; name?: string };
    score?: number;
    entity?: { id?: string };
  }) => void;
  private disposed = false;

  constructor(deps: MatrixOrchestrationEngineDeps) {
    this.mastra = deps.mastra;
    this.notifications = new InMemoryNotificationsStorage();
    this.timeSignalProvider = new TimeSignalProvider();
    this.webhookSignalProvider = new WebhookSignalProvider({
      id: "matrix-webhook-signals",
      name: "Matrix Webhook Signals",
    });

    this.scorerHookHandler = (input) => {
      this.scorerHookLog.unshift({
        scorerId: String(input?.scorer?.id ?? input?.scorer?.name ?? "unknown"),
        score: typeof input?.score === "number" ? input.score : 0,
        entityId: input?.entity?.id ? String(input.entity.id) : undefined,
        timestamp: new Date().toISOString(),
      });
      if (this.scorerHookLog.length > MAX_HOOK_AUDIT) {
        this.scorerHookLog.length = MAX_HOOK_AUDIT;
      }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerHook(AvailableHooks.ON_SCORER_RUN, this.scorerHookHandler as any);
  }

  /** Publishes an event onto `mastra.pubsub`. */
  async publishEvent(topic: string, type: string, data: unknown, runId?: string): Promise<void> {
    await this.mastra.pubsub.publish(topic, {
      runId: runId ?? crypto.randomUUID(),
      type,
      data,
    });
  }

  /** Emits a structured `@mastra/core/signals` `CreatedAgentSignal` and records it. */
  emitSignal(params: {
    source: string;
    content: string;
    type?: "user" | "reactive" | "notification";
    metadata?: Record<string, unknown>;
  }): CreatedAgentSignal {
    const signal = createSignal({
      type: params.type ?? "reactive",
      contents: params.content,
      metadata: {
        source: params.source,
        ...(params.metadata ?? {}),
      },
    });
    this.recentSignals.unshift({
      id: crypto.randomUUID(),
      source: params.source,
      content: params.content,
      timestamp: new Date().toISOString(),
    });
    if (this.recentSignals.length > MAX_SIGNAL_LOG) {
      this.recentSignals.length = MAX_SIGNAL_LOG;
    }
    return signal;
  }

  listSignals(limit = 50) {
    return this.recentSignals.slice(0, Math.min(Math.max(limit, 1), MAX_SIGNAL_LOG));
  }

  listHookEvents(limit = 50): ScorerHookAuditEntry[] {
    return this.scorerHookLog.slice(0, Math.min(Math.max(limit, 1), MAX_HOOK_AUDIT));
  }

  /** Creates a notification record in Mastra's `NotificationsStorage`. */
  async createNotification(input: CreateNotificationInput): Promise<NotificationRecord> {
    return this.notifications.createNotification(input);
  }

  /** Lists notifications for a thread from Mastra's `NotificationsStorage`. */
  async listNotifications(threadId: string, limit = 50): Promise<NotificationRecord[]> {
    return this.notifications.listNotifications({ threadId, limit });
  }

  /** Returns the native `@mastra/core/notifications` inbox tool bound to this storage. */
  getNotificationInboxTool() {
    return createNotificationInboxTool({ storage: this.notifications });
  }

  /** Validates and normalizes a declarative workflow definition via `@mastra/core/workflows/builder`. */
  preflightWorkflow(rawDefinition: unknown) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const normalized = normalizeWorkflowBuilderDefinition(rawDefinition as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const preflight = preflightWorkflowDefinition(normalized as any);
    return { normalized, preflight };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    deregisterHook(AvailableHooks.ON_SCORER_RUN, this.scorerHookHandler as any);
  }

  getStatus() {
    return {
      engines: [
        "@mastra/core/events",
        "@mastra/core/signals",
        "@mastra/core/hooks",
        "@mastra/core/notifications",
        "@mastra/core/workflows/builder",
        "@mastra/core/worker",
      ],
      pubsub: this.mastra.pubsub.constructor?.name ?? "EventEmitterPubSub",
      signalProviders: [
        this.timeSignalProvider.id,
        this.webhookSignalProvider.id,
        "task",
        "goal",
      ],
      scorerHookListeners: __hookHandlerCount(AvailableHooks.ON_SCORER_RUN),
      recentHookEvents: this.scorerHookLog.length,
      recentSignals: this.recentSignals.length,
      supportedBuilderStepTypes: [...WORKFLOW_BUILDER_SUPPORTED_STEP_TYPES],
    };
  }
}
