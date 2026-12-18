import type {
  CoreConfig,
  EmbeddingProvider,
  ImageGenProvider,
  MatrixPostgresStore,
  ModelRouter,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { MemoryBridge } from "../../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { OpenCodeV2Engine } from "../../engines/opencode-engine.ts";
import type { MatrixMCPHub } from "../../mastra/mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../../mastra/memory/mastra-memory.ts";
import type { SessionTurnQueue } from "../../turns/turn-queue.ts";

export interface CoreRoutesDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  modelRouter: ModelRouter;
  mcpHub: MatrixMCPHub;
  imageGen: ImageGenProvider;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  memoryBridge: MemoryBridge;
  approvalGate: ApprovalGate;
  turns: SessionTurnQueue;
  /** Set while delete/truncate is stopping a turn, so partial output is discarded. */
  discardPartialOnStop: Set<string>;
}
