import type { Mastra } from "@mastra/core";
import { Classifier, MastraDecisionModel } from "@mastra/core/classifier";
import { InMemoryKnowledgeStorage, Knowledge } from "@mastra/core/knowledge";
import {
  THINKING_LEVEL_VALUES,
  getAnthropicThinkingCapability,
  getAvailableThinkingLevelsForModel,
  isThinkingLevelSetting,
} from "@mastra/core/llm/reasoning";
import {
  MISSING,
  collectInvalidPredicatePaths,
  createPredicateEvaluator,
  derivePredicateLabel,
  normalizePredicatePath,
  predicateSchema,
  walk,
  type Predicate,
} from "@mastra/core/predicate";
import { InMemoryStore } from "@mastra/core/storage";
import { InMemoryAgentsStorage } from "@mastra/core/storage/domains/agents";
import { InMemoryMCPClientsStorage } from "@mastra/core/storage/domains/mcp-clients";
import { InMemoryPromptBlocksStorage } from "@mastra/core/storage/domains/prompt-blocks";
import { InMemorySkillsStorage } from "@mastra/core/storage/domains/skills";

export {
  Classifier,
  InMemoryAgentsStorage,
  InMemoryKnowledgeStorage,
  InMemoryMCPClientsStorage,
  InMemoryPromptBlocksStorage,
  InMemorySkillsStorage,
  Knowledge,
  MISSING,
  MastraDecisionModel,
  THINKING_LEVEL_VALUES,
  collectInvalidPredicatePaths,
  createPredicateEvaluator,
  derivePredicateLabel,
  getAnthropicThinkingCapability,
  getAvailableThinkingLevelsForModel,
  isThinkingLevelSetting,
  normalizePredicatePath,
  predicateSchema,
  walk,
};

export interface MatrixSemanticEngineDeps {
  mastra: Mastra;
}

/**
 * Exposes Mastra's semantic, reasoning, predicate, and extended storage-domain
 * primitives:
 * - `@mastra/core/knowledge` (`Knowledge` + `InMemoryKnowledgeStorage`)
 * - `@mastra/core/classifier` (`Classifier` / `MastraDecisionModel`)
 * - `@mastra/core/predicate` (`predicateSchema`, `createPredicateEvaluator`, `walk`)
 * - `@mastra/core/llm/reasoning` (`getAvailableThinkingLevelsForModel`, `THINKING_LEVEL_VALUES`)
 * - `@mastra/core/storage/domains/*` (`agents`, `prompt-blocks`, `skills`, `mcp-clients`)
 */
export class MatrixSemanticEngine {
  private readonly mastra: Mastra;
  private readonly fallbackStore: InMemoryStore;
  private readonly knowledge: Knowledge;
  private readonly predicateEvaluator: (pred: Predicate, ctx: Record<string, unknown>) => boolean;

  constructor(deps: MatrixSemanticEngineDeps) {
    this.mastra = deps.mastra;
    this.fallbackStore = new InMemoryStore({ id: "matrix-semantic-fallback" });
    this.knowledge = new Knowledge({
      id: "matrix-knowledge",
      description: "Matrix Agent structured knowledge page graph (@mastra/core/knowledge).",
      scopes: {},
      storage: (this.mastra.getStorage() ?? this.fallbackStore) as NonNullable<
        ConstructorParameters<typeof Knowledge>[0]["storage"]
      >,
    });
    this.predicateEvaluator = createPredicateEvaluator<Record<string, unknown>>((rawPath, ctx) => {
      const normalized = normalizePredicatePath(rawPath);
      if (normalized === MISSING) return MISSING;
      return walk(ctx, normalized);
    });
  }

  getKnowledge(): Knowledge {
    return this.knowledge;
  }

  /**
   * Validates a declarative `@mastra/core/predicate` AST via `predicateSchema`
   * and evaluates it against `context`.
   */
  evaluatePredicate(
    rawPredicate: unknown,
    context: Record<string, unknown>,
    allowedRoots?: string[],
  ): {
    valid: boolean;
    result: boolean;
    label: string;
    invalidPaths: string[];
  } {
    const parsed = predicateSchema.parse(rawPredicate);
    const invalidPaths = allowedRoots?.length
      ? collectInvalidPredicatePaths(parsed, allowedRoots)
      : [];
    const label = derivePredicateLabel(parsed);
    const result = this.predicateEvaluator(parsed, context);
    return {
      valid: invalidPaths.length === 0,
      result,
      label,
      invalidPaths,
    };
  }

  /**
   * Introspects model reasoning / thinking-level capabilities via
   * `@mastra/core/llm/reasoning`.
   */
  inspectModelReasoning(provider: string, modelId: string) {
    const anthropicCapability = getAnthropicThinkingCapability(modelId);
    const supportedLevels = getAvailableThinkingLevelsForModel(provider);
    return {
      provider,
      modelId,
      supportedLevels,
      allLevels: [...THINKING_LEVEL_VALUES],
      anthropicCapability,
    };
  }

  /**
   * Resolves extended Mastra storage domains (`agents`, `promptBlocks`, `skills`,
   * `mcpClients`) from `mastra.getStorage()` with automatic in-memory fallback.
   */
  async getStorageDomains() {
    const storage = this.mastra.getStorage();
    const [agents, promptBlocks, skills, mcpClients] = await Promise.all([
      storage?.getStore("agents").catch(() => undefined),
      storage?.getStore("promptBlocks").catch(() => undefined),
      storage?.getStore("skills").catch(() => undefined),
      storage?.getStore("mcpClients").catch(() => undefined),
    ]);
    return {
      agents: agents ?? this.fallbackStore.stores.agents,
      promptBlocks: promptBlocks ?? this.fallbackStore.stores.promptBlocks,
      skills: skills ?? this.fallbackStore.stores.skills,
      mcpClients: mcpClients ?? this.fallbackStore.stores.mcpClients,
    };
  }

  getStatus() {
    return {
      engines: [
        "@mastra/core/knowledge",
        "@mastra/core/classifier",
        "@mastra/core/predicate",
        "@mastra/core/llm/reasoning",
        "@mastra/core/storage/domains/agents",
        "@mastra/core/storage/domains/prompt-blocks",
        "@mastra/core/storage/domains/skills",
        "@mastra/core/storage/domains/mcp-clients",
      ],
      knowledgeId: this.knowledge.id,
      thinkingLevels: [...THINKING_LEVEL_VALUES],
      storageDomains: ["agents", "promptBlocks", "skills", "mcpClients"],
    };
  }
}
