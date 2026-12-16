import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { schema } from "./schema.ts";

export type MatrixDb = NodePgDatabase<typeof schema>;

/**
 * Wraps a shared `pg.Pool` in a typed Drizzle ORM instance bound to the Matrix
 * business schema. Sharing the pool avoids opening duplicate connections
 * alongside `@mastra/pg` `PostgresStore`.
 */
export function createDb(pool: Pool): MatrixDb {
  return drizzle(pool, { schema });
}
