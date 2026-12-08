import AgentCoreKit
import SwiftUI

extension MastraInspectorPanel {

    // MARK: - 1. Memory Tab

    var memoryView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Working Memory Editor
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Working Memory（用户画像）")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("跨会话自动注入 Mastra Chat 上下文")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        if let banner = memoryBanner {
                            Text(banner)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.sage)
                        }
                        Button {
                            Task { await loadWorkingMemory() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("重新加载")

                        Button {
                            Task { await saveWorkingMemory() }
                        } label: {
                            Text(savingMemory ? "保存中..." : "保存")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(savingMemory || loadingMemory)
                    }

                    TextEditor(text: $workingMemory)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .frame(minHeight: 140, maxHeight: 200)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Semantic Recall Search
                VStack(alignment: .leading, spacing: 8) {
                    Text("pgvector 长期记忆语义检索")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text("2304 维余弦相似度跨会话召回历史事实与决策")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkDim)

                    HStack(spacing: 6) {
                        TextField("输入关键词或自然语言查询...", text: $memoryQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await searchMemories() } }

                        Button {
                            Task { await searchMemories() }
                        } label: {
                            Text(searchingMemory ? "检索中" : "检索")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(searchingMemory || memoryQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !memoryHits.isEmpty {
                        VStack(spacing: 8) {
                            ForEach(memoryHits) { hit in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(hit.kind)
                                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.inkMuted)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(palette.surfaceHover, in: Capsule())
                                        Text(hit.sourceMode)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                        Spacer()
                                        if let sim = hit.similarity {
                                            Text(String(format: "%.1f%%", sim * 100))
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(palette.amber)
                                        }
                                    }
                                    Text(hit.content)
                                        .font(.system(size: 12))
                                        .foregroundStyle(palette.ink)
                                        .textSelection(.enabled)
                                }
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    } else if memorySearchedOnce && !searchingMemory {
                        Text("未匹配到相关长期记忆")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
            }
            .padding(12)
        }
    }
    func loadWorkingMemory() async {
        loadingMemory = true
        defer { loadingMemory = false }
        do {
            workingMemory = try await store.client.getWorkingMemory()
        } catch {
            panelError = "加载 Working Memory 失败：\(error.localizedDescription)"
        }
    }

    private func saveWorkingMemory() async {
        savingMemory = true
        memoryBanner = nil
        panelError = nil
        defer { savingMemory = false }
        do {
            try await store.client.updateWorkingMemory(workingMemory)
            memoryBanner = "已同步"
        } catch {
            panelError = "保存失败：\(error.localizedDescription)"
        }
    }

    private func searchMemories() async {
        let q = memoryQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        searchingMemory = true
        panelError = nil
        defer { searchingMemory = false }
        do {
            memoryHits = try await store.client.searchMemories(query: q, limit: 8)
            memorySearchedOnce = true
        } catch {
            panelError = "语义检索失败：\(error.localizedDescription)"
        }
    }

}
