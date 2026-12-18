import type { CoreConfig, MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Hono } from "hono";
import type { MatrixEvalsEngine } from "../mastra/evals/mastra-evals.ts";
import type { MatrixAgentNetworkEngine } from "../mastra/network/mastra-network.ts";
import type { MatrixRagEngine } from "../mastra/rag/mastra-rag.ts";
import type { MatrixVoiceEngine } from "../mastra/voice/mastra-voice.ts";
import { registerNetworkRoutes } from "./mastra/network-routes.ts";
import { registerObservabilityRoutes } from "./mastra/observability-routes.ts";
import { registerRagRoutes } from "./mastra/rag-routes.ts";

export interface MastraRoutesDeps {
  store: MatrixPostgresStore;
  config?: Pick<
    CoreConfig,
    "OBSERVABILITY_ENABLED" | "OBSERVABILITY_OTLP_ENDPOINT" | "OBSERVABILITY_SERVICE_NAME"
  >;
  ragEngine: MatrixRagEngine;
  networkEngine: MatrixAgentNetworkEngine;
  evalsEngine: MatrixEvalsEngine;
  voiceEngine?: MatrixVoiceEngine;
}

/**
 * Registers Matrix-specific REST routes under the `@mastra/hono` API prefix
 * (default `/api/mastra/matrix/*`).
 *
 * Capabilities covered by the native `@mastra/hono` `MastraServer` surface
 * (agents, memory, workflows, scores, datasets, schedules, voice speakers/stt/tts,
 * logs, observability traces) are served natively at `{MASTRA_API_PREFIX}/*`.
 * Only Matrix-specific business endpoints consumed by clients remain here,
 * split by domain into `./mastra/*-routes.ts`:
 * - Observability config summary / Evals summary / Voice engine status
 * - Local RAG Knowledge Base (`{basePath}/rag/*`)
 * - Agent Network Matrix orchestration (`{basePath}/network/agents|run`; live streaming uses the
 *   native Mastra `POST {MASTRA_API_PREFIX}/agents/networkSupervisor/network` stream)
 */
export function registerMastraRoutes(app: Hono, basePath: string, deps: MastraRoutesDeps): void {
  registerObservabilityRoutes(app, basePath, {
    config: deps.config,
    evalsEngine: deps.evalsEngine,
    voiceEngine: deps.voiceEngine,
  });
  registerRagRoutes(app, basePath, { ragEngine: deps.ragEngine });
  registerNetworkRoutes(app, basePath, { networkEngine: deps.networkEngine });
}
