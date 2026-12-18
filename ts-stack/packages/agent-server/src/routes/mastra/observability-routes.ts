import type { CoreConfig } from "@matrix-agent/core-infra";
import type { Hono } from "hono";
import type { MatrixEvalsEngine } from "../../mastra/evals/mastra-evals.ts";
import type { MatrixVoiceEngine } from "../../mastra/voice/mastra-voice.ts";

export interface ObservabilityRoutesDeps {
  config?: Pick<
    CoreConfig,
    "OBSERVABILITY_ENABLED" | "OBSERVABILITY_OTLP_ENDPOINT" | "OBSERVABILITY_SERVICE_NAME"
  >;
  evalsEngine: MatrixEvalsEngine;
  voiceEngine?: MatrixVoiceEngine;
}

/** Observability summary, evals summary, and voice status endpoints. */
export function registerObservabilityRoutes(
  app: Hono,
  basePath: string,
  deps: ObservabilityRoutesDeps,
): void {
  const { config, evalsEngine, voiceEngine } = deps;

  app.get(`${basePath}/observability/summary`, (c) => {
    return c.json({
      serviceName: config?.OBSERVABILITY_SERVICE_NAME ?? "matrix-agent",
      otelEnabled: config?.OBSERVABILITY_ENABLED ?? false,
      otlpEndpoint: config?.OBSERVABILITY_OTLP_ENDPOINT ?? null,
    });
  });

  // ---------------------------------------------------------------------------
  // Mastra Evals (@mastra/evals summary)
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/evals`, async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(await evalsEngine.getSummary(limit));
  });

  // ---------------------------------------------------------------------------
  // Mastra Voice (@mastra/core/voice — engine status; realtime WS lives at
  // `{MASTRA_API_PREFIX}/matrix/voice/realtime`)
  //
  // Speaker listing, STT (`/agents/:agentId/voice/listen`), and TTS
  // (`/agents/:agentId/voice/speak`) are served natively for the `matrixChat`
  // agent at `{MASTRA_API_PREFIX}/agents/matrixChat/voice/*`.
  // ---------------------------------------------------------------------------
  if (voiceEngine) {
    app.get(`${basePath}/voice/status`, async (c) => {
      return c.json(await voiceEngine.getStatus());
    });
  }
}
