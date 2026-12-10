/**
 * Formats a numeric embedding vector as a pgvector string literal
 * (e.g. `[0.123456,0.654321]`). Non-finite values are written as `0`.
 */
export function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

/**
 * Parses a pgvector text literal (`"[0.1,0.2,...]"`) or numeric array back into
 * a finite `number[]`. Returns an empty array if the input is null/empty/malformed.
 */
export function parseVectorLiteral(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    });
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") return [];
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
  if (!inner.trim()) return [];
  return inner.split(",").map((part) => {
    const n = Number(part.trim());
    return Number.isFinite(n) ? n : 0;
  });
}
