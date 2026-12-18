import AgentCoreKit
import SwiftUI

/// Reusable empty-state hero layout shared by the main workbench and the
/// floating launcher. Callers supply their own composer and prompt dispatch so
/// launcher-only context capture and main-window error placement stay intact.
struct WorkbenchHeroView<Composer: View>: View {
    let store: OmniSessionStore
    let palette: ClaudePalette
    let showsInlineError: Bool
    let onQuickPrompt: (WorkbenchQuickPrompt) -> Void
    @ViewBuilder let composer: () -> Composer

    var body: some View {
        VStack(spacing: 22) {
            Spacer()

            WorkbenchHeroHeader(palette: palette)

            composer()
                .frame(maxWidth: 680)
                .padding(.horizontal, 24)

            WorkbenchQuickPromptBar(
                palette: palette,
                prompts: WorkbenchDefaults.quickPrompts,
                onSelect: onQuickPrompt
            )

            if showsInlineError, let errorText = store.lastError, !errorText.isEmpty {
                WorkbenchErrorBanner(store: store, message: errorText, palette: palette)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 6)
                    .frame(maxWidth: 680)
            }

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension MainWorkbenchView {
    var centeredHeroView: some View {
        WorkbenchHeroView(
            store: store,
            palette: palette,
            showsInlineError: true,
            onQuickPrompt: { item in
                Task { await store.sendPrompt(item.prompt) }
            },
            composer: { composerCard(isHero: true) }
        )
    }
}
