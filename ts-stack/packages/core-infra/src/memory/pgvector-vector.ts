/**
 * Formats a numeric embedding vector as a pgvector string literal
 * (e.g. `[0.123456,0.654321]`). Non-finite values are written as `0`.
 */
export function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}
