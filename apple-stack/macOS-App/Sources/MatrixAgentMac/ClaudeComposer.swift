import AgentCoreKit
import AppKit
import SwiftUI

/// Bespoke Claude Desktop / Claude Code floating model selector popover
/// (replaces plain macOS system Menu with rich cards, icons, live status dots, and MLX / DeepSeek badges).
public struct ClaudeModelPickerButton: View {
    @Bindable var store: OmniSessionStore
    let palette: ClaudePalette
    let compact: Bool

    @State private var isPopoverPresented = false
    @State private var isButtonHovered = false
    @State private var hoveredId: String?

    public init(store: OmniSessionStore, palette: ClaudePalette, compact: Bool = false) {
        self.store = store
        self.palette = palette
        self.compact = compact
    }

    private var mlxReady: Bool {
        store.health?.services.mlxLocal.ok ?? false
    }

    private var cloudReady: Bool {
        store.health?.services.cloud?.configured ?? false
    }

    private var cloudModelId: String {
        store.health?.services.cloud?.model ?? "deepseek-flash"
    }

    private var currentDisplay: (shortName: String, source: String, isCloud: Bool) {
        switch store.currentModelTier {
        case .cloudFast, .cloudReasoning:
            return (ModelDisplayName.cloud(cloudModelId), "DeepSeek", true)
        case .local:
            return (ModelDisplayName.local(store.currentLocalModelId), "MLX", false)
        }
    }

    private struct ModelOption: Identifiable {
        let id: String
        let tier: ModelTier
        let title: String
        let modelId: String
        let source: String
        let description: String
        let icon: String
        let tint: Color
        let ready: Bool
    }

    private var options: [ModelOption] {
        let configured = store.availableLocalModels.map { (id: $0.id, role: $0.role) }
        let fallback: [(id: String, role: String)] = store.mode == .code
            ? [("mlx-community/gemma-4-26b-a4b-it-4bit", "primary")]
            : [("mlx-community/gemma-4-e4b-it-OptiQ-4bit", "fast")]
        let locals = configured.isEmpty ? fallback : configured

        let localOptions = locals.map { model in
            ModelOption(
                id: model.id,
                tier: .local,
                title: ModelDisplayName.local(model.id),
                modelId: model.id,
                source: "MLX",
                description: model.role == "primary"
                    ? "本地大模型 · 推理更慢、占用更多统一内存"
                    : "Apple Silicon 本地统一内存推理 · 隐私零外发",
                icon: "cpu",
                tint: palette.sage,
                ready: mlxReady
            )
        }

        return localOptions + [
            ModelOption(
                id: "cloud-fast",
                tier: .cloudFast,
                title: ModelDisplayName.cloud(cloudModelId),
                modelId: cloudModelId,
                source: "DeepSeek",
                description: cloudReady ? "DeepSeek 官方直连已就绪" : "需配置 DEEPSEEK_API_KEY（当前回退 MLX）",
                icon: "globe",
                tint: palette.amber,
                ready: cloudReady
            )
        ]
    }

    public var body: some View {
        Button {
            isPopoverPresented.toggle()
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(currentDisplay.isCloud ? palette.amber : palette.sage)
                    .frame(width: 6, height: 6)

                Text(currentDisplay.shortName)
                    .font(.system(size: compact ? 11.5 : 12.5, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Text(currentDisplay.source)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(palette.sidebar, in: RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .strokeBorder(palette.border, lineWidth: 0.8)
                    )

                Image(systemName: "chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(palette.inkDim)
                    .rotationEffect(.degrees(isPopoverPresented ? 180 : 0))
                    .animation(.easeInOut(duration: 0.15), value: isPopoverPresented)
            }
            .padding(.horizontal, compact ? 8 : 10)
            .padding(.vertical, compact ? 5 : 6)
            .background(
                (isPopoverPresented || isButtonHovered) ? palette.surfaceHover : Color.clear,
                in: RoundedRectangle(cornerRadius: 10)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(
                        isPopoverPresented ? palette.borderStrong : Color.clear,
                        lineWidth: 1
                    )
            )
        }
        .buttonStyle(.wideHitPlain)
        .onHover { isButtonHovered = $0 }
        .popover(isPresented: $isPopoverPresented, arrowEdge: .bottom) {
            popoverContent
        }
    }

    private var popoverContent: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("选择模型与推理源")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(palette.inkDim)
                Spacer()
                Text(store.mode.displayName)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(store.mode == .code ? palette.amber : palette.terracotta)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        (store.mode == .code ? palette.amber : palette.terracotta).opacity(0.14),
                        in: Capsule()
                    )
            }
            .padding(.horizontal, 10)
            .padding(.top, 6)
            .padding(.bottom, 4)

            ForEach(options) { opt in
                let effectiveTier = store.currentModelTier
                let isSelected = opt.tier == .local
                    ? (effectiveTier == .local && opt.modelId == store.currentLocalModelId)
                    : (effectiveTier == .cloudFast || effectiveTier == .cloudReasoning)
                let isHovered = hoveredId == opt.id

                Button {
                    store.setModelSelection(
                        opt.tier,
                        localModelId: opt.tier == .local ? opt.modelId : nil
                    )
                    isPopoverPresented = false
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 9)
                                .fill(opt.tint.opacity(0.14))
                                .frame(width: 28, height: 28)
                            Image(systemName: opt.icon)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(opt.tint)
                        }
                        .padding(.top, 2)

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(opt.title)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(palette.ink)

                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(opt.ready ? opt.tint : palette.inkDim)
                                        .frame(width: 5, height: 5)
                                    Text(opt.source)
                                        .font(.system(size: 9.5, design: .monospaced))
                                }
                                .foregroundStyle(opt.ready ? opt.tint : palette.inkDim)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(opt.tint.opacity(0.12), in: Capsule())
                            }

                            Text(opt.modelId)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(1)

                            Text(opt.description)
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                                .lineLimit(2)
                        }

                        Spacer(minLength: 4)

                        if isSelected {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(palette.terracotta)
                                .padding(.top, 4)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 9)
                    .background(
                        isSelected
                            ? palette.surfaceActive
                            : (isHovered ? palette.surfaceHover : Color.clear),
                        in: RoundedRectangle(cornerRadius: 12)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.wideHitPlain)
                .onHover { over in
                    hoveredId = over ? opt.id : (hoveredId == opt.id ? nil : hoveredId)
                }
            }
        }
        .padding(8)
        .frame(width: 356)
        .background(palette.surface)
    }
}

/// Bespoke Claude Desktop / Claude Code floating composer card:
/// - Chat mode: sleek single-row floating pill with right-aligned model selector + terracotta send button
/// - Code mode: rich multi-line engineering card with warm amber border, workspace folder picker on left, model selector on right
public struct ClaudeComposerCard: View {
    @Bindable var store: OmniSessionStore
    @Binding var draft: String
    let palette: ClaudePalette
    let isDark: Bool
    let isHero: Bool
    let compact: Bool
    let onSubmit: () -> Void
    let onPickWorkspace: (() -> Void)?

    @FocusState private var isFocused: Bool
    @State private var isWsHovered = false

    public init(
        store: OmniSessionStore,
        draft: Binding<String>,
        palette: ClaudePalette,
        isDark: Bool,
        isHero: Bool = false,
        compact: Bool = false,
        onSubmit: @escaping () -> Void,
        onPickWorkspace: (() -> Void)? = nil
    ) {
        self.store = store
        self._draft = draft
        self.palette = palette
        self.isDark = isDark
        self.isHero = isHero
        self.compact = compact
        self.onSubmit = onSubmit
        self.onPickWorkspace = onPickWorkspace
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var workspaceDisplayName: String {
        guard !store.workspacePath.isEmpty else { return "选择项目目录" }
        return URL(fileURLWithPath: store.workspacePath).lastPathComponent
    }

    public var body: some View {
        VStack(spacing: 6) {
            if store.mode == .chat {
                chatSingleRowCard
            } else {
                codeWorkspaceCard
            }

            if !compact {
                statusStrip
            }
        }
        .onAppear { isFocused = true }
    }

    private var chatSingleRowCard: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(
                store.isRunning ? "输入追问内容，或按中断停止..." : "有什么可以帮你的？",
                text: $draft,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: compact ? 14 : 15))
            .foregroundStyle(palette.ink)
            .lineLimit(1...6)
            .focused($isFocused)
            .onSubmit(onSubmit)
            .padding(.vertical, compact ? 6 : 8)
            .padding(.leading, 8)

            HStack(spacing: 6) {
                if !compact {
                    ClaudeModelPickerButton(store: store, palette: palette, compact: false)
                }
                sendOrStopButton
            }
            .padding(.bottom, 1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, compact ? 7 : 9)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 20))
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .strokeBorder(
                    isFocused ? palette.borderStrong : palette.border,
                    lineWidth: isFocused ? 1.25 : 1
                )
        )
        .shadow(
            color: .black.opacity(isDark ? (isFocused ? 0.48 : 0.32) : (isFocused ? 0.12 : 0.06)),
            radius: isFocused ? 22 : 14,
            y: isFocused ? 8 : 4
        )
        .animation(.easeOut(duration: 0.15), value: isFocused)
    }

    private var codeWorkspaceCard: some View {
        VStack(spacing: 0) {
            TextField(
                store.isRunning
                    ? "输入追问内容，或点击停止中断..."
                    : "描述编码任务、审查工作区代码或执行终端命令...",
                text: $draft,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 13.5, design: .monospaced))
            .foregroundStyle(palette.ink)
            .lineLimit(isHero ? 3...8 : 2...8)
            .focused($isFocused)
            .onSubmit(onSubmit)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 12)

            Rectangle()
                .fill(palette.border.opacity(0.8))
                .frame(height: 1)

            HStack(spacing: 8) {
                if let onPickWorkspace {
                    Button(action: onPickWorkspace) {
                        HStack(spacing: 6) {
                            Image(systemName: "folder.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(palette.amber)
                            Text(workspaceDisplayName)
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(palette.amber)
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(palette.amber.opacity(0.75))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5.5)
                        .background(
                            isWsHovered ? palette.surfaceHover : palette.surface.opacity(0.7),
                            in: RoundedRectangle(cornerRadius: 10)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .strokeBorder(palette.amber.opacity(0.28), lineWidth: 0.8)
                        )
                    }
                    .buttonStyle(.wideHitPlain)
                    .onHover { isWsHovered = $0 }
                    .help(store.workspacePath.isEmpty ? "选择项目目录" : store.workspacePath)
                }

                Spacer()

                if !compact {
                    ClaudeModelPickerButton(store: store, palette: palette, compact: false)
                }
                sendOrStopButton
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(palette.sidebar.opacity(0.55))
        }
        .clipShape(RoundedRectangle(cornerRadius: 20))
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 20))
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .strokeBorder(
                    isFocused ? palette.amber.opacity(0.7) : palette.amber.opacity(0.35),
                    lineWidth: isFocused ? 1.3 : 1
                )
        )
        .shadow(
            color: .black.opacity(isDark ? (isFocused ? 0.5 : 0.35) : (isFocused ? 0.14 : 0.08)),
            radius: isFocused ? 24 : 16,
            y: isFocused ? 9 : 5
        )
        .animation(.easeOut(duration: 0.15), value: isFocused)
    }

    private var sendOrStopButton: some View {
        Group {
            if store.isRunning {
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.crimson)
                        .frame(width: 32, height: 32)
                        .background(palette.crimson.opacity(0.16), in: RoundedRectangle(cornerRadius: 11))
                }
                .buttonStyle(.wideHitPlain)
                .help("中断生成")
            } else {
                Button(action: onSubmit) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(canSend ? .white : palette.inkDim)
                        .frame(width: 32, height: 32)
                        .background(
                            canSend
                                ? (store.mode == .code ? palette.amber : palette.terracotta)
                                : palette.surfaceHover,
                            in: RoundedRectangle(cornerRadius: 11)
                        )
                }
                .buttonStyle(.wideHitPlain)
                .disabled(!canSend)
                .help("发送 (Enter)")
            }
        }
    }

    private var statusStrip: some View {
        HStack {
            if store.isRunning {
                HStack(spacing: 6) {
                    Circle()
                        .fill(store.mode == .code ? palette.amber : palette.terracotta)
                        .frame(width: 6, height: 6)
                    Text("正在生成回复...")
                        .foregroundStyle(palette.inkMuted)
                }
            } else {
                Text("↵ 发送 · ⇧↵ 换行")
            }
            Spacer()
            if store.mode == .code && !store.workspacePath.isEmpty {
                Text(store.workspacePath)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 320, alignment: .trailing)
            }
        }
        .font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(palette.inkDim)
        .padding(.horizontal, 8)
    }
}
