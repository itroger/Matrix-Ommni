import type { TranscriptPart } from "@matrix-agent/shared-types";
import { groupTranscriptForRender } from "@matrix-agent/shared-types";
import { ActivityGroup } from "./components.tsx";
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
  hideRunningQuestion = false,
}: {
  parts: TranscriptPart[];
  elapsedSec: string;
  streaming: boolean;
  /**
   * While the answerable card is live at the end of the transcript, the
   * read-only "waiting for your answer" card would be a redundant duplicate.
   */
  hideRunningQuestion?: boolean;
}) {
  // Only the latest todo snapshot is lifted out (earlier ones stay in the fold);
  // every question is shown so the user sees what was asked and answered.
  let lastTodoCallId: string | undefined;
  for (const part of parts) {
    if (part.kind === "tool" && isTodoTool(part.toolName)) lastTodoCallId = part.callId;
  }
  const groups = groupTranscriptForRender(parts, {
    isStandalone: (part) => part.callId === lastTodoCallId || isQuestionTool(part.toolName),
  });
  return (
    <>
      {groups.map((group, index) => {
        const isLast = index === groups.length - 1;
        if (group.kind === "standalone") {
          if (isTodoTool(group.part.toolName)) {
            return <TodoCard key={group.id} part={group.part} />;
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
