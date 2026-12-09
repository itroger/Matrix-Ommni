import type { TranscriptPart } from "@matrix-agent/shared-types";
import { groupTranscriptForRender } from "@matrix-agent/shared-types";
import { ActivityGroup } from "./components.tsx";
import { ImageGenerationCard, isImageTool } from "./image-card.tsx";
import { MarkdownBlock } from "./streamdown.tsx";
import {
  friendlyToolLabel,
  isQuestionTool,
  isTodoTool,
  QuestionCard,
  TodoCard,
} from "./structured-parts.tsx";

/**
 * Ordered assistant-turn timeline (reasoning / tools folded into activity
 * groups, todo + question cards lifted out, text as Markdown). Shared by the
 * Web workbench and the WKWebView bundle so both hosts render identically.
 */
export function PartsTimeline({
  parts,
  elapsedSec,
  streaming,
  startedAtMs,
  hideRunningQuestion = false,
}: {
  parts: TranscriptPart[];
  elapsedSec: string;
  streaming: boolean;
  /** Turn start (epoch ms); drives live timers in the activity folds. */
  startedAtMs?: number;
  /**
   * While the answerable card is live at the end of the transcript, the
   * read-only "waiting for your answer" card would be a redundant duplicate.
   */
  hideRunningQuestion?: boolean;
}) {
  // Image turns are a visual response, not a captioning chat. Models often
  // prepend a description before calling image.generate; hide all assistant
  // prose in these turns so the generated image is the only answer content.
  const hasImageResult = parts.some((part) => part.kind === "tool" && isImageTool(part));
  const visibleParts = hasImageResult ? parts.filter((part) => part.kind !== "text") : parts;

  // Only the latest todo snapshot is lifted out (earlier ones stay in the fold);
  // every question is shown so the user sees what was asked and answered.
  let lastTodoCallId: string | undefined;
  for (const part of visibleParts) {
    if (part.kind === "tool" && isTodoTool(part.toolName)) lastTodoCallId = part.callId;
  }
  const groups = groupTranscriptForRender(visibleParts, {
    isStandalone: (part) =>
      part.callId === lastTodoCallId || isQuestionTool(part.toolName) || isImageTool(part),
  });
  return (
    <>
      {groups.map((group, index) => {
        const isLast = index === groups.length - 1;
        if (group.kind === "standalone") {
          if (isTodoTool(group.part.toolName)) {
            return <TodoCard key={group.id} part={group.part} />;
          }
          if (isImageTool(group.part)) {
            return <ImageGenerationCard key={group.id} tool={group.part} />;
          }
          if (hideRunningQuestion && group.part.status === "running") return null;
          return <QuestionCard key={group.id} part={group.part} />;
        }
        if (group.kind === "activity") {
          return (
            <ActivityGroup
              key={group.id}
              parts={group.parts}
              active={streaming && isLast}
              elapsedSec={elapsedSec}
              startedAtMs={startedAtMs}
              toolLabel={friendlyToolLabel}
            />
          );
        }
        return (
          <MarkdownBlock
            key={group.id}
            text={group.part.text}
            streaming={streaming && isLast}
            className="mb-3"
          />
        );
      })}
    </>
  );
}
