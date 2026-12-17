/**
 * Centralized Mastra compatibility layer.
 *
 * Every workaround in this folder exists only because the installed Mastra
 * version (`@mastra/core@1.90.0`, `@mastra/pg@1.41.0`, `@mastra/memory@1.45.0`)
 * cannot express the required behavior through its public API. Each module
 * documents the exact upstream limitation and re-audit trigger. On every Mastra
 * upgrade, re-verify these modules against the installed types/sources and
 * delete anything now covered natively (AGENTS.md Rule 16).
 */
export * from "./internal-workflow.ts";
export * from "./pg-vector.ts";
export * from "./registry.ts";
export * from "./token-limiter.ts";
