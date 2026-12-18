import { isDeepStrictEqual } from "node:util";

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
  "@mastra/core": "1.90.0",
  "@mastra/pg": "1.41.0",
  "@mastra/memory": "1.45.0",
  "@mastra/rag": "2.8.4",
  "@mastra/hono": "1.7.32",
} as const;

export type MastraCompatPackage = keyof typeof VERIFIED_MASTRA_VERSIONS;

export interface MastraCompatModule {
  id: string;
  file: string;
  /** Dependency versions this workaround was verified against. */
  verified: string;
  /** Native API capability gap that forces the workaround. */
  reason: string;
  /** Matrix product behavior that depends on the workaround. */
  businessScenario: string;
  /** Condition under which the workaround can be deleted. */
  obsoleteWhen: string;
  /** Regression tests covering the retained behavior. */
  tests: string;
}

export const MASTRA_COMPAT_MODULES: readonly MastraCompatModule[] = [
  {
    id: "pg-vector-halfvec",
    file: "src/mastra/compat/pg-vector.ts",
    verified: "@mastra/pg@1.41.0, @mastra/core@1.90.0, @mastra/memory@1.45.0",
    reason:
      "PgVector.createIndex() accepts vectorType but defaults to vector; Knowledge uses knowledgeIndexOptions(), but semantic recall and observational memory omit vectorType. VectorIndexConfig has no vectorType field.",
    businessScenario:
      "Local EmbeddingGemma-2 produces 2304-dim vectors; pgvector HNSW on vector caps at 2000 dimensions, so Matrix auto-selects halfvec for dimensions > 2000 without touching existing indexes.",
    obsoleteWhen:
      "Native PgVector.createIndex() automatically selects halfvec for dimensions > 2000 or Mastra's public indexConfig/config API can pass vectorType through internal createIndex calls.",
    tests:
      "tests/mastra-memory.test.ts (halfvec/explicit vectorType cases), tests/rag-comparison.test.ts (isolated PostgreSQL halfvec(2304) check).",
  },
  {
    id: "token-limiter",
    file: "src/mastra/compat/token-limiter.ts",
    verified: "@mastra/core@1.90.0",
    reason:
      "Native TokenLimiterProcessor counts V3 denials and raw MCP results but leaves legacy results unwrapped for providers.",
    businessScenario:
      "Historical @mastra/mcp messages and approval denial results must remain loadable and token-limited without mutating stored message history.",
    obsoleteWhen:
      "Native TokenLimiterProcessor normalizes legacy unwrapped tool results for providers.",
    tests:
      "tests/mastra-memory.test.ts (V2/V3 tool-result formats, execution-denied, legacy MCP outputs, contiguous trim), tests/mastra-upgrade-compat.test.ts (native vs compat probe).",
  },
  {
    id: "internal-workflow",
    file: "src/mastra/compat/internal-workflow.ts",
    verified: "@mastra/core@1.90.0",
    reason:
      "scoreTraces() resolves __batch-scoring-traces exclusively through Mastra.__getInternalWorkflow(); @mastra/core@1.90.0 exposes no public API to register internal scoring workflows or auto-register them.",
    businessScenario:
      "Matrix observability exposes native scoreTraces batch scoring for captured agent traces from its unified Mastra runtime.",
    obsoleteWhen:
      "Mastra exposes a public API to register/query internal scoring workflows or registers the batch workflow itself.",
    tests: "tests/mastra-upgrade-compat.test.ts, tests/mastra-observability.test.ts.",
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
    const { Memory } = await import("@mastra/memory");
    class ProbeMemory extends Memory {
      probeIndex() {
        return this.createEmbeddingIndex(2304);
      }
    }
    const vector = new PgVector({
      id: "compat-probe",
      connectionString: "postgres://localhost/probe",
    });
    try {
      const knowledge = vector.knowledgeIndexOptions(2304).vectorType;
      const calls: Parameters<typeof vector.createIndex>[0][] = [];
      vector.createIndex = async (params) => {
        calls.push(params);
      };
      await new ProbeMemory({ vector }).probeIndex();
      const memory = calls[0];
      // The driver has no public dry-run API. Flag changes to its default for review.
      const source = PgVector.prototype.createIndex.toString();
      const defaultsToVector = /vectorType\s*=\s*["']vector["']/.test(source);
      const auto = /dimension\s*>\s*(?:2_?000|2e3)\b/.test(source) && /halfvec/.test(source);
      const status =
        knowledge !== "halfvec" || memory?.dimension !== 2304
          ? "broken"
          : auto
            ? "obsolete"
            : !defaultsToVector || memory.vectorType !== undefined
              ? "broken"
              : "needed";
      results.push({
        id: "pg-vector-halfvec",
        status,
        detail: `2304 dimensions: Knowledge=${knowledge}, semantic recall=${memory?.vectorType ?? "driver default"}, driver defaults to vector=${defaultsToVector}, possible auto-selection=${auto}. Review observational memory separately if this changes.`,
      });
    } catch (error) {
      results.push({ id: "pg-vector-halfvec", status: "broken", detail: String(error) });
    } finally {
      await vector.disconnect();
    }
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
    // The SDK signature is V2. Probe V3 and persisted raw messages at the boundary.
    async function probeOutput(message: typeof denied | typeof legacy): Promise<unknown> {
      const args = { prompt: [message] } as unknown as Parameters<
        typeof native.processLLMRequest
      >[0];
      const result = await native.processLLMRequest(args);
      // Within budget the processor can return void, leaving the input unchanged.
      const first = (result?.prompt ?? args.prompt)[0];
      const part = first?.role === "tool" ? first.content[0] : undefined;
      return part?.type === "tool-result" ? part.output : undefined;
    }
    try {
      const denial = await probeOutput(denied);
      const output = await probeOutput(legacy);
      const preserved = isDeepStrictEqual(denial, {
        type: "execution-denied",
        reason: "User rejected",
      });
      const raw = isDeepStrictEqual(output, { notes: ["A", "B"] });
      const normalized = isDeepStrictEqual(output, { type: "json", value: { notes: ["A", "B"] } });
      results.push({
        id: "token-limiter",
        status: !preserved ? "broken" : normalized ? "obsolete" : raw ? "needed" : "broken",
        detail: `Native execution-denied preserved=${preserved}, legacy MCP normalized=${normalized}, raw preserved=${raw}`,
      });
    } catch (error) {
      results.push({ id: "token-limiter", status: "broken", detail: String(error) });
    }
  }
  try {
    const [{ Mastra }, { scoreTracesWorkflow }] = await Promise.all([
      import("@mastra/core"),
      import("@mastra/core/evals/scoreTraces"),
    ]);
    const mastra = new Mastra({ logger: false });
    const id = scoreTracesWorkflow.id;
    const registered = mastra.__hasInternalWorkflow(id);
    const canRegister = typeof mastra.__registerInternalWorkflow === "function";
    results.push({
      id: "internal-workflow",
      status: registered ? "obsolete" : canRegister ? "needed" : "broken",
      detail: `Fresh Mastra runtime: ${id} registered=${registered}, registration available=${canRegister}`,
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

  return results;
}
