import { expectTypeOf, test } from "bun:test";
import type { ConversationStageProps } from "../src/components/workbench/ConversationStage.tsx";
import type { TranscriptViewProps } from "../src/components/workbench/TranscriptView.tsx";

test("only the conversation stage requires form handlers, and speech remains optional", () => {
  type Forms = "onReplyForm" | "onCancelForm";
  expectTypeOf<Pick<ConversationStageProps, Forms>>().toEqualTypeOf<
    Required<Pick<TranscriptViewProps, Forms>>
  >();
  expectTypeOf<{}>().toMatchTypeOf<Pick<TranscriptViewProps, Forms>>();
  expectTypeOf<{}>().toMatchTypeOf<Pick<ConversationStageProps, "onSpeakMessage">>();
});
