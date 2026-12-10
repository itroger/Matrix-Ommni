import AgentCoreKit
import AppKit
import SwiftUI
import UniformTypeIdentifiers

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
        // Web parity: `cloudModel?.trim() || "deepseek-flash"`.
        let raw = store.health?.services.cloud?.model
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "deepseek-flash" : raw
    }

    private var currentDisplay: (shortName: String, source: String, isCloud: Bool) {
        switch store.currentModelTier {
        case .cloudFast, .cloudReasoning:
            return (ModelDisplayName.cloud(cloudModelId), "DeepSeek", true)
        case .local:
            return (ModelDisplayName.local(store.currentLocalModelId), "MLX", false)
        }
    }

    /// Current model's brand mark — Web parity with `modelBrandIcon`, so FLUX
    /// models show the Black Forest Labs mark instead of the Gemma fallback.
    private var currentLogoKind: BrandLogoKind {
        currentDisplay.isCloud
            ? .resolve(source: "DeepSeek", modelId: cloudModelId)
            : .resolve(source: "MLX", modelId: store.currentLocalModelId)
    }

    private struct ModelOption: Identifiable {
        let id: String
        let tier: ModelTier
        let title: String
        let modelId: String
        let source: String
        let tint: Color
        let ready: Bool
    }

    private var options: [ModelOption] {
        let configured = store.availableLocalModels.map { (id: $0.id, role: $0.role) }
        let fallback: [(id: String, role: String)] =
            [("mlx-community/gemma-4-12B-it-8bit", "primary")]
        let locals = configured.isEmpty ? fallback : configured

        let localOptions = locals.map { model in
            ModelOption(
                id: model.id,
                tier: .local,
                title: ModelDisplayName.local(model.id),
                modelId: model.id,
                source: "MLX",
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
                // Web parity: official brand logo instead of the tinted dot.
                currentLogoKind.logoView(size: 14, ink: palette.ink)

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
            .frame(height: 32)
            .background(
                (isPopoverPresented || isButtonHovered) ? palette.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: 12)
            )
        }
        .buttonStyle(.wideHitPlain)
        .onHover { isButtonHovered = $0 }
        .animation(.easeOut(duration: 0.12), value: isButtonHovered)
        .popover(isPresented: $isPopoverPresented, arrowEdge: .bottom) {
            popoverContent
        }
    }

    private var popoverContent: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("选择模型与推理源")
                    .font(.system(size: 11, weight: .medium))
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

                // Web parity: `selected ? bg-surface-hover : hover:bg-surface-active/70`.
                Button {
                    store.setModelSelection(
                        opt.tier,
                        localModelId: opt.tier == .local ? opt.modelId : nil
                    )
                    isPopoverPresented = false
                } label: {
                    HStack(alignment: .top, spacing: 6) {
                        // Web parity: official brand logo before the title
                        // (per-vendor via `BrandLogoKind.resolve` — e.g. FLUX
                        // models show the Black Forest Labs mark).
                        BrandLogoKind
                            .resolve(source: opt.source, modelId: opt.modelId)
                            .logoView(size: 14, ink: palette.ink)
                            .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(opt.title)
                                    .font(.system(size: 12, weight: .semibold))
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
                        }

                        Spacer(minLength: 4)

                        if isSelected {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(palette.terracotta)
                                .padding(.top, 2)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(
                        isSelected
                            ? palette.surfaceHover
                            : (isHovered ? palette.surfaceActive : Color.clear),
                        in: RoundedRectangle(cornerRadius: 12)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.wideHitPlain)
                .onHover { over in
                    withAnimation(.easeOut(duration: 0.12)) {
                        hoveredId = over ? opt.id : (hoveredId == opt.id ? nil : hoveredId)
                    }
                }
            }
        }
        .padding(6)
        .frame(width: 320)
        // Keep a single background: the opaque surface fill gets clipped to
        // the system NSPopover window's own corner radius. Drawing an extra
        // stroke with a different radius (16pt) on top made two rounded
        // rectangles with mismatched corners visible at the popover edges.
        .background(palette.surface)
    }
}

/// A staged attachment: the wire payload plus a decoded image thumbnail
/// (image mimes only) so chips can preview without re-decoding base64.
private struct ComposerAttachment: Identifiable {
    let id: String
    let payload: ChatAttachment
    let thumbnail: NSImage?

    var isImage: Bool { payload.mime.hasPrefix("image/") }
}

/// Bespoke Claude Desktop / Claude Code floating composer card, aligned
/// with the Web workbench `Composer.tsx`:
/// - Chat mode: stacked card — attachment chips + auto-growing textarea on
///   top, toolbar row below (attach button left; model selector + send/stop
///   right), status strip with 5-dot streaming animation and live tok/s
/// - Code mode: rich multi-line engineering card with warm amber border,
///   workspace folder picker on left, model selector on right
/// Shared by the main workbench window and the floating launcher.
public struct ClaudeComposerCard: View {
    @Bindable var store: OmniSessionStore
    @Binding var draft: String
    let palette: ClaudePalette
    let isDark: Bool
    let isHero: Bool
    let onSubmit: (_ text: String, _ attachments: [ChatAttachment]) -> Void
    let onPickWorkspace: (() -> Void)?
    /// Floating launcher only: re-fronts the NSPanel after a modal picker
    /// (workspace / attachment NSOpenPanel) closes, so typing resumes without
    /// a click. See `FloatingPanelController.windowDidResignKey`.
    let onModalReveal: (() -> Void)?

    @FocusState private var isFocused: Bool
    @State private var isWsHovered = false
    @State private var isSendHovered = false
    @State private var isStopHovered = false
    @State private var isMicHovered = false
    @State private var attachments: [ComposerAttachment] = []
    @State private var attachmentError: String?
    @State private var dragActive = false
    @State private var hoveredAttachmentId: String?
    @State private var acIndex: Int = 0
    @State private var acDismissedFor: String?
    private struct CodeComposerTag: Identifiable, Equatable {
        enum Kind: Equatable {
            case command
            case skill
            case file
            case ref
        }
        let id: String
        let kind: Kind
        let label: String
        let badge: String
        let detail: String?
        let commandName: String?
        let skillId: String?
        let insert: String?
    }

    @State private var atFiles: [OpenCodeFsEntry] = []
    @State private var atSearchTask: Task<Void, Never>?
    @State private var selectedChatSkill: ChatWorkspaceSkillSummary?
    @State private var selectedCodeTags: [CodeComposerTag] = []

    // --- Voice input (Speech.framework, click-to-toggle, zh-CN) ---
    // Web `useSpeechRecognition` parity: while listening the text field
    // renders `voicePreview` = base draft + live transcript; on finish the
    // merged text commits back into `draft`.
    @State private var speech = SpeechInputController()
    @State private var voiceBase = ""
    @State private var voicePreview: String?

    public init(
        store: OmniSessionStore,
        draft: Binding<String>,
        palette: ClaudePalette,
        isDark: Bool,
        isHero: Bool = false,
        onSubmit: @escaping (_ text: String, _ attachments: [ChatAttachment]) -> Void,
        onPickWorkspace: (() -> Void)? = nil,
        onModalReveal: (() -> Void)? = nil
    ) {
        self.store = store
        self._draft = draft
        self.palette = palette
        self.isDark = isDark
        self.isHero = isHero
        self.onSubmit = onSubmit
        self.onPickWorkspace = onPickWorkspace
        self.onModalReveal = onModalReveal
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            !attachments.isEmpty ||
            (store.mode == .chat && selectedChatSkill != nil) ||
            (store.mode == .code && !selectedCodeTags.isEmpty)
    }

    private var workspaceDisplayName: String {
        guard !store.workspacePath.isEmpty else { return "选择项目目录" }
        return URL(fileURLWithPath: store.workspacePath).lastPathComponent
    }

    public var body: some View {
        VStack(spacing: 6) {
            if !autocompleteItems.isEmpty {
                opencodeAutocompletePanel
            }

            if store.mode == .chat {
                chatStackedCard
            } else {
                codeWorkspaceCard
            }

            statusStrip
        }
        .onAppear { isFocused = true }
        .onChange(of: draft) { _, newValue in
            acIndex = 0
            refreshAtFileSearch(for: newValue)
        }
        .onChange(of: store.mode) { _, newMode in
            acDismissedFor = nil
            acIndex = 0
            if newMode != .chat {
                selectedChatSkill = nil
            }
            if newMode != .code {
                selectedCodeTags = []
            }
        }
        .onChange(of: autocompleteItems.count) { _, newCount in
            if newCount == 0 {
                acIndex = 0
            } else if acIndex >= newCount {
                acIndex = newCount - 1
            }
        }
    }

    private enum OpenCodeACItem: Identifiable {
        case command(OpenCodeCommandInfo)
        case skill(OpenCodeSkillInfo)
        case chatSkill(ChatWorkspaceSkillSummary)
        case reference(OpenCodeReferenceInfo)
        case file(OpenCodeFsEntry)

        var id: String {
            switch self {
            case .command(let c): return "cmd:\(c.name)"
            case .skill(let s): return "skill:\(s.id)"
            case .chatSkill(let s): return "chat-skill:\(s.name)"
            case .reference(let r): return "ref:\(r.name)"
            case .file(let f): return "file:\(f.path)"
            }
        }

        var label: String {
            switch self {
            case .command(let c): return "/\(c.name)"
            case .skill(let s): return s.name
            case .chatSkill(let s): return "/skill \(s.name)"
            case .reference(let r): return "@\(r.name)"
            case .file(let f): return "@\(f.path)"
            }
        }

        var detail: String? {
            switch self {
            case .command(let c): return c.description
            case .skill(let s): return s.description
            case .chatSkill(let s): return s.description
            case .reference(let r): return r.description ?? r.path
            case .file: return nil
            }
        }

        var badge: String {
            switch self {
            case .command: return "command"
            case .skill: return "skill"
            case .chatSkill(let s): return s.source == "workspace" ? "workspace" : "skill"
            case .reference: return "ref"
            case .file(let f): return f.type
            }
        }
    }

    private var slashQuery: String? {
        guard acDismissedFor != draft else { return nil }
        guard draft.hasPrefix("/") else { return nil }
        let body = String(draft.dropFirst())
        let lower = body.lowercased()
        if lower == "skill" {
            return ""
        }
        if lower.hasPrefix("skill ") {
            let afterSkill = body.dropFirst(6).drop(while: { $0.isWhitespace })
            if afterSkill.contains(where: { $0.isWhitespace }) { return nil }
            return String(afterSkill).lowercased()
        }
        if body.contains(where: { $0.isWhitespace }) { return nil }
        return lower
    }

    private var atQuery: String? {
        guard store.mode == .code, acDismissedFor != draft else { return nil }
        guard let atIdx = draft.lastIndex(of: "@") else { return nil }
        if atIdx > draft.startIndex {
            let prev = draft[draft.index(before: atIdx)]
            if !prev.isWhitespace { return nil }
        }
        let tail = draft[draft.index(after: atIdx)...]
        if tail.contains(where: { $0.isWhitespace }) { return nil }
        return String(tail)
    }

    private var autocompleteItems: [OpenCodeACItem] {
        if let q = slashQuery {
            if store.mode == .chat {
                let showAll = q.isEmpty || "skill".hasPrefix(q)
                return store.chatSkills
                    .filter {
                        showAll ||
                        $0.name.lowercased().contains(q) ||
                        $0.description.lowercased().contains(q)
                    }
                    .prefix(10)
                    .map { OpenCodeACItem.chatSkill($0) }
            }
            let lowerDraft = draft.lowercased()
            let isSkillPrefix = lowerDraft == "/skill" || lowerDraft.hasPrefix("/skill ")
            let showAllSkills = isSkillPrefix ? q.isEmpty : (q.isEmpty || "skill".hasPrefix(q))
            let cmds: [OpenCodeACItem] = isSkillPrefix
                ? []
                : store.opencodeCommands
                    .filter { q.isEmpty || $0.name.lowercased().contains(q) }
                    .prefix(8)
                    .map { OpenCodeACItem.command($0) }
            let skills = store.opencodeSkills
                .filter { showAllSkills || $0.name.lowercased().contains(q) || $0.id.lowercased().contains(q) }
                .prefix(6)
                .map { OpenCodeACItem.skill($0) }
            return cmds + Array(skills)
        }
        if let q = atQuery {
            let lower = q.lowercased()
            let refs = store.opencodeReferences
                .filter { $0.hidden != true && (lower.isEmpty || $0.name.lowercased().contains(lower)) }
                .prefix(4)
                .map { OpenCodeACItem.reference($0) }
            let files = atFiles.prefix(8).map { OpenCodeACItem.file($0) }
            return Array((Array(refs) + Array(files)).prefix(10))
        }
        return []
    }

    private func refreshAtFileSearch(for text: String) {
        atSearchTask?.cancel()
        guard let q = atQuery else {
            atFiles = []
            return
        }
        atSearchTask = Task {
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard !Task.isCancelled else { return }
            let entries = await store.findOpenCodeFiles(query: q)
            guard !Task.isCancelled else { return }
            atFiles = Array(entries.prefix(8))
        }
    }

    private func applyAutocompleteItem(_ item: OpenCodeACItem) {
        switch item {
        case .command(let cmd):
            let tag = CodeComposerTag(
                id: "cmd:\(cmd.name)",
                kind: .command,
                label: "/\(cmd.name)",
                badge: "command",
                detail: cmd.description,
                commandName: cmd.name,
                skillId: nil,
                insert: nil
            )
            selectedCodeTags.removeAll { $0.kind == .command }
            selectedCodeTags.insert(tag, at: 0)
            draft = ""
            acDismissedFor = nil
            isFocused = true
        case .chatSkill(let skill):
            selectedChatSkill = skill
            draft = ""
            acDismissedFor = nil
            isFocused = true
        case .skill(let skill):
            let tag = CodeComposerTag(
                id: "skill:\(skill.id)",
                kind: .skill,
                label: skill.name,
                badge: "skill",
                detail: skill.description,
                commandName: nil,
                skillId: skill.id,
                insert: nil
            )
            if !selectedCodeTags.contains(where: { $0.id == tag.id }) {
                selectedCodeTags.append(tag)
            }
            draft = ""
            acDismissedFor = nil
            isFocused = true
        case .reference(let ref):
            let tag = CodeComposerTag(
                id: "ref:\(ref.name)",
                kind: .ref,
                label: "@\(ref.name)",
                badge: "ref",
                detail: ref.description ?? ref.path,
                commandName: nil,
                skillId: nil,
                insert: "@\(ref.name)"
            )
            if !selectedCodeTags.contains(where: { $0.id == tag.id }) {
                selectedCodeTags.append(tag)
            }
            stripTrailingAt()
            isFocused = true
        case .file(let file):
            let tag = CodeComposerTag(
                id: "file:\(file.path)",
                kind: .file,
                label: "@\(file.path)",
                badge: file.type,
                detail: file.path,
                commandName: nil,
                skillId: nil,
                insert: "@\(file.path)"
            )
            if !selectedCodeTags.contains(where: { $0.id == tag.id }) {
                selectedCodeTags.append(tag)
            }
            stripTrailingAt()
            isFocused = true
        }
    }

    private func stripTrailingAt() {
        guard let atIdx = draft.lastIndex(of: "@") else { return }
        draft = String(draft[..<atIdx])
        acDismissedFor = nil
    }

    private var clampedAcIndex: Int {
        guard !autocompleteItems.isEmpty else { return 0 }
        return min(max(0, acIndex), autocompleteItems.count - 1)
    }

    private func handleAcUpPress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down, !autocompleteItems.isEmpty else { return .ignored }
        let count = autocompleteItems.count
        acIndex = (clampedAcIndex - 1 + count) % count
        return .handled
    }

    private func handleAcDownPress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down, !autocompleteItems.isEmpty else { return .ignored }
        let count = autocompleteItems.count
        acIndex = (clampedAcIndex + 1) % count
        return .handled
    }

    private func handleCodeTabPress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down else { return .ignored }
        if !autocompleteItems.isEmpty {
            applyAutocompleteItem(autocompleteItems[clampedAcIndex])
            return .handled
        }
        return handleTabPress(press)
    }

    private func handleCodeReturnPress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down, press.modifiers.isEmpty, !autocompleteItems.isEmpty else {
            return .ignored
        }
        applyAutocompleteItem(autocompleteItems[clampedAcIndex])
        return .handled
    }

    private var opencodeAutocompletePanel: some View {
        let items = autocompleteItems
        let selectedIdx = clampedAcIndex
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        let isSelected = idx == selectedIdx
                        Button {
                            applyAutocompleteItem(item)
                        } label: {
                            HStack(spacing: 8) {
                                Text(item.label)
                                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                                    .foregroundStyle(isSelected ? palette.amber : palette.ink)
                                    .lineLimit(1)
                                if let detail = item.detail, !detail.isEmpty {
                                    Text(detail)
                                        .font(.system(size: 11))
                                        .foregroundStyle(isSelected ? palette.ink : palette.inkDim)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                Text(item.badge)
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundStyle(palette.amber)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(palette.sidebar, in: RoundedRectangle(cornerRadius: 5))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                isSelected ? palette.surfaceActive : Color.clear,
                                in: RoundedRectangle(cornerRadius: 8)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .id(item.id)
                        .onHover { hovering in
                            if hovering { acIndex = idx }
                        }
                    }
                }
                .padding(6)
            }
            .onChange(of: selectedIdx) { _, newIdx in
                guard newIdx < items.count else { return }
                withAnimation(.easeOut(duration: 0.1)) {
                    proxy.scrollTo(items[newIdx].id, anchor: .center)
                }
            }
        }
        .frame(maxHeight: 200)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(palette.border, lineWidth: 1)
        )
        .shadow(color: .black.opacity(isDark ? 0.35 : 0.12), radius: 12, y: 4)
    }

    // MARK: - Chat Mode (Web-aligned stacked card)

    /// Esc first stops an active voice session (Web `handleKeyDown` parity:
    /// `Escape && speech.listening` takes precedence over abort), and only
    /// then aborts a running generation.
    private func handleEscapePress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down else { return .ignored }
        if !autocompleteItems.isEmpty {
            acDismissedFor = draft
            return .handled
        }
        if speech.isRecording {
            speech.stopRecording()
            return .handled
        }
        guard store.isRunning else { return .ignored }
        Task { await store.abortGeneration() }
        return .handled
    }

    // MARK: - Voice Input (Web Speech API parity via Speech.framework)

    /// Web `joinVoiceText` parity: merge recognized speech into the existing
    /// draft without double spacing (no filler space when either side of the
    /// junction is CJK; one space between Latin/digit runs).
    private static func joinVoiceText(_ base: String, _ spoken: String) -> String {
        let trimmed = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return base }
        guard !base.isEmpty else { return trimmed }
        return SpeechInputController.cjkAwareJoin(base, trimmed)
    }

    /// Web `toggleVoice` parity.
    private func toggleVoice() {
        if speech.isRecording {
            speech.stopRecording()
            return
        }
        voiceBase = draft
        voicePreview = draft
        speech.startRecording(
            onUpdate: { text in
                voicePreview = Self.joinVoiceText(voiceBase, text)
            },
            onFinish: { text in
                let merged = Self.joinVoiceText(voiceBase, text)
                voiceBase = ""
                voicePreview = nil
                draft = merged
                isFocused = true
            }
        )
    }

    /// While listening the field previews `voiceBase + transcript`; typed
    /// edits still land in `draft` (Web `value={voicePreview ?? draft}` +
    /// `setDraft(e.target.value)` parity).
    private var draftBinding: Binding<String> {
        Binding(
            get: { voicePreview ?? draft },
            set: { draft = $0 }
        )
    }

    /// Web `micButton` parity: quiet dim icon, crimson tile + pulsing dot
    /// while listening; hidden entirely when unsupported. Hover lights up
    /// the tile AND the icon (`hover:bg-surface-hover hover:text-ink`).
    /// The tile uses `surfaceActive` (not `surfaceHover`) because the Code
    /// Mode toolbar strip is tinted `sidebar/40`, which `surfaceHover` blends
    /// into invisibly — `surfaceActive` matches the workspace pill / model
    /// picker hover tiles rendered on the same strip.
    @ViewBuilder
    private var micButton: some View {
        if speech.supported {
            Button(action: toggleVoice) {
                Image(systemName: speech.isRecording ? "mic.fill" : "mic")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(
                        speech.isRecording
                            ? palette.crimson
                            : (isMicHovered ? palette.ink : palette.inkDim)
                    )
                    .frame(width: 28, height: 28)
                    .background(
                        speech.isRecording
                            ? palette.crimson.opacity(0.15)
                            : (isMicHovered ? palette.surfaceActive : Color.clear),
                        in: RoundedRectangle(cornerRadius: 12)
                    )
                    .overlay(alignment: .topTrailing) {
                        if speech.isRecording {
                            MicPulseDot(tint: palette.crimson)
                                .offset(x: 2.5, y: -2.5)
                        }
                    }
            }
            .buttonStyle(.wideHitPlain)
            .onHover { isMicHovered = $0 }
            .animation(.easeOut(duration: 0.12), value: isMicHovered)
            .animation(.easeOut(duration: 0.12), value: speech.isRecording)
            .help(speech.isRecording ? "停止语音输入 (Esc)" : "语音输入 · 中文")
        }
    }

    /// Tab with an empty composer toggles Chat ⇄ Code, mirroring the Web
    /// hint "空输入按 Tab 切换模式".
    private func handleTabPress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down,
              draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              attachments.isEmpty,
              !store.isRunning
        else { return .ignored }
        store.switchMode(store.mode == .chat ? .code : .chat)
        return .handled
    }

    /// ⌘V with files (or a raw image) on the pasteboard attaches them.
    /// `onKeyPress(_:phases:action:)` has no modifiers parameter — the
    /// modifier state arrives on the `KeyPress` itself.
    private func handlePastePress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down, press.modifiers == .command else { return .ignored }
        return ingestPasteboard() ? .handled : .ignored
    }

    /// Backspace on an empty input removes the trailing skill/file tag atomically.
    private func handleDeletePress(_ press: KeyPress) -> KeyPress.Result {
        guard press.phase == .down, draft.isEmpty else { return .ignored }
        if store.mode == .chat, selectedChatSkill != nil {
            selectedChatSkill = nil
            return .handled
        }
        if store.mode == .code, !selectedCodeTags.isEmpty {
            selectedCodeTags.removeLast()
            return .handled
        }
        return .ignored
    }

    private var chatPlaceholder: String {
        if speech.isRecording {
            return "正在聆听……点击麦克风或按 Esc 结束"
        }
        return store.isRunning
            ? "输入追问内容，或按 Esc 中断当前生成..."
            : "有什么可以帮你的？可粘贴或拖入图片/文件"
    }

    private var chatTextField: some View {
        TextField(chatPlaceholder, text: draftBinding, axis: .vertical)
            .textFieldStyle(.plain)
            .font(.system(size: 15))
            .foregroundStyle(palette.ink)
            .lineLimit(isHero ? 2...10 : 1...10)
            .focused($isFocused)
            .onSubmit {
                if !autocompleteItems.isEmpty {
                    applyAutocompleteItem(autocompleteItems[clampedAcIndex])
                } else {
                    submitDraft()
                }
            }
            .onKeyPress(.upArrow, phases: .down, action: handleAcUpPress)
            .onKeyPress(.downArrow, phases: .down, action: handleAcDownPress)
            .onKeyPress(.tab, phases: .down, action: handleCodeTabPress)
            .onKeyPress(.return, phases: .down, action: handleCodeReturnPress)
            .onKeyPress(.delete, phases: .down, action: handleDeletePress)
            .onKeyPress(.escape, phases: .down, action: handleEscapePress)
            .onKeyPress("v", phases: .down, action: handlePastePress)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 10)
    }

    @ViewBuilder
    private var selectedSkillTagBar: some View {
        if store.mode == .chat, let skill = selectedChatSkill {
            HStack(spacing: 6) {
                HStack(spacing: 5) {
                    Text(skill.name)
                        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(palette.terracotta)
                        .lineLimit(1)
                    Text(skill.source == "workspace" ? "workspace" : "skill")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(palette.terracotta.opacity(0.85))
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(palette.terracotta.opacity(0.14), in: RoundedRectangle(cornerRadius: 4))
                    Button {
                        selectedChatSkill = nil
                        isFocused = true
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(palette.terracotta.opacity(0.8))
                            .frame(width: 15, height: 15)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .help("移除 Skill \(skill.name)")
                }
                .padding(.leading, 8)
                .padding(.trailing, 6)
                .padding(.vertical, 3.5)
                .background(palette.terracotta.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(palette.terracotta.opacity(0.30), lineWidth: 1)
                )
                .help(skill.description.isEmpty ? skill.name : skill.description)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
        }
    }

    private var chatStackedCard: some View {
        VStack(spacing: 0) {
            attachmentBar
            selectedSkillTagBar

            chatTextField

            // Web parity: left group `gap-1` (4px), right group `gap-1.5` (6px).
            HStack(spacing: 4) {
                attachButton
                micButton
                Spacer()
                HStack(spacing: 6) {
                    ClaudeModelPickerButton(store: store, palette: palette, compact: false)
                    sendOrStopButton
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(
                    isFocused ? palette.borderStrong : palette.border,
                    lineWidth: isFocused ? 1.25 : 1
                )
        )
        .overlay(
            // Subtle terracotta focus tint, matching the Web's
            // `focus-within:ring-terracotta/8`.
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(palette.terracotta.opacity(isFocused ? 0.35 : 0), lineWidth: 2)
        )
        .overlay(dropOverlay)
        .shadow(
            color: .black.opacity(isDark ? (isFocused ? 0.48 : 0.32) : (isFocused ? 0.12 : 0.06)),
            radius: isFocused ? 22 : 14,
            y: isFocused ? 8 : 4
        )
        .animation(.easeOut(duration: 0.15), value: isFocused)
        .dropDestination(for: URL.self, action: handleDroppedURLs, isTargeted: handleDropTargeted)
    }

    // MARK: - Code Mode

    @ViewBuilder
    private var selectedCodeTagBar: some View {
        if store.mode == .code, !selectedCodeTags.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(selectedCodeTags) { tag in
                        HStack(spacing: 5) {
                            Text(tag.label)
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(palette.amber)
                                .lineLimit(1)
                            Text(tag.badge)
                                .font(.system(size: 9.5, design: .monospaced))
                                .foregroundStyle(palette.amber.opacity(0.85))
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(palette.amber.opacity(0.14), in: RoundedRectangle(cornerRadius: 4))
                            Button {
                                selectedCodeTags.removeAll { $0.id == tag.id }
                                isFocused = true
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(palette.amber.opacity(0.8))
                                    .frame(width: 15, height: 15)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .help("移除 \(tag.label)")
                        }
                        .padding(.leading, 8)
                        .padding(.trailing, 6)
                        .padding(.vertical, 3.5)
                        .background(palette.amber.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8)
                                .strokeBorder(palette.amber.opacity(0.35), lineWidth: 1)
                        )
                        .help(tag.detail ?? tag.label)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, 10)
            }
        }
    }

    private var codeWorkspaceCard: some View {
        VStack(spacing: 0) {
            attachmentBar
            selectedCodeTagBar

            TextField(
                speech.isRecording
                    ? "正在聆听……点击麦克风或按 Esc 结束"
                    : (store.isRunning
                        ? "输入追问内容，或按 Esc 中断当前生成..."
                        : "描述编码任务、审查工作区代码或执行终端命令..."),
                text: draftBinding,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 13.5, design: .monospaced))
            .foregroundStyle(palette.ink)
            .lineLimit(isHero ? 3...10 : 2...10)
            .focused($isFocused)
            .onSubmit {
                if !autocompleteItems.isEmpty {
                    applyAutocompleteItem(autocompleteItems[clampedAcIndex])
                } else {
                    submitDraft()
                }
            }
            .onKeyPress(.upArrow, phases: .down, action: handleAcUpPress)
            .onKeyPress(.downArrow, phases: .down, action: handleAcDownPress)
            .onKeyPress(.tab, phases: .down, action: handleCodeTabPress)
            .onKeyPress(.return, phases: .down, action: handleCodeReturnPress)
            .onKeyPress(.delete, phases: .down, action: handleDeletePress)
            .onKeyPress(.escape, phases: .down, action: handleEscapePress)
            .onKeyPress("v", phases: .down, action: handlePastePress)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 12)

            // Web parity: `border-t border-border/60`.
            Rectangle()
                .fill(palette.border.opacity(0.6))
                .frame(height: 1)

            // Web parity: left group `gap-1` (4px), right group `gap-1.5` (6px).
            HStack(spacing: 4) {
                attachButton
                micButton

                if let onPickWorkspace {
                    // Web parity: `inline-flex h-8 rounded-xl px-2.5 text-xs
                    // text-amber hover:bg-surface-hover` — a plain amber pill
                    // (no persistent border / tinted background).
                    Button(action: onPickWorkspace) {
                        HStack(spacing: 6) {
                            Image(systemName: "folder")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.amber)
                            Text(workspaceDisplayName)
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(palette.amber)
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(palette.amber.opacity(0.75))
                        }
                        .padding(.leading, 4)
                        .padding(.trailing, 10)
                        .frame(height: 32)
                        .background(
                            isWsHovered ? palette.surfaceActive : Color.clear,
                            in: RoundedRectangle(cornerRadius: 12)
                        )
                        // `alignment: .leading` is essential: a bare
                        // `frame(maxWidth:)` is flexible, so the outer HStack
                        // feeds it spare width and CENTERS the pill inside —
                        // producing a phantom ~20pt gap between "+" and the
                        // folder icon.
                        .frame(maxWidth: 160, alignment: .leading)
                    }
                    .buttonStyle(.wideHitPlain)
                    .onHover { isWsHovered = $0 }
                    .animation(.easeOut(duration: 0.12), value: isWsHovered)
                    .help(store.workspacePath.isEmpty ? "选择项目目录" : store.workspacePath)
                }

                Spacer()

                // Web parity: the right-hand controls group uses `gap-1.5`.
                HStack(spacing: 6) {
                    ClaudeModelPickerButton(store: store, palette: palette, compact: false)
                    sendOrStopButton
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            // Web parity: `rounded-b-2xl bg-sidebar/40` — the card-level
            // `clipShape` below supplies the bottom rounding.
            .background(palette.sidebar.opacity(0.4))
        }
        .clipShape(RoundedRectangle(cornerRadius: 16))
        // NOTE: use the closure form, NOT `.background(_:in:)`.
        // `.background(palette.surface, in: RoundedRectangle(...))` carries
        // a SwiftUI/macOS compositing defect: the `in:`-shape also clips the
        // card's inner semi-transparent layers (the toolbar strip tint) by
        // their own rounded corners, so the strip renders with rounded TOP
        // corners instead of Web `rounded-b-2xl` parity (square top, rounded
        // bottom). Verified via offscreen NSWindow renders — the closure
        // form below draws the identical rounded surface with no such
        // clipping side effect.
        .background {
            RoundedRectangle(cornerRadius: 16).fill(palette.surface)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(
                    isFocused ? palette.amber.opacity(0.65) : palette.amber.opacity(0.35),
                    lineWidth: isFocused ? 1.3 : 1
                )
        )
        .overlay(
            // Web parity: `focus-within:ring-4 focus-within:ring-amber/8` —
            // subtle amber focus tint (same strategy as the chat card's
            // terracotta ring).
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(palette.amber.opacity(isFocused ? 0.35 : 0), lineWidth: 2)
        )
        .overlay(dropOverlay)
        .shadow(
            color: .black.opacity(isDark ? (isFocused ? 0.5 : 0.35) : (isFocused ? 0.14 : 0.08)),
            radius: isFocused ? 24 : 16,
            y: isFocused ? 9 : 5
        )
        .animation(.easeOut(duration: 0.15), value: isFocused)
        .dropDestination(for: URL.self, action: handleDroppedURLs, isTargeted: handleDropTargeted)
    }

    // MARK: - Attachments

    /// Drag-and-drop ingestion (Web `dropHandlers` parity).
    private func handleDroppedURLs(_ urls: [URL], _ location: CGPoint) -> Bool {
        ingest(fileURLs: urls)
        return true
    }

    private func handleDropTargeted(_ targeted: Bool) {
        dragActive = targeted
    }

    private var attachButton: some View {
        Button(action: pickAttachmentFiles) {
            Image(systemName: "plus")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.inkDim)
                .frame(width: 28, height: 28)
                .background(Color.clear, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(ComposerIconButtonStyle(palette: palette))
        .help("添加文件/图片附件")
    }

    @ViewBuilder
    private var attachmentBar: some View {
        // Web parity: the bar renders when attachments, an attachment error,
        // OR a voice error exists (`speech.error` shown in crimson).
        if !attachments.isEmpty || attachmentError != nil || speech.errorMessage != nil {
            VStack(alignment: .leading, spacing: 8) {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 170), spacing: 8)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(attachments) { attachment in
                        attachmentChip(attachment)
                    }
                }
                if let attachmentError {
                    Text(attachmentError)
                        .font(.system(size: 11))
                        .foregroundStyle(palette.crimson)
                }
                if let speechError = speech.errorMessage {
                    Text(speechError)
                        .font(.system(size: 11))
                        .foregroundStyle(palette.crimson)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
        }
    }

    private func attachmentChip(_ attachment: ComposerAttachment) -> some View {
        HStack(spacing: 8) {
            ZStack {
                if attachment.isImage, let thumbnail = attachment.thumbnail {
                    Image(nsImage: thumbnail)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 40, height: 40)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                } else {
                    Text(attachmentExtension(attachment.payload.name))
                        .font(.system(size: 9, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 40, height: 40)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(attachment.payload.name)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(formatSize(attachment.payload.size))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
            }
        }
        .frame(height: 48)
        .frame(maxWidth: 220, alignment: .leading)
        .padding(.leading, 4)
        .padding(.trailing, 12)
        .background(palette.sidebar.opacity(0.7), in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(palette.border, lineWidth: 1)
        )
        .overlay(alignment: .topTrailing) {
            if hoveredAttachmentId == attachment.id {
                Button {
                    removeAttachment(attachment.id)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 20, height: 20)
                        .background(palette.surface, in: Circle())
                        .overlay(Circle().strokeBorder(palette.border, lineWidth: 0.8))
                }
                .buttonStyle(.wideHitPlain)
                .help("移除附件 \(attachment.payload.name)")
            }
        }
        .onHover { hovering in
            hoveredAttachmentId = hovering
                ? attachment.id
                : (hoveredAttachmentId == attachment.id ? nil : hoveredAttachmentId)
        }
        .help(attachment.payload.name)
    }

    @ViewBuilder
    private var dropOverlay: some View {
        if dragActive {
            RoundedRectangle(cornerRadius: 16)
                .fill(palette.surface.opacity(0.85))
                .strokeBorder(palette.terracotta.opacity(0.6), style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                .overlay(
                    Text("松开以添加附件")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(palette.terracotta)
                )
                .allowsHitTesting(false)
        }
    }

    private func attachmentExtension(_ name: String) -> String {
        let ext = name.split(separator: ".").last.map(String.init) ?? "file"
        return String(ext.prefix(4)).uppercased()
    }

    /// Mirrors the Web composer's `formatSize`.
    private func formatSize(_ bytes: Int?) -> String {
        let value = bytes ?? 0
        if value >= 1024 * 1024 {
            return String(format: "%.1f MB", Double(value) / 1024 / 1024)
        }
        return "\(max(1, Int(round(Double(value) / 1024)))) KB"
    }

    private func mime(for url: URL) -> String {
        UTType(filenameExtension: url.pathExtension.lowercased())?
            .preferredMIMEType ?? "application/octet-stream"
    }

    /// NSOpenPanel picker — the native counterpart of the Web's hidden
    /// `<input type="file" multiple>`.
    private func pickAttachmentFiles() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = true
        panel.prompt = "添加附件"
        panel.message = "选择要附加的文件（最多 10 个，单个不超过 10MB）"
        if panel.runModal() == .OK {
            ingest(fileURLs: panel.urls)
        }
        // The modal session stole key focus from the floating panel (which
        // stays on screen); hand control back so typing resumes.
        onModalReveal?()
    }

    /// ⌘V interception: when the pasteboard carries files (or a raw image)
    /// instead of text, turn them into attachments — the same rule the Web
    /// `handlePaste` applies. Plain-text pastes fall through untouched.
    private func ingestPasteboard() -> Bool {
        let pasteboard = NSPasteboard.general
        let urls = (pasteboard.readObjects(forClasses: [NSURL.self]) as? [URL]) ?? []
        let fileURLs = urls.filter(\.isFileURL)
        if !fileURLs.isEmpty {
            ingest(fileURLs: fileURLs)
            return true
        }
        if let image = pasteboardImage() {
            ingest(data: image.data, name: image.name, mime: "image/png")
            return true
        }
        return false
    }

    /// Raw clipboard image (screenshot, copied bitmap) → PNG bytes.
    private func pasteboardImage() -> (data: Data, name: String)? {
        let pasteboard = NSPasteboard.general
        if let data = pasteboard.data(forType: .png) {
            return (data, "剪贴板图片.png")
        }
        guard let tiff = pasteboard.data(forType: .tiff),
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:])
        else { return nil }
        return (png, "剪贴板图片.png")
    }

    /// Drag-and-drop + NSOpenPanel ingestion with the Web's limits:
    /// max 10 files, 10 MB per file, 25 MB total.
    private func ingest(fileURLs: [URL]) {
        guard !fileURLs.isEmpty else { return }
        attachmentError = nil
        var accepted: [ComposerAttachment] = []
        var totalBytes = attachments.reduce(0) { $0 + ($1.payload.size ?? 0) }
        for url in fileURLs {
            if attachments.count + accepted.count >= 10 {
                attachmentError = "最多附加 10 个文件"
                break
            }
            guard let data = try? Data(contentsOf: url) else { continue }
            let name = url.lastPathComponent
            if data.count > 10 * 1024 * 1024 {
                attachmentError = "\(name) 超过 10MB"
                continue
            }
            totalBytes += data.count
            if totalBytes > 25 * 1024 * 1024 {
                attachmentError = "附件总大小不能超过 25MB"
                break
            }
            let mime = mime(for: url)
            accepted.append(
                ComposerAttachment(
                    id: UUID().uuidString,
                    payload: ChatAttachment(
                        name: name,
                        mime: mime,
                        data: data.base64EncodedString(),
                        size: data.count
                    ),
                    thumbnail: mime.hasPrefix("image/") ? NSImage(data: data) : nil
                )
            )
        }
        guard !accepted.isEmpty else { return }
        attachments.append(contentsOf: accepted)
    }

    private func ingest(data: Data, name: String, mime: String) {
        if attachments.count >= 10 {
            attachmentError = "最多附加 10 个文件"
            return
        }
        if data.count > 10 * 1024 * 1024 {
            attachmentError = "\(name) 超过 10MB"
            return
        }
        let totalBytes = attachments.reduce(0) { $0 + ($1.payload.size ?? 0) } + data.count
        if totalBytes > 25 * 1024 * 1024 {
            attachmentError = "附件总大小不能超过 25MB"
            return
        }
        attachmentError = nil
        attachments.append(
            ComposerAttachment(
                id: UUID().uuidString,
                payload: ChatAttachment(
                    name: name,
                    mime: mime,
                    data: data.base64EncodedString(),
                    size: data.count
                ),
                thumbnail: NSImage(data: data)
            )
        )
    }

    private func removeAttachment(_ id: String) {
        attachments.removeAll { $0.id == id }
        if attachments.isEmpty { attachmentError = nil }
    }

    // MARK: - Send / Stop

    private func submitDraft() {
        let rawText = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSend else { return }
        let activeSkill = store.mode == .chat ? selectedChatSkill : nil
        let activeCodeTags = store.mode == .code ? selectedCodeTags : []
        let outgoing = attachments.map(\.payload)
        draft = ""
        selectedChatSkill = nil
        selectedCodeTags = []
        attachments = []
        attachmentError = nil

        if store.mode == .code, !activeCodeTags.isEmpty {
            let commandName = activeCodeTags.first(where: { $0.kind == .command })?.commandName
            let commandPrefix = commandName.map { "/\($0)" } ?? ""
            let skillIds = activeCodeTags.compactMap { $0.kind == .skill ? $0.skillId : nil }
            let mentionPrefix = activeCodeTags
                .compactMap { ($0.kind == .file || $0.kind == .ref) ? $0.insert : nil }
                .joined(separator: " ")
            let combinedText = [commandPrefix, mentionPrefix, rawText]
                .filter { !$0.isEmpty }
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !skillIds.isEmpty {
                Task {
                    for skillId in skillIds {
                        await store.activateSkill(id: skillId, resume: false)
                    }
                    if !combinedText.isEmpty || !outgoing.isEmpty {
                        onSubmit(combinedText, outgoing)
                    }
                }
                return
            }
            onSubmit(combinedText, outgoing)
            return
        }

        let outgoingText: String
        if let skill = activeSkill {
            outgoingText = rawText.isEmpty ? "/skill \(skill.name)" : "/skill \(skill.name) \(rawText)"
        } else {
            outgoingText = rawText
        }
        onSubmit(outgoingText, outgoing)
    }

    private var sendOrStopButton: some View {
        Group {
            if store.isRunning {
                // Web parity: `bg-crimson/15 hover:bg-crimson/25 rounded-xl`.
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.crimson)
                        .frame(width: 32, height: 32)
                        .background(
                            palette.crimson.opacity(isStopHovered ? 0.25 : 0.15),
                            in: RoundedRectangle(cornerRadius: 12)
                        )
                }
                .buttonStyle(.wideHitPlain)
                .onHover { isStopHovered = $0 }
                .animation(.easeOut(duration: 0.12), value: isStopHovered)
                .help("中断生成 (Esc)")
            } else {
                // Web parity:
                // - code: `bg-amber text-terracotta-fg hover:opacity-90 shadow-xs`
                // - chat: `bg-terracotta hover:bg-terracotta-hover shadow-xs`
                // - disabled: `bg-surface-hover text-ink-dim opacity-50`.
                Button(action: submitDraft) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(canSend ? palette.terracottaFg : palette.inkDim)
                        .frame(width: 32, height: 32)
                        .background(
                            canSend
                                ? (store.mode == .code
                                    ? palette.amber
                                    : (isSendHovered ? palette.terracottaHover : palette.terracotta))
                                : palette.surfaceHover,
                            in: RoundedRectangle(cornerRadius: 12)
                        )
                        .opacity(
                            canSend
                                ? ((isSendHovered && store.mode == .code) ? 0.9 : 1.0)
                                : 0.5
                        )
                        .shadow(
                            color: .black.opacity(canSend ? 0.15 : 0),
                            radius: 1.5,
                            y: 1
                        )
                }
                .buttonStyle(.wideHitPlain)
                .onHover { isSendHovered = $0 }
                .disabled(!canSend)
                .animation(.easeOut(duration: 0.12), value: isSendHovered)
                .help("发送 (Enter)")
            }
        }
    }

    // MARK: - Status Strip

    private var statusStrip: some View {
        HStack {
            if store.isRunning {
                HStack(spacing: 8) {
                    StreamingDots(tint: store.mode == .code ? palette.amber : palette.terracotta)
                    (
                        Text("esc")
                            .fontWeight(.medium)
                            .foregroundStyle(palette.ink)
                        + Text(" interrupt")
                            .foregroundStyle(palette.inkMuted)
                    )
                    LiveTpsText(store: store, palette: palette)
                }
            }
        }
        .font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(palette.inkDim)
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Live tok/s readout. Reads `store.liveTps` in its own leaf so per-token
/// updates re-render only this tiny view, never the whole composer card
/// (same isolation strategy as the Web's `LiveTpsText`).
private struct LiveTpsText: View {
    @Bindable var store: OmniSessionStore
    let palette: ClaudePalette

    var body: some View {
        if store.liveTps > 0 {
            Text(" · \(String(format: "%.1f", store.liveTps)) tok/s")
                .foregroundStyle(palette.inkMuted)
        }
    }
}

/// Five-dot streaming pulse — the native counterpart of the Web's
/// `claude-dot` keyframe animation (0.9s cycle, 120ms stagger).
private struct StreamingDots: View {
    let tint: Color

    private let cycle: TimeInterval = 0.9
    private let stagger: TimeInterval = 0.12

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            HStack(spacing: 4) {
                ForEach(0..<5, id: \.self) { idx in
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(tint)
                        .frame(width: 5, height: 5)
                        .opacity(opacity(at: t, index: idx))
                }
            }
        }
    }

    private func opacity(at t: TimeInterval, index: Int) -> Double {
        let phase = ((t - stagger * Double(index)) / cycle)
            .truncatingRemainder(dividingBy: 1)
        let clamped = phase < 0 ? phase + 1 : phase
        return 0.25 + 0.75 * sin(.pi * clamped)
    }
}

/// Listening-state crimson dot — the native counterpart of the Web mic
/// button's `animate-pulse` red dot (1s ease cycle).
private struct MicPulseDot: View {
    let tint: Color

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
            let phase = timeline.date.timeIntervalSinceReferenceDate
                .truncatingRemainder(dividingBy: 1.0)
            Circle()
                .fill(tint)
                .frame(width: 5, height: 5)
                .opacity(0.35 + 0.65 * abs(sin(.pi * phase)))
        }
    }
}

/// Quiet icon button that lights up its rounded tile on hover — used by the
/// composer's `+` attachment button (Web: `hover:bg-surface-hover`).
private struct ComposerIconButtonStyle: ButtonStyle {
    let palette: ClaudePalette
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                (isHovered && !configuration.isPressed) ? palette.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: 12)
            )
            .foregroundStyle(isHovered ? palette.ink : palette.inkDim)
            .onHover { isHovered = $0 }
            .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}
