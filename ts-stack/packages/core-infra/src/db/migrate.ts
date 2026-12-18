import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { MatrixDb } from "./client.ts";

/** Versioned Drizzle migrations are the sole DDL source for Matrix business tables. */
export const MATRIX_MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * Applies all pending Matrix business-table migrations.
 *
 * Uses Drizzle's migration ledger (`drizzle.__drizzle_migrations`), so fresh
 * databases initialize fully and existing databases only run pending
 * versioned migrations. Mastra-owned tables are never touched.
 */
export async function migrateMatrixDatabase(
  db: MatrixDb,
  migrationsFolder = MATRIX_MIGRATIONS_FOLDER,
): Promise<void> {
  await migrate(db, { migrationsFolder });
}
