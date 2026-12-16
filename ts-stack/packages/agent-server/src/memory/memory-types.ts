import type { MastraCompositeStore } from "@mastra/core/storage";
import type { MastraEmbeddingModel, MastraVector } from "@mastra/core/vector";
import type { PgVector, PostgresStore } from "@mastra/pg";
import type {
  CoreConfig,
  EmbeddingProvider,
  MatrixPostgresStore,
  ModelRouter,
} from "@matrix-agent/core-infra";

/**
 * Structured Working Memory Markdown template used by `@mastra/memory`.
 *
 * Resource-scoped: Mastra automatically injects this template (and its latest
 * populated content) into the agent's system message via the built-in
 * `WorkingMemory` input processor, and exposes `updateWorkingMemory` so the
 * agent keeps it up to date across all conversation threads.
 */
export const MATRIX_WORKING_MEMORY_TEMPLATE = `# User Profile

## Identity
- **Name**:
- **Role / Occupation**:
- **Location / Timezone**:
- **Preferred Language**:

## Tech Stack & Workspace
- **Primary Languages & Frameworks**:
- **Active Repositories / Projects**:
- **Preferred Tools & Workflows**:

## Communication & Style Preferences
- **Response Style**:
- **Code & Formatting Conventions**:

## Ongoing Goals & Priorities
- **Current Focus**:
- **Upcoming Deadlines / Milestones**:

## Key Facts & Decisions
- **Important Context**:
`;

/**
 * Anchor thread ID used when reading/writing resource-scoped Working Memory
 * or saving cross-mode notes outside a specific chat session.
 */
export const DEFAULT_WORKING_MEMORY_THREAD_ID = "matrix-working-memory-anchor";

/** Default tools whose verbose historical payloads are filtered from older steps. */
export const DEFAULT_FILTERED_TOOLS: readonly string[] = [
  "image.generate",
  "image.edit",
  "rag_ingest_path",
];

export interface MemoryRecallHit {
  id: string;
  sessionId: string | null;
  threadId: string;
  role: string;
  sourceMode: "chat" | "code" | "system";
  kind: "fact" | "preference" | "decision" | "summary" | "code_context";
  content: string;
  importance: number;
  metadata: Record<string, unknown>;
  similarity?: number;
  createdAt: string;
}

export interface MemoryThreadSummary {
  id: string;
  resourceId: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface MemoryEngineStatus {
  engine: "@mastra/memory";
  storage: string;
  vector: string;
  resourceId: string;
  workingMemory: {
    enabled: boolean;
    scope: "resource" | "thread";
    template: string;
  };
  semanticRecall: {
    enabled: boolean;
    scope: "resource" | "thread";
    topK: number;
    messageRange: { before: number; after: number };
    threshold: number;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  processors: {
    messageHistory: {
      lastMessages: number;
      maxTokens: number;
      atMaxRemoveTokens: number;
    };
    toolCallFilter: {
      filterAfterToolSteps: number;
      preserveModelOutput: boolean;
      excludedTools: string[];
    };
    tokenLimiter: {
      defaultLocalLimit: number;
      defaultCloudLimit: number;
    };
  };
  observationalMemory: {
    enabled: boolean;
    scope: "thread" | "resource";
    messageTokens: number;
    observationTokens: number;
    asyncBuffering: boolean;
    trackedEvents: number;
  };
}

export interface MatrixMemoryEngineDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  modelRouter?: ModelRouter;
  /** Optional shared `pg.Pool` (reused from `MatrixPostgresStore` for `PostgresStore` to avoid opening duplicate pools). */
  pool?: ReturnType<MatrixPostgresStore["getPool"]>;
  /** Optional custom storage adapter (defaults to `@mastra/pg` `PostgresStore`). */
  storage?: MastraCompositeStore | PostgresStore;
  /** Optional custom vector adapter (defaults to `MatrixPgVector` extending `@mastra/pg` `PgVector`). */
  vector?: MastraVector<any> | PgVector;
  /** Optional custom embedder (defaults to `createMastraEmbeddingModel(embedder)`). */
  mastraEmbedder?: MastraEmbeddingModel<string>;
}
