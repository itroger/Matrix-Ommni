import { createMemo, createSignal, For, Index, Match, Show, Switch } from "solid-js";
import type { CodeDiffPayload, TranscriptPart } from "@matrix-agent/shared-types";
import {
  groupTranscriptForRender,
  summarizeActivity,
  type ActivityPart,
} from "@matrix-agent/shared-types";
import { Tone } from "../../components/Tone.tsx";
import { type ToolCallItem, type TranscriptEntry, useApp } from "../../state/app-context.tsx";
import { resolveModeColor } from "../../theme.ts";
import { ToolBlock } from "./ToolBlock.tsx";

function formatClock(iso?: string, ms?: number): string {
  const date = ms ? new Date(ms) : iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function shortModelName(modelId?: string): string {
  if (!modelId) return "";
  const parts = modelId.split("/");
  return parts[parts.length - 1] ?? modelId;
}

/**
 * OpenCode V2 `UserMessage` card:
 * Heavy left border in active mode color over elevated element fill.
 */
function UserTurn(props: { entry: TranscriptEntry }) {
  const app = useApp();
  const t = () => app.theme();
  const borderColor = () => resolveModeColor(t(), props.entry.mode);

  return (
    <box
      width="100%"
      flexDirection="column"
      border={["left"]}
      borderStyle="heavy"
      borderColor={borderColor()}
      backgroundColor={t().bgElement}
      paddingX={2}
      paddingY={1}
      gap={0}
    >
      <text fg={t().textBright} wrapMode="word">
        {props.entry.content}
      </text>
    </box>
  );
}

/**
 * OpenCode V2 `AssistantMessage`:
 * Reasoning -> Specialized ToolBlocks -> Inline Unified Diffs -> Streaming Markdown -> Error -> `▣ Engine · model · duration · clock` Footer
 */
function toToolCall(part: Extract<TranscriptPart, { kind: "tool" }>): ToolCallItem {
  return {
    callId: part.callId,
    engine: "opencode",
    toolName: part.toolName,
    args: part.args,
    status: part.status,
    ...(part.result !== undefined ? { result: part.result } : {}),
    startedAtMs: Date.parse(part.startedAt) || undefined,
    completedAtMs: part.completedAt ? Date.parse(part.completedAt) || undefined : undefined,
  };
}

/**
 * Antigravity-style "Worked for …" fold: adjacent reasoning/tool steps collapse
 * into one activity block while text answers stay visible.
 */
function ActivityGroup(props: {
  parts: ActivityPart[];
  active: boolean;
  elapsedSec: string;
}) {
  const app = useApp();
  const t = () => app.theme();
  const [open, setOpen] = createSignal(false);
  const summary = createMemo(() => summarizeActivity(props.parts));
  // Collapsed by default: the header stays visible for the whole turn, but the
  // fold no longer force-opens while `active` (which caused it to pop open,
  // disappear when the answer started, then reappear at completion).
  const expanded = createMemo(() => app.showToolDetails() || open());
  const duration = createMemo(() => {
    const s = summary();
    if (s.startedAtMs !== undefined && s.completedAtMs !== undefined) {
      return `${Math.max(0.1, (s.completedAtMs - s.startedAtMs) / 1000).toFixed(1)}s`;
    }
    return props.elapsedSec;
  });
  const label = createMemo(() =>
    props.active ? "Running..." : duration() ? `Worked for ${duration()}` : "Worked",
  );
  const meta = createMemo(() =>
    [
      summary().toolCount > 0
        ? `${summary().toolCount} tool${summary().toolCount === 1 ? "" : "s"}`
        : "",
      summary().reasoningCount > 0
        ? `${summary().reasoningCount} thought${summary().reasoningCount === 1 ? "" : "s"}`
        : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );
  const statusColor = () =>
    summary().hasError ? t().error : summary().running || props.active ? t().warning : t().success;

  return (
    <box
      width="100%"
      flexDirection="column"
      border={["left"]}
      borderStyle="single"
      borderColor={summary().hasError ? t().error : t().borderSubtle}
      paddingLeft={2}
    >
      <box
        flexDirection="row"
        gap={1}
        alignItems="center"
        onMouseDown={() => setOpen((v) => !v)}
      >
        <text fg={statusColor()} wrapMode="none">
          ●
        </text>
        <text fg={t().textDim} wrapMode="none">
          <i>
            {expanded() ? "▾ " : "▸ "}
            {label()}
          </i>
        </text>
        <Show when={meta().length > 0}>
          <text fg={t().textDim} wrapMode="none" truncate={true}>
            · {meta()}
          </text>
        </Show>
      </box>
      <Show when={expanded()}>
        <box width="100%" flexDirection="column" gap={1} paddingTop={1}>
          <For each={props.parts}>
            {(part) =>
              part.kind === "reasoning" ? (
                <text fg={t().textDim} wrapMode="word">
                  <i>{part.text.trim()}</i>
                </text>
              ) : (
                <ToolBlock tool={toToolCall(part)} />
              )
            }
          </For>
        </box>
      </Show>
    </box>
  );
}

function InlineDiff(props: { diff: CodeDiffPayload }) {
  const app = useApp();
  const t = () => app.theme();
  return (
    <box
      width="100%"
      flexDirection="column"
      border={["left"]}
      borderStyle="heavy"
      borderColor={t().secondary}
      backgroundColor={t().bgPanel}
      paddingX={2}
      paddingY={0}
    >
      <text fg={t().secondary} wrapMode="none" truncate={true}>
        <b>← patch</b> <Tone fg={t().textBright}>{props.diff.filePath}</Tone>
      </text>
      <box width="100%" maxHeight={app.showToolDetails() ? 24 : 10} overflow="hidden">
        <diff
          width="100%"
          diff={props.diff.unifiedDiff}
          view="unified"
          syntaxStyle={app.syntaxStyle()}
          addedBg={t().diffAddedBg}
          removedBg={t().diffRemovedBg}
          addedSignColor={t().diffAddedSign}
          removedSignColor={t().diffRemovedSign}
        />
      </box>
    </box>
  );
}

/**
 * OpenCode V2 `AssistantMessage`:
 * Completed turns render OpenCode's authoritative ordered parts; in-flight
 * turns keep the legacy delta preview.
 */
function AssistantTurn(props: { entry: TranscriptEntry }) {
  const app = useApp();
  const t = () => app.theme();
  const accent = () => resolveModeColor(t(), props.entry.mode);

  const durationSec = createMemo(() => {
    const start = props.entry.startedAtMs;
    const end = props.entry.completedAtMs;
    if (!start || !end) return "";
    const sec = Math.max(0.1, (end - start) / 1000);
    return `${sec.toFixed(1)}s`;
  });

  const engineLabel = createMemo(() => (props.entry.mode === "code" ? "Code" : "Chat"));
  const hasAuthoritativeParts = createMemo(
    () => props.entry.parts.length > 0,
  );
  const hasTextPart = createMemo(() =>
    props.entry.parts.some(
      (part) => part.kind === "text" && part.text.trim().length > 0,
    ),
  );
  const renderGroups = createMemo(() => groupTranscriptForRender(props.entry.parts));
  const legacyActivityParts = createMemo<ActivityPart[]>(() => {
    const parts: ActivityPart[] = [];
    if (props.entry.reasoning && props.entry.reasoning.trim().length > 0) {
      parts.push({
        kind: "reasoning",
        partId: `legacy-reasoning-${props.entry.id}`,
        text: props.entry.reasoning,
      });
    }
    for (const tool of props.entry.tools) {
      parts.push({
        kind: "tool",
        partId: tool.callId,
        callId: tool.callId,
        toolName: tool.toolName,
        args: tool.args,
        status: tool.status,
        ...(tool.result !== undefined ? { result: tool.result } : {}),
        startedAt: new Date(tool.startedAtMs ?? Date.now()).toISOString(),
        ...(tool.completedAtMs
          ? { completedAt: new Date(tool.completedAtMs).toISOString() }
          : {}),
      });
    }
    return parts;
  });

  return (
    <box width="100%" flexDirection="column" paddingX={1} gap={1}>
      <Show
        when={hasAuthoritativeParts()}
        fallback={
          <Show when={legacyActivityParts().length > 0}>
            <ActivityGroup
              parts={legacyActivityParts()}
              active={props.entry.streaming && props.entry.content.length === 0}
              elapsedSec={durationSec()}
            />
          </Show>
        }
      >
        <For each={renderGroups()}>
          {(group, index) => {
            const isLast = index() === renderGroups().length - 1;
            if (group.kind === "activity") {
              return (
                <ActivityGroup
                  parts={group.parts}
                  active={props.entry.streaming && isLast}
                  elapsedSec={durationSec()}
                />
              );
            }
            // The CLI does not request standalone groups; guard for type narrowing.
            if (group.kind !== "text") return null;
            return (
              <box width="100%" paddingLeft={1}>
                <markdown
                  width="100%"
                  syntaxStyle={app.syntaxStyle()}
                  conceal={true}
                  streaming={props.entry.streaming && isLast}
                  content={group.part.text}
                />
              </box>
            );
          }}
        </For>
      </Show>

      <For each={props.entry.diffs}>{(d) => <InlineDiff diff={d} />}</For>

      <Show
        when={hasAuthoritativeParts() && !hasTextPart() && !props.entry.error && !props.entry.streaming}
      >
        <box
          width="100%"
          border={["left"]}
          borderStyle="single"
          borderColor={t().borderSubtle}
          paddingX={2}
          paddingY={0}
        >
          <text fg={t().textDim} wrapMode="word">
            {props.entry.interrupted
              ? "本轮已中断，未生成文字回答。上方保留了思考过程与工具调用。"
              : "本轮未生成文字回答。上方保留了思考过程与工具调用。"}
          </text>
        </box>
      </Show>

      <Show when={!hasAuthoritativeParts() && props.entry.content.length > 0}>
        <box width="100%" paddingLeft={1}>
          <markdown
            width="100%"
            syntaxStyle={app.syntaxStyle()}
            conceal={true}
            streaming={props.entry.streaming}
            content={props.entry.content}
          />
        </box>
      </Show>

      <Show when={Boolean(props.entry.error)}>
        <box
          width="100%"
          border={["left"]}
          borderStyle="heavy"
          borderColor={t().error}
          backgroundColor={t().bgPanel}
          paddingX={2}
          paddingY={0}
        >
          <text fg={t().error} wrapMode="word">
            ✗ {props.entry.error}
          </text>
        </box>
      </Show>

      {/* OpenCode V2 Assistant Completion Footer (`▣ Agent · model · duration · HH:mm`) */}
      <Show when={!props.entry.streaming}>
        <box paddingLeft={1} flexDirection="row" alignItems="center">
          <text fg={t().textDim} wrapMode="none" truncate={true}>
            <Tone fg={accent()}>▣ </Tone>
            <Tone fg={t().textMuted}>{engineLabel()}</Tone>
            <Tone fg={t().textDim}>
              {props.entry.modelId ? ` · ${shortModelName(props.entry.modelId)}` : ""}
              {durationSec().length > 0 ? ` · ${durationSec()}` : ""}
              {props.entry.usage
                ? ` · ${props.entry.usage.promptTokens + props.entry.usage.completionTokens} tok`
                : ""}
              {formatClock(props.entry.createdAt, props.entry.completedAtMs)
                ? ` · ${formatClock(props.entry.createdAt, props.entry.completedAtMs)}`
                : ""}
            </Tone>
          </text>
        </box>
      </Show>
    </box>
  );
}

/**
 * OpenCode V2 inline system / mode-switch divider row.
 */
function SystemTurn(props: { entry: TranscriptEntry }) {
  const app = useApp();
  const t = () => app.theme();

  return (
    <box paddingX={2}>
      <text fg={t().textDim} wrapMode="none" truncate={true}>
        ── <Tone fg={resolveModeColor(t(), props.entry.mode)}>{props.entry.content}</Tone> ──
      </text>
    </box>
  );
}

export function Transcript() {
  const app = useApp();
  const t = () => app.theme();

  return (
    <scrollbox
      width="100%"
      flexGrow={1}
      flexShrink={1}
      stickyScroll={true}
      stickyStart="bottom"
      scrollY={true}
      scrollX={false}
      backgroundColor={t().bg}
      paddingX={2}
      paddingY={1}
    >
      <Show
        when={app.transcript().length > 0}
        fallback={
          <box
            width="100%"
            flexGrow={1}
            justifyContent="center"
            alignItems="center"
            paddingY={4}
          >
            <text fg={t().textDim} wrapMode="none">
              Session ready · Press <Tone fg={t().textMuted}>tab</Tone> to switch Chat/Code or{" "}
              <Tone fg={t().textMuted}>ctrl+p</Tone> for commands
            </text>
          </box>
        }
      >
        <box width="100%" flexDirection="column" gap={1}>
          <Index each={app.transcript()}>
            {(entry) => (
              <Switch fallback={<SystemTurn entry={entry()} />}>
                <Match when={entry().role === "user"}>
                  <UserTurn entry={entry()} />
                </Match>
                <Match when={entry().role === "assistant"}>
                  <AssistantTurn entry={entry()} />
                </Match>
              </Switch>
            )}
          </Index>
        </box>
      </Show>
    </scrollbox>
  );
}
