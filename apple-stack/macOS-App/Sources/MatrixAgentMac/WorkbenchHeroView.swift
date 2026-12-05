import AgentCoreKit
import SwiftUI

extension MainWorkbenchView {

    var centeredHeroView: some View {
        VStack(spacing: 22) {
            Spacer()

            VStack(spacing: 8) {
                HStack(spacing: 12) {
                    MatrixLogoView(size: 34, ink: palette.ink, accent: palette.terracotta)
                    Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                        .font(.system(size: 30, weight: .regular, design: .serif))
                        .foregroundStyle(palette.ink)
                }
                Text(
                    store.mode == .code
                        ? "Code 模式 · OpenCode 2.x 与本地工作区工具链"
                        : "Chat 模式 · Apple Silicon MLX 与 DeepSeek 直连统一路由"
                )
                .font(.system(size: 13))
                .foregroundStyle(palette.inkDim)
            }

            composerCard(isHero: true)
                .frame(maxWidth: 680)
                .padding(.horizontal, 24)

            HStack(spacing: 8) {
                ForEach(quickPrompts.filter { $0.mode == store.mode }, id: \.label) { item in
                    Button {
                        Task { await store.sendPrompt(item.prompt) }
                    } label: {
                        Text(item.label)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.inkMuted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(palette.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.border, lineWidth: 1))
                    }
                    .buttonStyle(.wideHitPlain)
                }
            }

            if let errorText = store.lastError, !errorText.isEmpty {
                errorBanner(errorText)
                    .frame(maxWidth: 680)
            }

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    func approvalBanner(_ request: ApprovalRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(palette.amber)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(request.summary)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(2)
            }
            Spacer()
            Button("拒绝") {
                Task { await store.replyApproval(request.id, decision: .deny) }
            }
            .buttonStyle(.bordered)
            Button("允许一次") {
                Task { await store.replyApproval(request.id, decision: .approveOnce) }
            }
            .buttonStyle(.borderedProminent)
            .tint(palette.terracotta)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(palette.amber.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.amber.opacity(0.35), lineWidth: 1))
        .frame(maxWidth: 780)
        .padding(.horizontal, 24)
        .padding(.bottom, 6)
    }

    func errorBanner(_ errorText: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(palette.crimson)
            Text(errorText)
                .font(.system(size: 12))
                .foregroundStyle(palette.crimson)
                .lineLimit(2)
            Spacer()
            Button { store.lastError = nil } label: {
                Image(systemName: "xmark")
                    .font(.caption2)
                    .foregroundStyle(palette.inkDim)
            }
            .buttonStyle(.wideHitPlain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(palette.crimson.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        .padding(.horizontal, 24)
        .padding(.bottom, 6)
    }

}
