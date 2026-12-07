import type { ModelTier } from "@matrix-agent/shared-types";
import { formatModelDisplayName } from "@matrix-agent/shared-types";
import { createMemo, For, Match, Show, Switch } from "solid-js";
import { BUILTIN_SLASH_COMMANDS } from "../commands.ts";
import { useApp } from "../state/app-context.tsx";
import { THEMES } from "../theme.ts";
import { Dialog, DIALOG_LIST_INSET } from "../ui/Dialog.tsx";
import { DialogSelect, type DialogSelectOption } from "../ui/DialogSelect.tsx";
import { Tone } from "./Tone.tsx";


function CommandPaletteDialog() {
  const app = useApp();

  const options = createMemo<DialogSelectOption<() => void>[]>(() => [
    {
      id: "cmd-toggle-mode",
      title: `Switch to ${app.mode() === "chat" ? "Code" : "Chat"}`,
      category: "Suggested",
      rightBadge: "tab",
      keywords: "mode chat code",
      value: () => {
        app.setActiveModal("none");
        void app.toggleMode();
      },
    },
    {
      id: "cmd-new",
      title: "New session",
      category: "Suggested",
      rightBadge: "ctrl+x n",
      keywords: "new clear session",
      value: () => {
        app.setActiveModal("none");
        app.startFreshSession();
      },
    },
    {
      id: "cmd-sessions",
      title: "Switch session",
      category: "Session",
      rightBadge: "ctrl+s",
      keywords: "sessions history resume",
      value: () => {
        app.setActiveModal("sessions");
        void app.refreshSessions();
      },
    },
    {
      id: "cmd-tier",
      title: "Select model tier",
      category: "Mode & Model",
      rightBadge: "ctrl+k",
      keywords: "model tier mlx claude deepseek",
      value: () => app.setActiveModal("tiers"),
    },
    {
      id: "cmd-sidebar",
      title: app.sidebarOpen() ? "Hide sidebar" : "Show sidebar",
      category: "View",
      rightBadge: "ctrl+b",
      keywords: "sidebar panel",
      value: () => {
        app.setActiveModal("none");
        app.toggleSidebar();
      },
    },
    {
      id: "cmd-details",
      title: app.showToolDetails() ? "Collapse tool details" : "Expand tool details",
      category: "View",
      rightBadge: "ctrl+o",
      keywords: "tools details diff",
      value: () => {
        app.setActiveModal("none");
        app.toggleToolDetails();
      },
    },
    {
      id: "cmd-theme",
      title: "Switch theme",
      category: "System",
      rightBadge: "ctrl+x t",
      searchFooter: "System · ctrl+x t",
      keywords: "theme color matrix opencode tokyonight catppuccin",
      value: () => app.setActiveModal("themes"),
    },
    {
      id: "cmd-status",
      title: "Server & MCP status",
      category: "System",
      rightBadge: "ctrl+x i",
      keywords: "status health postgres mlx mcp",
      value: () => {
        app.setActiveModal("status");
        void app.refreshStatus();
      },
    },
    {
      id: "cmd-home",
      title: "Go to Home",
      category: "View",
      rightBadge: "ctrl+x h",
      keywords: "home start",
      value: () => {
        app.setActiveModal("none");
        app.setRoute("home");
      },
    },
    {
      id: "cmd-help",
      title: "Help & Keybindings",
      category: "System",
      rightBadge: "/help",
      keywords: "help keys shortcuts",
      value: () => app.setActiveModal("help"),
    },
    {
      id: "cmd-quit",
      title: "Exit the app",
      category: "System",
      rightBadge: "ctrl+c",
      keywords: "quit exit",
      value: () => app.quitApp(),
    },
  ]);

  return (
    <DialogSelect
      title="Commands"
      size="medium"
      flat={true}
      placeholder="Type a command or search..."
      options={options()}
      onSelect={(opt) => opt.value()}
      onClose={() => app.setActiveModal("none")}
    />
  );
}

function SessionsDialog() {
  const app = useApp();
  const modeLabel = () => (app.mode() === "code" ? "Code" : "Chat");

  const options = createMemo<DialogSelectOption<string>[]>(() =>
    app
      .sessions()
      .filter((s) => s.mode === app.mode())
      .map((s) => ({
        id: s.id,
        title: s.title || s.id.slice(0, 8),
        subtitle: `[${s.mode}]`,
        category: modeLabel(),
        rightBadge: s.modelTier,
        current: app.activeSessionId() === s.id,
        keywords: `${s.id} ${s.mode} ${s.workspacePath ?? ""}`,
        value: s.id,
      })),
  );

  return (
    <DialogSelect
      title={`${modeLabel()} Sessions`}
      size="large"
      placeholder={`Search ${modeLabel().toLowerCase()} sessions...`}
      emptyText={`No ${modeLabel().toLowerCase()} sessions yet`}
      options={options()}
      onSelect={(opt) => {
        app.setActiveModal("none");
        void app.selectSession(opt.value);
      }}
      onClose={() => app.setActiveModal("none")}
    />
  );
}

function ModelTierDialog() {
  const app = useApp();

  type ModelChoice = { tier: ModelTier; modelId?: string };

  const options = createMemo<DialogSelectOption<ModelChoice>[]>(() => {
    const configured = app.localModels();
    const fallback: Array<{ id: string; role: "primary" | "fast" }> =
      app.mode() === "code"
        ? [{ id: "mlx-community/gemma-4-26b-a4b-it-4bit", role: "primary" }]
        : [{ id: "mlx-community/gemma-4-e4b-it-OptiQ-4bit", role: "fast" }];
    const locals = configured.length > 0 ? configured : fallback;
    const effectiveLocalId = app.localModelId() ?? locals[0]!.id;

    // Full cloud chat catalog (OpenCode Go Zen list) — falls back to a single
    // default entry while the catalog has not loaded yet.
    const cloudProviderLabel =
      app.health()?.services.cloud?.provider === "opencode-zen" ? "OpenCode Go" : "DeepSeek";
    const cloudEntries = app.cloudModels();
    const effectiveCloudId =
      app.cloudModelId() ??
      app.health()?.services.cloud?.model ??
      (cloudProviderLabel === "OpenCode Go" ? "glm-5.3" : "deepseek-flash");
    const cloudOptions: DialogSelectOption<ModelChoice>[] =
      cloudEntries.length > 0
        ? cloudEntries.map((model) => ({
            id: `cloud:${model.modelId}`,
            title:
              model.name?.trim() ||
              formatModelDisplayName(model.modelId.split("/").pop() ?? model.modelId),
            subtitle: `${cloudProviderLabel}${model.contextWindow ? ` · ${Math.round(model.contextWindow / 1000)}k ctx` : ""}${model.default ? " · 默认" : ""}`,
            rightBadge: cloudProviderLabel,
            current:
              (app.modelTier() === "cloud-fast" || app.modelTier() === "cloud-reasoning") &&
              effectiveCloudId === model.modelId,
            value: { tier: "cloud-fast" as ModelTier, modelId: model.modelId },
            keywords: `${model.modelId} ${model.name ?? ""}`,
          }))
        : [
            {
              id: "cloud-fast",
              title: `${cloudProviderLabel} 直连`,
              subtitle: formatModelDisplayName(effectiveCloudId),
              rightBadge: cloudProviderLabel,
              current:
                app.modelTier() === "cloud-fast" || app.modelTier() === "cloud-reasoning",
              value: { tier: "cloud-fast" as ModelTier },
            },
          ];

    return [
      ...locals.map((model) => ({
        id: model.id,
        title: `Local MLX · ${formatModelDisplayName(model.id.split("/").pop() ?? model.id)}`,
        subtitle: model.id,
        rightBadge: "MLX",
        current: app.modelTier() === "local" && effectiveLocalId === model.id,
        value: { tier: "local" as ModelTier, modelId: model.id },
      })),
      ...cloudOptions,
    ];
  });

  return (
    <DialogSelect
      title="Select model"
      size="large"
      placeholder="Filter model..."
      options={options()}
      onSelect={(opt) => {
        app.setModelSelection(opt.value.tier, opt.value.modelId);
        app.setActiveModal("none");
      }}
      onClose={() => app.setActiveModal("none")}
    />
  );
}

function ThemeDialog() {
  const app = useApp();

  const options = createMemo<DialogSelectOption<string>[]>(() =>
    Object.values(THEMES).map((palette) => ({
      id: palette.id,
      title: palette.name,
      subtitle: palette.description,
      current: app.themeId() === palette.id,
      value: palette.id,
    })),
  );

  return (
    <DialogSelect
      title="Select theme"
      size="medium"
      placeholder="Search theme..."
      options={options()}
      onSelect={(opt) => {
        app.setThemeById(opt.value);
        app.setActiveModal("none");
      }}
      onClose={() => app.setActiveModal("none")}
    />
  );
}

function StatusDialog() {
  const app = useApp();
  const t = () => app.theme();
  const h = () => app.health();

  return (
    <Dialog size="large" onClose={() => app.setActiveModal("none")}>
      <box
        width="100%"
        paddingLeft={DIALOG_LIST_INSET}
        paddingRight={DIALOG_LIST_INSET}
        flexDirection="column"
        gap={1}
      >
        <box width="100%" flexDirection="row" justifyContent="space-between">
          <text fg={t().textBright}>
            <b>Matrix Agent System Status</b>
          </text>
          <text fg={t().textDim}>esc</text>
        </box>

        <text fg={t().textMuted}>
          Gateway: <Tone fg={t().primary}>{app.client.baseUrl}</Tone> ({app.connectionState()})
        </text>
        <text fg={t().textMuted}>
          PostgreSQL 16 + pgvector:{" "}
          <Tone fg={h()?.services.postgres.ok ? t().success : t().error}>
            {h()?.services.postgres.ok ? "● Connected" : "● Offline"}
          </Tone>
        </text>
        <text fg={t().textMuted}>
          Local MLX (:8080):{" "}
          <Tone fg={h()?.services.mlxLocal.ok ? t().success : t().warning}>
            {h()?.services.mlxLocal.ok
              ? `● Ready (${h()?.services.mlxLocal.latencyMs}ms)`
              : "○ Not running"}
          </Tone>{" "}
          · Queue pending: {h()?.services.mlxQueue.pendingCount ?? 0}
        </text>

        <box flexDirection="column" paddingTop={1}>
          <text fg={t().accent}>
            <b>Registered MCP Tools ({app.mcpTools().length})</b>
          </text>
          <Show
            when={app.mcpTools().length > 0}
            fallback={<text fg={t().textDim}>No MCP tools registered</text>}
          >
            <For each={app.mcpTools()}>
              {(tool) => (
                <text fg={t().textMuted} wrapMode="none" truncate={true}>
                  <Tone fg={t().secondary}>• {tool.name}</Tone> [{tool.riskLevel}] — {tool.description}
                </text>
              )}
            </For>
          </Show>
        </box>
      </box>
    </Dialog>
  );
}

function HelpDialog() {
  const app = useApp();
  const t = () => app.theme();

  return (
    <Dialog size="large" onClose={() => app.setActiveModal("none")}>
      <box
        width="100%"
        paddingLeft={DIALOG_LIST_INSET}
        paddingRight={DIALOG_LIST_INSET}
        flexDirection="column"
        gap={1}
      >
        <box width="100%" flexDirection="row" justifyContent="space-between">
          <text fg={t().textBright}>
            <b>Matrix Agent CLI Help & Slash Commands</b>
          </text>
          <text fg={t().textDim}>esc</text>
        </box>

        <For each={BUILTIN_SLASH_COMMANDS}>
          {(cmd) => (
            <box width="100%" flexDirection="row" justifyContent="space-between">
              <text fg={t().text} wrapMode="none">
                <Tone fg={t().primary} bold={true}>
                  {cmd.usage}
                </Tone>{" "}
                <Tone fg={t().textMuted}>{cmd.description}</Tone>
              </text>
              <Show when={Boolean(cmd.keybindHint)}>
                <text fg={t().textDim} wrapMode="none">
                  {cmd.keybindHint}
                </text>
              </Show>
            </box>
          )}
        </For>
      </box>
    </Dialog>
  );
}

export function Dialogs() {
  const app = useApp();

  return (
    <Switch>
      <Match when={app.activeModal() === "command"}>
        <CommandPaletteDialog />
      </Match>
      <Match when={app.activeModal() === "sessions"}>
        <SessionsDialog />
      </Match>
      <Match when={app.activeModal() === "tiers"}>
        <ModelTierDialog />
      </Match>
      <Match when={app.activeModal() === "themes"}>
        <ThemeDialog />
      </Match>
      <Match when={app.activeModal() === "status"}>
        <StatusDialog />
      </Match>
      <Match when={app.activeModal() === "help"}>
        <HelpDialog />
      </Match>
    </Switch>
  );
}
