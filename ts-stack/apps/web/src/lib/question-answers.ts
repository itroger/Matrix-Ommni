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
 * highlighting uses exact matches instead of substring guesses.
 *
 * Shapes seen in practice:
 * - OpenCode's native summary text:
 *   `User has answered your questions: "问题"="答案", "问题2"="答案2". …`
 * - bare strings, comma/newline separated multi-answers;
 * - JSON arrays and `{ answers: { q1: "…" } }` objects.
 */
export function answerAtoms(result: unknown): Set<string> {
  const atoms = new Set<string>();

  /** Adds a leaf answer string plus its separator-split pieces. */
  const addLeaf = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    atoms.add(trimmed);
    for (const piece of trimmed.split(/[\n,;，；、]+/)) {
      const item = piece.trim();
      if (!item) continue;
      atoms.add(item);
      // `"question"="answer"` fragments survive comma splitting: keep the value
      // side so the chosen option label becomes a comparable atom.
      const eq = item.indexOf("=");
      if (eq !== -1) {
        const value = item.slice(eq + 1).trim().replace(/^"+|"+$/g, "");
        if (value) atoms.add(value);
      }
      const quoted = item.match(/^"(.*)"$/);
      if (quoted?.[1]) atoms.add(quoted[1].trim());
    }
  };

  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      // Extract `"question"="answer"` pairs first: the question text may
      // itself contain commas, so splitting before pairing would break them.
      const pairRegex = /"([^"]*)"\s*=\s*"([^"]*)"/g;
      let match: RegExpExecArray | null;
      while ((match = pairRegex.exec(value)) !== null) {
        addLeaf(match[2]!);
      }
      addLeaf(value);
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
        visit(trimmed);
      }
    } else {
      visit(trimmed);
    }
  } else {
    visit(result);
  }
  return atoms;
}
