import { randomUUID } from "node:crypto";
import type { Mastra } from "@mastra/core";
import {
  createDatasetSnapshot,
  Dataset,
  DatasetsManager,
  EXPERIMENT_NOT_DURABLE,
  parseDatasetSnapshot,
  type DatasetSnapshot,
  type DatasetSnapshotOptions,
  type StartExperimentAsyncConfig,
  type StartExperimentConfig,
} from "@mastra/core/datasets";
import type { MastraScorer } from "@mastra/core/evals";
import type {
  DatasetItem,
  DatasetItemPayload,
  DatasetRecord,
  DatasetVersion,
  Experiment,
  ListDatasetsOutput,
  ListExperimentResultsOutput,
  ListExperimentsOutput,
  TargetType,
} from "@mastra/core/storage";
import { parseEvalDatasetJsonl, type MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export {
  Dataset,
  DatasetsManager,
  EXPERIMENT_NOT_DURABLE,
  createDatasetSnapshot,
  parseDatasetSnapshot,
  type DatasetSnapshot,
  type DatasetSnapshotOptions,
};

export interface MatrixDatasetsEngineDeps {
  mastra: Mastra;
  evalsEngine?: MatrixEvalsEngine;
  telemetry?: MatrixTelemetry;
}

export interface CreateDatasetParams {
  id?: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
  groundTruthSchema?: unknown;
  metadata?: Record<string, unknown>;
  targetType?: TargetType;
  targetIds?: string[];
  scorerIds?: string[];
  items?: DatasetItemPayload[];
}

export interface ImportJsonlResult {
  datasetId: string;
  importedCount: number;
  items: DatasetItem[];
}

export interface RunDatasetExperimentParams {
  datasetId: string;
  name?: string;
  description?: string;
  targetType: TargetType;
  targetId: string;
  scorerIds?: string[];
  scorers?: Array<MastraScorer<any, any, any, any> | string>;
  version?: number;
  maxConcurrency?: number;
  itemTimeout?: number;
  async?: boolean;
  durable?: boolean;
  metadata?: Record<string, unknown>;
}

export interface RunJsonlExperimentParams {
  datasetName: string;
  description?: string;
  rawJsonl: string;
  targetType: TargetType;
  targetId: string;
  scorerIds?: string[];
  experimentName?: string;
  maxConcurrency?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Datasets & Experiments Engine backed by Mastra's native `@mastra/core/datasets`
 * (`DatasetsManager`, `Dataset`, `createDatasetSnapshot`, `parseDatasetSnapshot`)
 * and `mastra.getStorage()`'s `datasets` / `experiments` storage domains.
 *
 * Upgrades ad-hoc JSONL batch evaluation to versioned, persistent Datasets and
 * reproducible Experiments with side-by-side comparison.
 */
export class MatrixDatasetsEngine {
  private readonly mastra: Mastra;
  private readonly manager: DatasetsManager;
  private readonly evalsEngine?: MatrixEvalsEngine;
  private readonly telemetry?: MatrixTelemetry;

  constructor(deps: MatrixDatasetsEngineDeps) {
    this.mastra = deps.mastra;
    this.manager = deps.mastra.datasets;
    this.evalsEngine = deps.evalsEngine;
    this.telemetry = deps.telemetry;
  }

  /** Returns the underlying `@mastra/core/datasets` `DatasetsManager`. */
  getManager(): DatasetsManager {
    return this.manager;
  }

  async createDataset(params: CreateDatasetParams): Promise<{
    dataset: DatasetRecord;
    itemsAdded: number;
  }> {
    const handle = await this.manager.create({
      id: params.id,
      name: params.name,
      description: params.description,
      inputSchema: params.inputSchema,
      groundTruthSchema: params.groundTruthSchema,
      metadata: params.metadata,
      targetType: params.targetType,
      targetIds: params.targetIds,
      scorerIds: params.scorerIds,
    });

    let itemsAdded = 0;
    if (params.items && params.items.length > 0) {
      const added = await handle.addItems({ items: params.items });
      itemsAdded = added.length;
    }

    const details = await handle.getDetails();
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.datasets.create",
        { datasetId: details.id, name: details.name, itemsAdded },
        async () => {},
      );
    }
    return { dataset: details, itemsAdded };
  }

  async getDatasetHandle(id: string): Promise<Dataset> {
    return this.manager.get({ id });
  }

  async getDataset(id: string): Promise<DatasetRecord> {
    const handle = await this.manager.get({ id });
    return handle.getDetails();
  }

  async listDatasets(args?: {
    page?: number;
    perPage?: number | false;
    name?: string;
    targetType?: TargetType;
  }): Promise<ListDatasetsOutput> {
    return this.manager.list({
      page: args?.page,
      perPage: args?.perPage,
      filters:
        args?.name || args?.targetType
          ? {
              ...(args.name ? { name: args.name } : {}),
              ...(args.targetType ? { targetType: args.targetType } : {}),
            }
          : undefined,
    });
  }

  async updateDataset(
    id: string,
    input: {
      name?: string;
      description?: string;
      metadata?: Record<string, unknown>;
      targetType?: TargetType;
      targetIds?: string[];
      scorerIds?: string[];
    },
  ): Promise<DatasetRecord> {
    const handle = await this.manager.get({ id });
    return handle.update(input);
  }

  async deleteDataset(id: string): Promise<void> {
    await this.manager.delete({ id });
  }

  async addItem(datasetId: string, item: DatasetItemPayload): Promise<DatasetItem> {
    const handle = await this.manager.get({ id: datasetId });
    return handle.addItem(item);
  }

  async addItems(datasetId: string, items: DatasetItemPayload[]): Promise<DatasetItem[]> {
    const handle = await this.manager.get({ id: datasetId });
    return handle.addItems({ items });
  }

  /**
   * Imports a JSONL or JSON array payload (compatible with legacy Matrix batch eval
   * datasets) directly into a versioned `@mastra/core/datasets` Dataset.
   */
  async importJsonl(datasetId: string, rawJsonl: string): Promise<ImportJsonlResult> {
    const parsed = parseEvalDatasetJsonl(rawJsonl);
    const payloads: DatasetItemPayload[] = parsed.map((row, idx) => {
      const groundTruth: Record<string, unknown> = {};
      if (row.groundTruth !== undefined) groundTruth.expected = row.groundTruth;
      if (row.output !== undefined) groundTruth.referenceOutput = row.output;
      if (row.referenceTone !== undefined) groundTruth.referenceTone = row.referenceTone;

      // Format input as a plain prompt string so `targetType: "agent"` passes it
      // directly into `agent.generate(input)` while preserving context/sourceText.
      const contextParts: string[] = [];
      if (row.context) {
        const ctxStr = Array.isArray(row.context) ? row.context.join("\n") : row.context;
        if (ctxStr.trim()) contextParts.push(`Context:\n${ctxStr.trim()}`);
      }
      if (row.sourceText?.trim()) {
        contextParts.push(`Source:\n${row.sourceText.trim()}`);
      }
      const input =
        contextParts.length > 0 ? `${contextParts.join("\n\n")}\n\n${row.input}` : row.input;

      return {
        input,
        ...(Object.keys(groundTruth).length > 0 ? { groundTruth } : {}),
        metadata: {
          ...(row.id ? { legacyItemId: row.id } : {}),
          ...(row.modelId ? { modelId: row.modelId } : {}),
          sourceFormat: "jsonl",
          rowIndex: idx,
        },
      };
    });

    const items = await this.addItems(datasetId, payloads);
    return {
      datasetId,
      importedCount: items.length,
      items,
    };
  }

  async listItems(
    datasetId: string,
    args?: { version?: number; page?: number; perPage?: number; search?: string },
  ) {
    const handle = await this.manager.get({ id: datasetId });
    return handle.listItems({
      version: args?.version,
      page: args?.page ?? 0,
      perPage: args?.perPage ?? 50,
      search: args?.search,
    });
  }

  async deleteItem(datasetId: string, itemId: string): Promise<void> {
    const handle = await this.manager.get({ id: datasetId });
    await handle.deleteItem({ itemId });
  }

  async listVersions(
    datasetId: string,
    args?: { page?: number; perPage?: number },
  ): Promise<{
    versions: DatasetVersion[];
    pagination: { total: number; page: number; perPage: number | false; hasMore: boolean };
  }> {
    const handle = await this.manager.get({ id: datasetId });
    return handle.listVersions(args);
  }

  /**
   * Builds a portable `DatasetSnapshot` via `@mastra/core/datasets`'s
   * `createDatasetSnapshot()`.
   */
  async createSnapshot(
    datasetId: string,
    options?: DatasetSnapshotOptions,
  ): Promise<DatasetSnapshot> {
    const handle = await this.manager.get({ id: datasetId });
    const details = await handle.getDetails();
    const listed = await handle.listItems({ page: 0, perPage: 1000 });
    const items = Array.isArray(listed) ? listed : listed.items;

    const nowIso = new Date().toISOString();
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const datasetIdentity = uuidRegex.test(details.id) ? details.id : randomUUID();

    return createDatasetSnapshot(
      {
        formatVersion: 1,
        datasetIdentity,
        configuration: {
          name: details.name,
          description: details.description ?? null,
          ...(details.targetType ? { targetType: details.targetType } : {}),
          ...(details.targetIds ? { targetIds: details.targetIds } : {}),
          ...(details.scorerIds ? { scorerIds: details.scorerIds } : {}),
        },
        items: items.map((item) => ({
          itemIdentity: uuidRegex.test(item.id) ? item.id : randomUUID(),
          createdAt:
            item.createdAt instanceof Date ? item.createdAt.toISOString() : nowIso,
          updatedAt:
            item.updatedAt instanceof Date ? item.updatedAt.toISOString() : nowIso,
          payload: {
            input: (item.input ?? null) as never,
            ...(item.groundTruth !== undefined
              ? { groundTruth: item.groundTruth as never }
              : {}),
            ...(item.metadata ? { metadata: item.metadata as never } : {}),
          },
        })),
        provenance: {
          exportedAt: nowIso,
          sourceDatasetId: details.id,
          itemVersion: details.version ?? 1,
          configurationBasis: "export-time",
        },
      },
      options,
    );
  }

  /**
   * Parses and validates a serialized `DatasetSnapshot` JSON string using
   * `@mastra/core/datasets`'s `parseDatasetSnapshot()`.
   */
  parseSnapshot(raw: string | unknown): DatasetSnapshot {
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    return parseDatasetSnapshot(text);
  }

  private resolveScorers(
    scorerIds?: string[],
    explicitScorers?: Array<MastraScorer<any, any, any, any> | string>,
  ): Array<MastraScorer<any, any, any, any> | string> {
    const resolved: Array<MastraScorer<any, any, any, any> | string> = [];
    if (explicitScorers && explicitScorers.length > 0) {
      resolved.push(...explicitScorers);
    }
    if (scorerIds && scorerIds.length > 0) {
      const registered = this.mastra.listScorers() ?? {};
      for (const id of scorerIds) {
        const direct = registered[id] ?? Object.values(registered).find((s) => s.id === id);
        if (direct) {
          resolved.push(direct);
        } else {
          resolved.push(id);
        }
      }
    }
    return resolved;
  }

  /**
   * Executes a Mastra Dataset Experiment (`dataset.startExperiment` or
   * `dataset.startExperimentAsync`) against a registered agent, workflow, or scorer.
   */
  async runExperiment(params: RunDatasetExperimentParams) {
    const handle = await this.manager.get({ id: params.datasetId });
    const scorers = this.resolveScorers(params.scorerIds, params.scorers);

    const baseConfig: StartExperimentConfig = {
      name: params.name ?? `exp-${Date.now()}`,
      description: params.description,
      targetType: params.targetType,
      targetId: params.targetId,
      ...(scorers.length > 0 ? { scorers } : {}),
      ...(params.version !== undefined ? { version: params.version } : {}),
      ...(params.maxConcurrency !== undefined ? { maxConcurrency: params.maxConcurrency } : {}),
      ...(params.itemTimeout !== undefined ? { itemTimeout: params.itemTimeout } : {}),
      ...(params.metadata ? { metadata: params.metadata } : {}),
    };

    if (params.async) {
      const asyncConfig: StartExperimentAsyncConfig = {
        ...baseConfig,
        ...(params.durable !== undefined ? { durable: params.durable } : {}),
      };
      const started = await handle.startExperimentAsync(asyncConfig);
      if (this.telemetry) {
        await this.telemetry.withSpan(
          "mastra.datasets.experiment.startAsync",
          {
            datasetId: params.datasetId,
            experimentId: started.experimentId,
            targetType: params.targetType,
            targetId: params.targetId,
            totalItems: started.totalItems,
          },
          async () => {},
        );
      }
      return started;
    }

    const summary = await handle.startExperiment(baseConfig);
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.datasets.experiment.run",
        {
          datasetId: params.datasetId,
          experimentId: summary.experimentId,
          status: summary.status,
          totalItems: summary.totalItems,
          succeededCount: summary.succeededCount,
          failedCount: summary.failedCount,
        },
        async () => {},
      );
    }
    return summary;
  }

  /**
   * One-shot bridge for legacy JSONL batch evaluation: creates a managed Mastra
   * Dataset, imports the JSONL rows, and runs a Mastra Experiment.
   */
  async runJsonlExperiment(params: RunJsonlExperimentParams) {
    const { dataset } = await this.createDataset({
      name: params.datasetName,
      description: params.description ?? "Imported from JSONL batch evaluation",
      targetType: params.targetType,
      targetIds: [params.targetId],
      scorerIds: params.scorerIds,
      metadata: {
        ...params.metadata,
        source: "jsonl-import",
      },
    });

    const imported = await this.importJsonl(dataset.id, params.rawJsonl);
    const experiment = await this.runExperiment({
      datasetId: dataset.id,
      name: params.experimentName ?? `${params.datasetName}-run`,
      targetType: params.targetType,
      targetId: params.targetId,
      scorerIds: params.scorerIds,
      maxConcurrency: params.maxConcurrency,
    });

    return {
      dataset,
      importedCount: imported.importedCount,
      experiment,
    };
  }

  async listExperiments(
    datasetId: string,
    args?: { page?: number; perPage?: number; targetType?: TargetType; targetId?: string },
  ): Promise<ListExperimentsOutput> {
    const handle = await this.manager.get({ id: datasetId });
    return handle.listExperiments(args);
  }

  async getExperiment(experimentId: string): Promise<Experiment | null> {
    return this.manager.getExperiment({ experimentId });
  }

  async listExperimentResults(
    datasetId: string,
    experimentId: string,
    args?: { page?: number; perPage?: number },
  ): Promise<ListExperimentResultsOutput> {
    const handle = await this.manager.get({ id: datasetId });
    return handle.listExperimentResults({
      experimentId,
      page: args?.page ?? 0,
      perPage: args?.perPage ?? 50,
    });
  }

  async deleteExperiment(experimentId: string): Promise<void> {
    await this.manager.deleteExperiment({ experimentId });
  }

  async compareExperiments(args: { experimentIds: string[]; baselineId?: string }) {
    return this.manager.compareExperiments(args);
  }

  getStatus() {
    const registeredScorers = Object.keys(this.mastra.listScorers() ?? {});
    const registeredAgents = Object.keys(this.mastra.listAgents() ?? {});
    const registeredWorkflows = Object.keys(this.mastra.listWorkflows() ?? {});
    return {
      engine: "@mastra/core/datasets",
      storageDomain: "datasets + experiments",
      hasEvalsBridge: Boolean(this.evalsEngine),
      registeredTargets: {
        agents: registeredAgents,
        workflows: registeredWorkflows,
        scorers: registeredScorers,
      },
    };
  }
}
