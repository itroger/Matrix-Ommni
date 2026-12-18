import { randomUUID } from "node:crypto";
import type { Mastra } from "@mastra/core";
import {
  createDatasetSnapshot,
  type DatasetSnapshot,
  type DatasetSnapshotOptions,
} from "@mastra/core/datasets";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Native gap: `createDatasetSnapshot()` requires UUID identities for the
 * dataset and every item, while Matrix imports/tests may use slug IDs. The
 * identity mapping below keeps the native snapshot contract portable.
 */

/**
 * Exports a Mastra Dataset into a portable `DatasetSnapshot` via
 * `@mastra/core/datasets`'s `createDatasetSnapshot()`.
 *
 * Dataset/experiment CRUD, execution, and comparison use `mastra.datasets` directly.
 */
export async function createMatrixDatasetSnapshot(
  mastra: Mastra,
  datasetId: string,
  options?: DatasetSnapshotOptions,
): Promise<DatasetSnapshot> {
  const handle = await mastra.datasets.get({ id: datasetId });
  const details = await handle.getDetails();

  // Dataset items are exposed through Mastra's paginated listing API; walk
  // every page so snapshots always contain the complete dataset.
  const perPage = 1000;
  const items = [];
  for (let page = 0; ; page += 1) {
    const listed = await handle.listItems({ page, perPage });
    const pageItems = Array.isArray(listed) ? listed : listed.items;
    items.push(...pageItems);
    if (Array.isArray(listed)) break;
    if (!listed.pagination.hasMore || pageItems.length === 0) break;
  }

  const nowIso = new Date().toISOString();
  const datasetIdentity = UUID_REGEX.test(details.id) ? details.id : randomUUID();

  return createDatasetSnapshot(
    {
      formatVersion: 1,
      datasetIdentity,
      configuration: {
        name: details.name,
        description: details.description ?? null,
        ...(details.metadata !== undefined ? { metadata: details.metadata as never } : {}),
        ...(details.inputSchema !== undefined ? { inputSchema: details.inputSchema as never } : {}),
        ...(details.groundTruthSchema !== undefined
          ? { groundTruthSchema: details.groundTruthSchema as never }
          : {}),
        ...(details.requestContextSchema !== undefined
          ? { requestContextSchema: details.requestContextSchema as never }
          : {}),
        ...(details.tags !== undefined ? { tags: details.tags as never } : {}),
        ...(details.targetType ? { targetType: details.targetType } : {}),
        ...(details.targetIds ? { targetIds: details.targetIds } : {}),
        ...(details.scorerIds ? { scorerIds: details.scorerIds } : {}),
      },
      items: items.map((item) => ({
        itemIdentity: UUID_REGEX.test(item.id) ? item.id : randomUUID(),
        createdAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : nowIso,
        updatedAt: item.updatedAt instanceof Date ? item.updatedAt.toISOString() : nowIso,
        payload: {
          input: (item.input ?? null) as never,
          ...(item.externalId !== undefined ? { externalId: item.externalId as never } : {}),
          ...(item.groundTruth !== undefined ? { groundTruth: item.groundTruth as never } : {}),
          ...(item.expectedTrajectory !== undefined
            ? { expectedTrajectory: item.expectedTrajectory as never }
            : {}),
          ...(item.toolMocks !== undefined ? { toolMocks: item.toolMocks as never } : {}),
          ...(item.unmockedToolPolicy !== undefined
            ? { unmockedToolPolicy: item.unmockedToolPolicy as never }
            : {}),
          ...(item.scorerIds !== undefined ? { scorerIds: item.scorerIds as never } : {}),
          ...(item.requestContext !== undefined
            ? { requestContext: item.requestContext as never }
            : {}),
          ...(item.metadata !== undefined ? { metadata: item.metadata as never } : {}),
          ...(item.source !== undefined ? { source: item.source as never } : {}),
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
