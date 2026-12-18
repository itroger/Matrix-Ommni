import AgentCoreKit
import AppKit
import SwiftUI

/// Translucent vibrancy Spotlight-style floating launcher (`⌥Space` Chat / `⌥⇧Space` Code).
///
/// The transcript surface reuses the SAME WKWebView rendering component as
/// the main workbench (`MarkdownSessionWebView` + the shared markdown
/// kernel), but mounted on its own independent `MarkdownWebBridge` instance
/// injected via the SwiftUI environment — a separate WebContent process
/// and JS context, so the launcher transcript stays fully isolated.
public struct LauncherView: View {
    @Bindable var store: OmniSessionStore
    let capturedContext: PromptContext?
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void
    /// Restores the floating panel after a modal dialog (workspace
    /// NSOpenPanel) closes — the panel stays keyable but not key while a
    /// modal runs, so it must be re-fronted without rebuilding content.
    let onPanelReveal: () -> Void

    @AppStorage("matrix-mac-theme") private var preferredTheme: String = "dark"
    @State private var draft: String = ""

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    private var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    private var accent: Color {
        store.mode == .code ? palette.amber : palette.terracotta
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            transcriptArea

            WorkbenchPendingBanners(store: store, palette: palette, compact: true)

            // Mirrors the main workbench: while the transcript is empty the
            // composer lives centered inside the hero home page
            // (`emptyState`), so no bottom composer strip is mounted — it
            // only appears once a session has messages, matching
            // `MainWorkbenchView.mainStage`.
            if !store.transcript.isEmpty {
                composerSection
            }
        }
        // One continuous surface for the whole panel interior — the same
        // `canvas` tint the composer strip uses, applied flat across the
        // entire content area. The webview page background is transparent
        // (bridge `translucentBackground`), so the streaming transcript
        // sits on this exact color and reads seamless with the composer
        // below it — no divider, no gradient step.
        .background(palette.canvas.opacity(0.18))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(
                    LinearGradient(
                        colors: [
                            .white.opacity(activeScheme == .dark ? 0.16 : 0.5),
                            palette.border.opacity(0.55)
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 1
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        // The launcher is an `NSHostingView` inside a borderless `NSPanel` —
        // not a SwiftUI window presentation — so `.preferredColorScheme` is a
        // no-op here. Force the scheme into the environment instead, so the
        // transcript `MarkdownSessionWebView` picks it up and pushes
        // `setTheme` to its bridge, keeping the WKWebView's markdown theme in
        // lockstep with `matrix-mac-theme` (and the native palette above).
        .environment(\.colorScheme, activeScheme)
        .preferredColorScheme(activeScheme)
        .frame(width: 720, height: 560)
        .animation(.easeOut(duration: 0.18), value: store.pendingApprovals.count)
        .animation(.easeOut(duration: 0.18), value: store.pendingForms.count)
        .animation(.easeOut(duration: 0.18), value: store.lastError)
        .animation(.easeInOut(duration: 0.18), value: store.mode)
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                MatrixLogoView(size: 18, ink: palette.ink, accent: accent)
                Text("MATRIX")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .tracking(2)
                    .foregroundStyle(palette.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Matrix Agent")

            if let app = capturedContext?.activeApp {
                contextBadge(app)
            }

            Spacer(minLength: 8)
            // Both modes keep their model selector inside the composer card
            // (matching the Web workbench); the header stays free of it.

            HStack(spacing: 2) {
                headerButton("square.and.pencil", help: "新建对话") {
                    store.startNewSession()
                }
                headerButton("arrow.up.left.and.arrow.down.right", help: "在主窗口打开", action: onOpenMainWindow)
                headerButton("xmark", help: "收起 (Esc)", action: onDismiss)
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 54)
        // The header doubles as the drag handle for the borderless panel.
        // The SwiftUI hosting tree swallows mouse events, so
        // `isMovableByWindowBackground` never sees a "background" click —
        // instead route empty-header clicks to a native drag surface.
        .background(palette.canvas.opacity(0.12).allowsHitTesting(false))
        .background(WindowDragSurface())
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.border.opacity(0.7))
                .frame(height: 1)
        }
    }

    private func contextBadge(_ app: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "app.fill")
                .font(.system(size: 9))
            Text(app)
                .lineLimit(1)
        }
        .font(.system(size: 10.5, weight: .medium))
        .foregroundStyle(palette.inkMuted)
        .padding(.horizontal, 8)
        .frame(height: 24)
        .background(palette.surface.opacity(0.6), in: Capsule())
        .overlay(Capsule().strokeBorder(palette.border.opacity(0.8), lineWidth: 0.7))
        .frame(maxWidth: 130)
        .help("上下文来自 \(app)")
    }

    private func headerButton(_ icon: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.inkMuted)
                .frame(width: 28, height: 28)
                .background(palette.surfaceHover.opacity(0.001), in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(LauncherHeaderButtonStyle(palette: palette))
        .help(help)
        .accessibilityLabel(help)
    }

    /// Conversation surface — the SAME WKWebView rendering component the
    /// main workbench uses, driven by the launcher's independent bridge.
    private var transcriptArea: some View {
        Group {
            if store.transcript.isEmpty {
                emptyState
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                WorkbenchTranscriptSurface(
                    store: store,
                    onRecall: { recalled in
                        draft = recalled
                    }
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Home page — shared with the main workbench hero; quick prompts still
    /// route through `submit` so the launcher keeps its captured front-app context.
    private var emptyState: some View {
        WorkbenchHeroView(
            store: store,
            palette: palette,
            showsInlineError: false,
            onQuickPrompt: { item in
                submit(text: item.prompt, attachments: [])
            },
            composer: { composerCard }
        )
    }

    private var composerSection: some View {
        VStack(spacing: 7) {
            composerCard
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 11)
        // No divider and no extra background here: the panel interior is
        // one flat `canvas` surface (see the body background), so the
        // composer blends into the (transparent) transcript area above.
    }

    /// Both modes mount the exact same full composer card as the main
    /// workbench (chat: stacked card with attachments + model picker +
    /// status strip; code: workspace picker + model picker + status strip).
    private var composerCard: some View {
        let pickWorkspace: () -> Void = { pickWorkspaceDirectory() }
        return ClaudeComposerCard(
            store: store,
            draft: $draft,
            palette: palette,
            isDark: activeScheme == .dark,
            isHero: store.transcript.isEmpty,
            onSubmit: submit,
            onPickWorkspace: pickWorkspace,
            onModalReveal: onPanelReveal
        )
    }

    /// Same directory picker as the main workbench; re-fronts the borderless
    /// panel after the modal NSOpenPanel closes.
    private func pickWorkspaceDirectory() {
        WorkbenchWorkspacePicker.present(store: store, onModalReveal: onPanelReveal)
    }

    private func submit(text: String, attachments: [ChatAttachment]) {
        guard !text.isEmpty || !attachments.isEmpty else { return }
        Task {
            await store.sendPrompt(text, context: capturedContext, attachments: attachments.isEmpty ? nil : attachments)
        }
    }
}

private struct LauncherHeaderButtonStyle: ButtonStyle {
    let palette: ClaudePalette
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                (isHovered || configuration.isPressed) ? palette.surfaceHover : Color.clear,
                in: RoundedRectangle(cornerRadius: 8)
            )
            .scaleEffect(configuration.isPressed ? 0.94 : 1)
            .onHover { isHovered = $0 }
            .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

/// Invisible native drag surface for the borderless launcher panel.
///
/// `FloatingPanelController` sets `isMovableByWindowBackground = true`, but
/// the panel's entire frame is covered by the `NSHostingView` SwiftUI tree,
/// which consumes every mouse event — so the window never receives a
/// "background" click to act on. A click on this plain `NSView` instead
/// starts an AppKit drag session (`performDrag(with:)`), which moves the
/// panel for as long as the button is held.
private struct WindowDragSurface: NSViewRepresentable {
    final class DragView: NSView {
        override func mouseDown(with event: NSEvent) {
            window?.performDrag(with: event)
        }
    }

    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
