import { createStep, createWorkflow } from "@mastra/core/workflows";
import {
  ArchiveInputSchema,
  ArchiveOutputSchema,
  type ArchiveInput,
  type WorkflowRuntimeHelpers,
} from "./shared.ts";

/**
 * Reusable Sub-Workflow 2: Memory & Notes Archive (`.branch` + `.map`).
 */
export function createMemoryArchiveSubWorkflow(runtime: WorkflowRuntimeHelpers) {
  const archiveNotesAndMemoryStep = createStep({
    id: "archive-notes-and-memory",
    description: "Persist document to both Apple Notes and long-term memory",
    inputSchema: ArchiveInputSchema,
    outputSchema: ArchiveOutputSchema,
    execute: async ({ inputData }) => {
      let savedToNotes = false;
      let savedToMemory = false;

      try {
        await runtime.deps.mcpHub.invokeTool("apple.notes.create", {
          title: inputData.title,
          body: inputData.markdown,
        });
        savedToNotes = true;
      } catch {
        savedToNotes = false;
      }

      if (inputData.saveToMemory) {
        savedToMemory = await runtime.persistToMemory(inputData);
      }

      return {
        savedToNotes,
        savedToMemory,
        title: inputData.title,
        markdown: inputData.markdown,
      };
    },
  });

  const archiveMemoryOnlyStep = createStep({
    id: "archive-memory-only",
    description: "Persist document to pgvector / @mastra/memory only",
    inputSchema: ArchiveInputSchema,
    outputSchema: ArchiveOutputSchema,
    execute: async ({ inputData }) => {
      const savedToMemory = await runtime.persistToMemory(inputData);
      return {
        savedToNotes: false,
        savedToMemory,
        title: inputData.title,
        markdown: inputData.markdown,
      };
    },
  });

  const archiveNoopStep = createStep({
    id: "archive-noop",
    description: "Skip external persistence",
    inputSchema: ArchiveInputSchema,
    outputSchema: ArchiveOutputSchema,
    execute: async ({ inputData }) => ({
      savedToNotes: false,
      savedToMemory: false,
      title: inputData.title,
      markdown: inputData.markdown,
    }),
  });

  return createWorkflow({
    id: "memory-archive",
    description: "Conditional multi-target archive sub-workflow (Apple Notes / Long-term Memory)",
    inputSchema: ArchiveInputSchema,
    outputSchema: ArchiveOutputSchema,
  })
    .branch([
      [async ({ inputData }) => inputData.saveToNotes, archiveNotesAndMemoryStep],
      [
        async ({ inputData }) => !inputData.saveToNotes && inputData.saveToMemory,
        archiveMemoryOnlyStep,
      ],
      [
        async ({ inputData }) => !inputData.saveToNotes && !inputData.saveToMemory,
        archiveNoopStep,
      ],
    ])
    .map(async ({ inputData, getInitData }) => {
      const init = getInitData<ArchiveInput>();
      const branchOut =
        inputData["archive-notes-and-memory"] ??
        inputData["archive-memory-only"] ??
        inputData["archive-noop"];
      return {
        savedToNotes: branchOut?.savedToNotes ?? false,
        savedToMemory: branchOut?.savedToMemory ?? false,
        title: branchOut?.title ?? init?.title ?? "",
        markdown: branchOut?.markdown ?? init?.markdown ?? "",
      };
    })
    .commit();
}

export type MemoryArchiveSubWorkflow = ReturnType<typeof createMemoryArchiveSubWorkflow>;
