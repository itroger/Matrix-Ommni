import { randomUUID } from "node:crypto";
import type { Mastra } from "@mastra/core";
import {
  createDatasetSnapshot,
  type DatasetSnapshot,
  type DatasetSnapshotOptions,
} from "@mastra/core/datasets";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const listed = await handle.listItems({ page: 0, perPage: 1000 });
  const items = Array.isArray(listed) ? listed : listed.items;

  const nowIso = new Date().toISOString();
  const datasetIdentity = UUID_REGEX.test(details.id) ? details.id : randomUUID();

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
        itemIdentity: UUID_REGEX.test(item.id) ? item.id : randomUUID(),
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
