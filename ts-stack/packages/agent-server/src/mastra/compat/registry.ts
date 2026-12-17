/**
 * Mastra compatibility registry.
 *
 * Every workaround in `src/mastra/compat/` records:
 * - the exact Mastra package versions it was verified against,
 * - the native limitation that forces the workaround,
 * - what upgrade change would make the workaround obsolete.
 *
 * `tests/mastra-upgrade-compat.test.ts` and `scripts/audit-mastra-compat.ts`
 * fail when an installed version drifts from this baseline, when a workaround
 * breaks against the installed API, or when a workaround is now covered by a
 * native Mastra capability and should be deleted (AGENTS.md Rule 16).
 */
export const VERIFIED_MASTRA_VERSIONS = {
  "@mastra/core": "1.89.0",
  "@mastra/pg": "1.40.0",
  "@mastra/memory": "1.43.0",
  "@mastra/rag": "2.8.3",
  "@mastra/hono": "1.7.31",
} as const;

export type MastraCompatPackage = keyof typeof VERIFIED_MASTRA_VERSIONS;

export interface MastraCompatModule {
  id: string;
  file: string;
  reason: string;
  obsoleteWhen: string;
}

export const MASTRA_COMPAT_MODULES: readonly MastraCompatModule[] = [
  {
    id: "pg-vector-halfvec",
    file: "src/mastra/compat/pg-vector.ts",
    reason:
      "PgVector.createIndex() defaults to vectorType=vector, while @mastra/core/@mastra/memory call it without vectorType for 2304-dim local embeddings that require halfvec.",
    obsoleteWhen:
      "Native PgVector.createIndex() automatically selects halfvec for dimensions > 2000.",
  },
  {
    id: "token-limiter",
    file: "src/mastra/compat/token-limiter.ts",
    reason:
      "Native TokenLimiterProcessor assumes tool-result outputs have a content array; V3 execution-denied outputs and legacy unwrapped MCP results either throw or are not normalized.",
    obsoleteWhen:
      "Native TokenLimiterProcessor accepts execution-denied outputs and normalizes legacy unwrapped tool results without throwing.",
  },
  {
    id: "internal-workflow",
    file: "src/mastra/compat/internal-workflow.ts",
    reason:
      "scoreTraces() resolves __batch-scoring-traces exclusively through the internal workflow registry; no public registry API exists in @mastra/core 1.89.0.",
    obsoleteWhen:
      "Mastra exposes a public API to register/query internal scoring workflows or registers the batch workflow itself.",
  },
  {
    id: "embedding-model",
    file: "src/mastra/compat/embedding-model.ts",
    reason:
      "Matrix's dual-mode EmbeddingProvider (MLX neural + local hash fallback) must be adapted to the AI SDK EmbeddingModel v2 contract expected by @mastra/memory and @mastra/rag.",
    obsoleteWhen:
      "Mastra natively accepts Matrix EmbeddingProvider or the local/hash provider is expressed directly as an EmbeddingModel v2.",
  },
] as const;

export interface CompatProbeResult {
  id: string;
  /** `needed`: workaround still required; `obsolete`: native covers it; `broken`: workaround no longer matches installed API. */
  status: "needed" | "obsolete" | "broken";
  detail: string;
}

export interface MastraCompatAuditResult {
  ok: boolean;
  versionDrift: Array<{ package: MastraCompatPackage; verified: string; installed: string }>;
  modules: Array<MastraCompatModule & { probe: CompatProbeResult }>;
  failures: string[];
}

/**
 * Pure evaluation used by both the CLI audit script and upgrade regression
 * tests. Injecting `installed` and `probes` lets tests simulate dependency
 * drift and obsolete/broken compatibility patches without modifying the repo.
 */
export function evaluateMastraCompatAudit(input: {
  installed: Record<MastraCompatPackage, string>;
  probes: readonly CompatProbeResult[];
  verified?: typeof VERIFIED_MASTRA_VERSIONS;
  modules?: readonly MastraCompatModule[];
}): MastraCompatAuditResult {
  const verified = input.verified ?? VERIFIED_MASTRA_VERSIONS;
  const registeredModules = input.modules ?? MASTRA_COMPAT_MODULES;
  const versionDrift = (Object.keys(verified) as MastraCompatPackage[])
    .filter((pkg) => input.installed[pkg] !== verified[pkg])
    .map((pkg) => ({
      package: pkg,
      verified: verified[pkg],
      installed: input.installed[pkg] ?? "missing",
    }));
  const probeById = new Map(input.probes.map((probe) => [probe.id, probe]));
  const modules = registeredModules.map((module) => ({
    ...module,
    probe: probeById.get(module.id) ?? {
      id: module.id,
      status: "broken" as const,
      detail: "No probe registered for this compatibility module",
    },
  }));
  const failures = [
    ...versionDrift.map(
      (drift) =>
        `Version drift: ${drift.package} verified=${drift.verified} installed=${drift.installed}. Re-audit compat modules and update the registry baseline.`,
    ),
    ...modules
      .filter((module) => module.probe.status !== "needed")
      .map(
        (module) =>
          `${module.probe.status.toUpperCase()}: ${module.id} (${module.file}) — ${module.probe.detail}. ${
            module.probe.status === "obsolete"
              ? `Cleanup candidate: ${module.obsoleteWhen}`
              : "Update or remove the compatibility workaround."
          }`,
      ),
  ];
  return { ok: failures.length === 0, versionDrift, modules, failures };
}

/**
 * Probes installed Mastra behavior to decide whether each compatibility module
 * is still required. Kept free of DB connections and network I/O so it can run
 * in unit tests and CI.
 */
export async function probeMastraCompat(): Promise<CompatProbeResult[]> {
  const results: CompatProbeResult[] = [];

  // 1. PgVector auto-halfvec selection.
  {
    const { PgVector } = await import("@mastra/pg");
    const source = PgVector.prototype.createIndex.toString();
    const autoSelectsHalfvec = /dimension\s*>\s*2_?000/.test(source) && /halfvec/.test(source);
    results.push({
      id: "pg-vector-halfvec",
      status: autoSelectsHalfvec ? "obsolete" : "needed",
      detail: autoSelectsHalfvec
        ? "Native PgVector.createIndex appears to auto-select halfvec for >2000 dimensions"
        : "Native PgVector.createIndex still defaults to vectorType=vector",
    });
  }

  // 2. TokenLimiterProcessor robustness.
  {
    const { TokenLimiterProcessor } = await import("@mastra/core/processors");
    const native = new TokenLimiterProcessor({ limit: 400, trimMode: "contiguous" });
    const denied = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tc-denied",
          toolName: "shell_exec",
          output: { type: "execution-denied", reason: "User rejected" },
        },
      ],
    };
    const legacy = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tc-legacy",
          toolName: "notes_list",
          output: { notes: ["A", "B"] },
        },
      ],
    };
    let nativeHandles = false;
    let detail = "";
    try {
      const deniedResult = await native.processLLMRequest({
        prompt: [denied],
      } as unknown as Parameters<typeof native.processLLMRequest>[0]);
      const legacyResult = await native.processLLMRequest({
        prompt: [legacy],
      } as unknown as Parameters<typeof native.processLLMRequest>[0]);
      const legacyOut = (
        legacyResult?.prompt?.[0] as { content?: Array<{ output?: { type?: string } }> } | undefined
      )?.content?.[0]?.output;
      const normalizedLegacy =
        legacyOut?.type === "json" || legacyOut?.type === "content" || legacyOut?.type === "text";
      nativeHandles = Boolean(deniedResult?.prompt) && normalizedLegacy;
      detail = nativeHandles
        ? "Native TokenLimiterProcessor handled execution-denied and normalized legacy tool outputs"
        : "Native TokenLimiterProcessor no longer throws but did not normalize legacy tool outputs";
    } catch (err) {
      detail = `Native TokenLimiterProcessor still throws: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
    results.push({
      id: "token-limiter",
      status: nativeHandles ? "obsolete" : "needed",
      detail,
    });
  }
  try {
    const [{ Mastra }, { scoreTracesWorkflow }] = await Promise.all([
      import("@mastra/core"),
      import("@mastra/core/evals/scoreTraces"),
    ]);
    const hasHas = typeof Mastra.prototype.__hasInternalWorkflow === "function";
    const hasRegister = typeof Mastra.prototype.__registerInternalWorkflow === "function";
    const hasWorkflow = typeof scoreTracesWorkflow?.id === "string";
    const ok = hasHas && hasRegister && hasWorkflow;
    results.push({
      id: "internal-workflow",
      status: ok ? "needed" : "broken",
      detail: ok
        ? `Internal workflow APIs present (${scoreTracesWorkflow.id})`
        : `Missing internal workflow API (has=${hasHas}, register=${hasRegister}, workflow=${hasWorkflow})`,
    });
  } catch (err) {
    results.push({
      id: "internal-workflow",
      status: "broken",
      detail: `Failed to load scoreTraces workflow: ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }
  try {
    const [{ EmbeddingProvider }, { createMastraEmbeddingModel }] = await Promise.all([
      import("@matrix-agent/core-infra"),
      import("./embedding-model.ts"),
    ]);
    const embedder = new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
    const model = createMastraEmbeddingModel(embedder);
    const specOk = model.specificationVersion === "v2";
    const result = await model.doEmbed({ values: ["matrix mastra compat probe"] });
    const embedOk = Array.isArray(result.embeddings) && (result.embeddings[0]?.length ?? 0) > 0;
    results.push({
      id: "embedding-model",
      status: specOk && embedOk ? "needed" : "broken",
      detail:
        specOk && embedOk
          ? "EmbeddingProvider adapted to EmbeddingModel v2"
          : `Adapter contract mismatch (specOk=${specOk}, embedOk=${embedOk})`,
    });
  } catch (err) {
    results.push({
      id: "embedding-model",
      status: "broken",
      detail: `Failed to adapt EmbeddingProvider: ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }

  return results;
}
