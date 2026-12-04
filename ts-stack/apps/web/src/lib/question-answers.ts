/**
 * Formats an OpenCode question tool result for display.
 */
export function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

/**
 * Flattens an OpenCode question result into atomic answer strings so option
 * highlighting uses exact matches instead of substring guesses (e.g. "Yes"
 * must not light up because the free-form answer merely contains "yes").
 *
 * Handles the shapes seen in practice: a bare string, comma/newline separated
 * multi-answers, JSON arrays, and `{ answers: { q1: "..." } }` objects.
 */
export function answerAtoms(result: unknown): Set<string> {
  const atoms = new Set<string>();
  const addText = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    atoms.add(trimmed);
    for (const piece of trimmed.split(/[\n,;，；]+/)) {
      const item = piece.trim();
      if (item) atoms.add(item);
    }
  };
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      addText(value);
      return;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      atoms.add(String(value));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value === "object") {
      for (const entry of Object.values(value as Record<string, unknown>)) visit(entry);
    }
  };

  if (typeof result === "string") {
    const trimmed = result.trim();
    const looksJson =
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"));
    if (looksJson) {
      try {
        visit(JSON.parse(trimmed));
      } catch {
        addText(trimmed);
      }
    } else {
      addText(trimmed);
    }
  } else {
    visit(result);
  }
  return atoms;
}
