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
 * The canonical result is OpenCode's summary text, e.g.
 * `User has answered your questions: "问题"="答案", "问题2"="答案2". …`
 */
export function answerAtoms(result: unknown): Set<string> {
  const atoms = new Set<string>();
  if (typeof result !== "string") return atoms;

  const addLeaf = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    atoms.add(trimmed);
    for (const piece of trimmed.split(/[\n,;，；、]+/)) {
      const item = piece.trim();
      if (!item) continue;
      atoms.add(item);
      const eq = item.indexOf("=");
      if (eq !== -1) {
        const value = item
          .slice(eq + 1)
          .trim()
          .replace(/^"+|"+$/g, "");
        if (value) atoms.add(value);
      }
      const quoted = item.match(/^"(.*)"$/);
      if (quoted?.[1]) atoms.add(quoted[1].trim());
    }
  };

  const trimmed = result.trim();
  if (!trimmed) return atoms;
  const pairRegex = /"([^"]*)"\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(trimmed)) !== null) {
    addLeaf(match[2]!);
  }
  addLeaf(trimmed);
  return atoms;
}
