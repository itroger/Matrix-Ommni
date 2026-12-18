import type { MastraLanguageModel } from "@mastra/core/agent";
import { type ExtractParams, MDocument } from "@mastra/rag";
import type { ModelTier, RagExtractConfig } from "@matrix-agent/shared-types";
import type { RagDocType, RagExtractInput } from "./rag-types.ts";

export function normalizeExtractConfig(extract?: RagExtractInput): RagExtractConfig | null {
  if (!extract) return null;
  if (extract === true) {
    return {
      title: true,
      summary: true,
      keywords: true,
      questions: true,
    };
  }
  if (!extract.title && !extract.summary && !extract.keywords && !extract.questions) {
    return null;
  }
  return extract;
}

function buildExtractParams(
  config: RagExtractConfig,
  llm: MastraLanguageModel,
): { extractParams: ExtractParams; fields: string[] } {
  const extractParams: ExtractParams = {};
  const fields: string[] = [];

  if (config.title) {
    extractParams.title = { llm, nodes: 5 };
    fields.push("title");
  }
  if (config.summary) {
    extractParams.summary = { llm, summaries: ["self"] };
    fields.push("summary");
  }
  if (config.keywords) {
    extractParams.keywords = { llm, keywords: config.keywordsCount ?? 5 };
    fields.push("keywords");
  }
  if (config.questions) {
    extractParams.questions = { llm, questions: config.questionsCount ?? 3 };
    fields.push("questions");
  }

  return { extractParams, fields };
}

function createMDoc(type: RagDocType, text: string, metadata: Record<string, unknown>): MDocument {
  switch (type) {
    case "markdown":
      return MDocument.fromMarkdown(text, metadata);
    case "json":
      return MDocument.fromJSON(text, metadata);
    case "html":
      return MDocument.fromHTML(text, metadata);
    default:
      return MDocument.fromText(text, metadata);
  }
}

/**
 * Chunks an ingested document with `@mastra/rag` `MDocument`, optionally running
 * LLM metadata extraction, and falls back to recursive/plain chunking on
 * specialized-parser or extraction failures.
 */
export async function chunkRagDocument(args: {
  content: string;
  docType: RagDocType;
  metadata: Record<string, unknown>;
  chunkSize?: number;
  overlap?: number;
  extract?: RagExtractInput;
  extractModelOverride?: MastraLanguageModel;
  resolveLanguageModel: (
    override: MastraLanguageModel | undefined,
    preferredTier?: ModelTier,
  ) => Promise<MastraLanguageModel | null>;
}): Promise<{
  chunks: Array<{ text: string; metadata: Record<string, unknown> }>;
  extractedFields: string[];
}> {
  const chunkSize = args.chunkSize ?? 700;
  const overlap = args.overlap ?? 100;
  const trimmed = args.content.trim();
  if (!trimmed) return { chunks: [], extractedFields: [] };

  const extractConfig = normalizeExtractConfig(args.extract);
  let extractParams: ExtractParams | undefined;
  let extractedFields: string[] = [];

  if (extractConfig) {
    const llm = await args.resolveLanguageModel(args.extractModelOverride, extractConfig.modelTier);
    if (llm) {
      const built = buildExtractParams(extractConfig, llm);
      if (built.fields.length > 0) {
        extractParams = built.extractParams;
        extractedFields = built.fields;
      }
    }
  }

  const metadata = args.metadata;

  const strategy =
    args.docType === "markdown"
      ? "markdown"
      : args.docType === "json"
        ? "json"
        : args.docType === "html"
          ? "html"
          : "recursive";

  const runChunk = async (
    type: RagDocType,
    strat: "markdown" | "json" | "html" | "recursive",
    withExtract: ExtractParams | undefined,
  ) => {
    const mdoc = createMDoc(type, trimmed, metadata);
    const docs = await mdoc.chunk({
      strategy: strat,
      maxSize: chunkSize,
      overlap,
      ...(withExtract ? { extract: withExtract } : {}),
    } as Parameters<typeof mdoc.chunk>[0]);

    return docs
      .map((d) => ({
        text: (d.text ?? "").trim(),
        metadata: { ...metadata, ...(d.metadata ?? {}) },
      }))
      .filter((c) => c.text.length > 0);
  };

  try {
    const validChunks = await runChunk(args.docType, strategy, extractParams);
    if (validChunks.length > 0) {
      return { chunks: validChunks, extractedFields };
    }
  } catch (err) {
    // If specialized parser failed with extract, try recursive WITH extract first;
    // if extraction itself failed (e.g. LLM unreachable), fall back to plain chunking.
    if (extractParams) {
      try {
        const validWithExtract = await runChunk("text", "recursive", extractParams);
        if (validWithExtract.length > 0) {
          return { chunks: validWithExtract, extractedFields };
        }
      } catch (extractErr) {
        console.warn(
          `[Matrix RAG] LLM metadata extraction failed, falling back to plain chunking: ${
            extractErr instanceof Error ? extractErr.message : String(extractErr)
          }`,
        );
      }
    } else {
      console.warn(
        `[Matrix RAG] Specialized ${args.docType} chunker failed, falling back to recursive: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const fallbackChunks = await runChunk("text", "recursive", undefined);
    if (fallbackChunks.length > 0) {
      return { chunks: fallbackChunks, extractedFields: [] };
    }
  }

  return { chunks: [{ text: trimmed, metadata }], extractedFields: [] };
}
