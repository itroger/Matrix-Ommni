/**
 * Barrel re-export for Mastra workbench capability panels.
 * Each panel lives in its own module under `./panels/` so `SettingsDialog`
 * can lazy-load panels on demand without pulling admin UI into the initial bundle.
 */
export { LogsPanel } from "./panels/LogsPanel.tsx";
export { McpPanel } from "./panels/McpPanel.tsx";
export { MemoryPanel } from "./panels/MemoryPanel.tsx";
export { NetworkPanel } from "./panels/NetworkPanel.tsx";
export { ObservabilityPanel } from "./panels/ObservabilityPanel.tsx";
export { RagPanel } from "./panels/RagPanel.tsx";
export { WorkflowsPanel } from "./panels/WorkflowPanel.tsx";
