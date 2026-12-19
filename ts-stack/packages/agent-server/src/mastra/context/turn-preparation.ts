import type { RequestContext } from "@mastra/core/request-context";
import type {
  CoreConfig,
  ModelCapabilityProfile,
  ModelRouter,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { UserContent } from "ai";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import type { CodingExecutor } from "../../opencode/execution/coding-executor.ts";
import { buildUserContentWithAttachments } from "../adapters/message-adapter.ts";
import type { MatrixChatAgent } from "../agents/chat-agent.ts";
import { withQuestionFollowups } from "../tools/question-followup.ts";
import {
  buildPreparedTurnTools,
  type TurnToolBuildDeps,
  type TurnTools,
} from "../tools/turn-tools.ts";
import { expandCapabilities } from "../workspace/capabilities.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";
import { type ContextBudget, computeContextBudget } from "./context-budget.ts";
import { resolveTurnCapabilityProfile, resolveTurnMaxOutputTokens } from "./model-config.ts";
import {
  buildTurnInstructions,
  type ChatRequestContextValues,
  createTurnRequestContext,
  DEFAULT_CHAT_INSTRUCTIONS,
  parseSkillDirectiveName,
} from "./turn-context.ts";

/**
 * Resolves an explicit `/skill <name>` directive through the singleton Chat
 * Agent's native skills (listSkills/getSkill) so Agent-level inline skills and
 * Workspace SKILL.md skills share one resolution path. Only this explicit
 * turn-scoped path injects the skill body; normal turns receive only the
 * native catalog metadata.
 */
export async function resolveExplicitChatSkillPrompt(
  chatAgent: MatrixChatAgent,
  content: string,
  contextValues: {
    sessionId: string;
    modelTier: ChatRequestContextValues["modelTier"];
    resolved: ChatRequestContextValues["resolved"];
    pupAutoImage: boolean;
    enableTools: boolean;
    codeWorkspace?: MatrixChatWorkspaceEngine;
  },
): Promise<string | null> {
  const requestedName = parseSkillDirectiveName(content);
  if (!requestedName) return null;
  const requestContext = createTurnRequestContext({
    ...contextValues,
    instructions: DEFAULT_CHAT_INSTRUCTIONS,
    explicitSkillResolution: true,
  });
  // Agent skill APIs type RequestContext as unknown-keyed; runtime entries
  // still match ChatRequestContextValues.
  const agentContext = requestContext as unknown as RequestContext;
  let skill = await chatAgent.getSkill(requestedName, { requestContext: agentContext });
  if (!skill) {
    const listed = await chatAgent.listSkills({ requestContext: agentContext });
    const match = listed.find((entry) => entry.name.toLowerCase() === requestedName.toLowerCase());
    if (match) {
      skill = await chatAgent.getSkill(match.name, { requestContext: agentContext });
    }
  }
  if (!skill) return null;
  return [
    `Explicitly Activated Chat Skill (\`${skill.name}\`):`,
    `Description: ${skill.description}`,
    "Follow these skill instructions for this turn:",
    skill.instructions?.trim() ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface PreparedMastraTurn {
  tier: ModelTier;
  resolved: ResolvedModel & { profile: ModelCapabilityProfile };
  profile: ModelCapabilityProfile;
  pupAutoImage: boolean;
  instructions: string;
  content: string;
  currentTurnInput: string | Array<{ role: "user"; content: UserContent }>;
  maxOutputTokens: number;
  contextBudget: ContextBudget;
  tools: TurnTools;
  requestContext: ReturnType<typeof createTurnRequestContext>;
}

/**
 * Prepares all Mastra Agent extension points for one product turn:
 * capability/model settings, instructions, native skill lookup, attachments,
 * tools, context budget, and the typed RequestContext consumed by the Agent.
 */
export async function prepareMastraTurn(args: {
  config: CoreConfig;
  modelRouter: ModelRouter;
  chatAgent: MatrixChatAgent;
  toolDeps: TurnToolBuildDeps;
  session: Session;
  input: SendMessageRequest;
  assistantMessageId: string;
  tier: ModelTier;
  resolved: ResolvedModel;
  pupAutoImage: boolean;
  task?: string;
  canDelegate: boolean;
  executor?: CodingExecutor;
  executorAvailable: boolean;
  codeWorkspace?: MatrixChatWorkspaceEngine;
  signal?: AbortSignal;
  deadline: TurnDeadline;
  onDelegated: (executorId: string) => void;
}): Promise<PreparedMastraTurn> {
  const {
    config,
    modelRouter,
    chatAgent,
    session,
    input,
    assistantMessageId,
    tier,
    resolved,
    pupAutoImage,
    codeWorkspace,
    deadline,
    signal,
  } = args;

  const profile = resolveTurnCapabilityProfile(config, modelRouter, resolved);
  const resolvedWithProfile = { ...resolved, profile };

  const explicitSkillPrompt =
    !pupAutoImage && !codeWorkspace
      ? await resolveExplicitChatSkillPrompt(chatAgent, input.content, {
          sessionId: session.id,
          modelTier: tier,
          resolved: resolvedWithProfile,
          pupAutoImage,
          enableTools: !pupAutoImage,
          codeWorkspace,
        }).catch(() => null)
      : null;

  const content =
    codeWorkspace && !args.task
      ? await expandCapabilities(codeWorkspace.getBasePath(), input.content)
      : input.content;
  const attachmentContent = buildUserContentWithAttachments(
    { ...input, content },
    resolved.provider,
  );
  const currentTurnInput: string | Array<{ role: "user"; content: UserContent }> = attachmentContent
    ? [{ role: "user", content: attachmentContent }]
    : content;

  const maxOutputTokens = resolveTurnMaxOutputTokens(config, resolvedWithProfile, profile);

  const { tools, toolPromptShapes } = await buildPreparedTurnTools({
    deps: args.toolDeps,
    session,
    input,
    assistantMessageId,
    tier,
    resolved: resolvedWithProfile,
    resolvedSignal: deadline.signal,
    signal,
    pupAutoImage,
    deadline,
    codeWorkspace,
    task: args.task,
    canDelegate: args.canDelegate,
    executor: args.executor,
    onDelegated: args.onDelegated,
  });

  const instructions = buildTurnInstructions({
    calendarCreateAvailable: Boolean(tools.apple_calendar_create),
    session,
    input,
    pupAutoImage,
    hasCodeWorkspace: Boolean(codeWorkspace),
    canDelegate: args.canDelegate,
    explicitTask: args.task,
    explicitSkillPrompt,
    delegationPolicy: config.OPENCODE_DELEGATION,
    executorAvailable: args.executorAvailable,
  });

  const contextBudget = computeContextBudget({
    profile,
    instructions,
    tools: toolPromptShapes,
    requestedMaxOutputTokens: maxOutputTokens,
  });

  const requestContext = createTurnRequestContext({
    sessionId: session.id,
    modelTier: tier,
    resolved: tools.question
      ? {
          ...resolvedWithProfile,
          model: withQuestionFollowups(resolved.model, () => deadline.touch()),
        }
      : resolvedWithProfile,
    instructions,
    pupAutoImage,
    enableTools: !pupAutoImage,
    disableMemoryProcessors: pupAutoImage,
    codeWorkspace,
    signal,
    deadline,
    userText: content,
    contextBudget,
    session,
    input,
    assistantMessageId,
    task: args.task,
    canDelegate: args.canDelegate,
    executor: args.executor,
    preparedTools: tools,
  });

  return {
    tier,
    resolved: resolvedWithProfile,
    profile,
    pupAutoImage,
    instructions,
    content,
    currentTurnInput,
    maxOutputTokens,
    contextBudget,
    tools,
    requestContext,
  };
}
