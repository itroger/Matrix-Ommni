import AgentCoreKit
import SwiftUI

/// Centered modal for searching historical conversations by title or ID,
/// mirroring the Web workbench's `HistorySearchDialog`.
struct HistorySearchDialog: View {
    let sessions: [Session]
    let activeSessionId: String?
    let palette: ClaudePalette
    let onSelect: (String) -> Void
    let onClose: () -> Void

    @State private var query = ""
    @FocusState private var queryFocused: Bool

    private var results: [Session] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return sessions }
        return sessions.filter {
            $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
        }
    }

    var body: some View {
        ZStack {
            Color.black.opacity(0.45)
                .ignoresSafeArea()
                .onTapGesture { onClose() }

            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.inkDim)
                    TextField("搜索历史对话…", text: $query)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13.5))
                        .foregroundStyle(palette.ink)
                        .focused($queryFocused)
                    if query.isEmpty {
                        Text("ESC")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .overlay(
                                RoundedRectangle(cornerRadius: 5)
                                    .strokeBorder(palette.border, lineWidth: 1)
                            )
                    } else {
                        Button {
                            query = ""
                            queryFocused = true
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkDim)
                                .frame(width: 22, height: 22)
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("清空搜索")
                    }
                }
                .padding(.horizontal, 14)
                .frame(height: 48)

                Rectangle()
                    .fill(palette.border.opacity(0.8))
                    .frame(height: 1)

                if results.isEmpty {
                    Text(sessions.isEmpty ? "暂无对话记录" : "未找到匹配的对话")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkDim)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 2) {
                            ForEach(results) { session in
                                resultRow(session)
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 380)
                }
            }
            .frame(width: 520)
            .background(palette.surface, in: RoundedRectangle(cornerRadius: 16))
            .overlay(
                RoundedRectangle(cornerRadius: 16)
                    .strokeBorder(palette.borderStrong.opacity(0.8), lineWidth: 1)
            )
            .shadow(color: .black.opacity(0.35), radius: 30, y: 12)
            .padding(.top, 88)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .onAppear { queryFocused = true }
        // Esc carrier while the dialog is open.
        .background {
            Button { onClose() } label: { EmptyView() }
                .keyboardShortcut(.cancelAction)
                .opacity(0)
                .frame(width: 0, height: 0)
                .accessibilityHidden(true)
        }
    }

    private func resultRow(_ session: Session) -> some View {
        let active = session.id == activeSessionId
        return Button {
            onSelect(session.id)
        } label: {
            HStack {
                Text(session.title.isEmpty ? String(session.id.prefix(8)) : session.title)
                    .font(.system(size: 13, weight: active ? .medium : .regular))
                    .foregroundStyle(active ? palette.ink : palette.inkMuted)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .frame(height: 34)
            .frame(maxWidth: .infinity)
            .background(
                active ? palette.surfaceActive : Color.clear,
                in: RoundedRectangle(cornerRadius: 9)
            )
        }
        .buttonStyle(.wideHitPlain)
    }
}
