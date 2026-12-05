import AgentCoreKit
import AppKit
import SwiftUI

extension MastraInspectorPanel {

    // MARK: - 3. RAG Knowledge Base Tab

    var ragView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                // Ingest Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("本地知识库（@mastra/rag）")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("\(ragStats.documentCount) 篇文档 · \(ragStats.chunkCount) 个 pgvector 切片")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Button {
                            withAnimation(.easeInOut(duration: 0.14)) { showTextIngest.toggle() }
                        } label: {
                            Text(showTextIngest ? "收起" : "+ 文本")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(palette.inkMuted)
                        }
                        .buttonStyle(.wideHitPlain)

                        Button {
                            Task { await loadRagDocuments() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                    }

                    HStack(spacing: 6) {
                        TextField("输入本地文件或目录路径...", text: $ragPathInput)
                            .textFieldStyle(.plain)
                            .font(.system(size: 11.5, design: .monospaced))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await ingestRagPath() } }

                        Button {
                            pickLocalPathWithOpenPanel()
                        } label: {
                            Image(systemName: "folder")
                                .font(.system(size: 12))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 28, height: 28)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("选择本地文件或目录")

                        Button {
                            Task { await ingestRagPath() }
                        } label: {
                            Text(ingestingRag ? "索引中" : "入库")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(ingestingRag || ragPathInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if showTextIngest {
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("文档标题（如：项目约定）", text: $ragNoteTitle)
                                .textFieldStyle(.plain)
                                .font(.system(size: 12))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                            TextEditor(text: $ragNoteContent)
                                .font(.system(size: 11.5, design: .monospaced))
                                .scrollContentBackground(.hidden)
                                .padding(6)
                                .frame(height: 88)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                            HStack {
                                Spacer()
                                Button {
                                    Task { await ingestRagText() }
                                } label: {
                                    Text(ingestingRag ? "入库中..." : "切分并入库")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                                }
                                .buttonStyle(.wideHitPlain)
                                .disabled(ingestingRag || ragNoteContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .padding(8)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                    }

                    if let banner = ragBanner {
                        Text(banner)
                            .font(.system(size: 11))
                            .foregroundStyle(palette.sage)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(palette.sage.opacity(0.1), in: RoundedRectangle(cornerRadius: 7))
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Hybrid Search
                VStack(alignment: .leading, spacing: 8) {
                    Text("混合语义检索")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    HStack(spacing: 6) {
                        TextField("检索知识库文档片段...", text: $ragQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await searchRag() } }

                        Button {
                            Task { await searchRag() }
                        } label: {
                            Text(searchingRag ? "检索中" : "检索")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(searchingRag || ragQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !ragHits.isEmpty {
                        VStack(spacing: 8) {
                            ForEach(ragHits) { hit in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text("\(hit.title) #\(hit.chunkIndex)")
                                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Spacer()
                                        Text(String(format: "%.1f%%", hit.similarity * 100))
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .foregroundStyle(palette.amber)
                                    }
                                    Text(hit.content)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(palette.inkMuted)
                                        .lineLimit(4)
                                        .textSelection(.enabled)
                                }
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    } else if ragSearchedOnce && !searchingRag {
                        Text("未检索到相关文档片段")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 8)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Indexed Documents List
                VStack(alignment: .leading, spacing: 8) {
                    Text("已索引文档 (\(ragDocuments.count))")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    if loadingRag && ragDocuments.isEmpty {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                    } else if ragDocuments.isEmpty {
                        Text("知识库为空，可在上方选择目录或录入文本")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    } else {
                        VStack(spacing: 6) {
                            ForEach(ragDocuments) { doc in
                                HStack(spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(doc.title)
                                                .font(.system(size: 12, weight: .medium))
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
                                            Text("\(doc.chunkCount) 切片")
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(palette.inkMuted)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(palette.surfaceHover, in: Capsule())
                                        }
                                        Text(doc.source)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                    }
                                    Spacer()
                                    Button {
                                        Task { await deleteRagDocument(doc.id) }
                                    } label: {
                                        Image(systemName: "trash")
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkDim)
                                    }
                                    .buttonStyle(.wideHitPlain)
                                    .help("从知识库移除")
                                }
                                .padding(8)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
            }
            .padding(12)
        }
    }
    func loadRagDocuments() async {
        loadingRag = true
        defer { loadingRag = false }
        do {
            let data = try await store.client.listRagDocuments(limit: 100)
            ragStats = data.stats
            ragDocuments = data.documents
        } catch {
            panelError = "加载知识库失败：\(error.localizedDescription)"
        }
    }

    private func pickLocalPathWithOpenPanel() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "选择入库"
        panel.message = "选择要导入到 Matrix RAG 知识库的本地文件或目录"
        if panel.runModal() == .OK, let url = panel.url {
            ragPathInput = url.path
        }
    }

    private func ingestRagPath() async {
        let path = ragPathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return }
        ingestingRag = true
        ragBanner = nil
        panelError = nil
        defer { ingestingRag = false }
        do {
            let res = try await store.client.ingestRagPath(path: path)
            ragBanner = "入库完成：新增/更新 \(res.indexedCount) 篇，跳过 \(res.skippedCount) 篇，共 \(res.totalChunks) 切片"
            await loadRagDocuments()
        } catch {
            panelError = "导入路径失败：\(error.localizedDescription)"
        }
    }

    private func ingestRagText() async {
        let content = ragNoteContent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { return }
        ingestingRag = true
        ragBanner = nil
        panelError = nil
        defer { ingestingRag = false }
        let title = ragNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await store.client.ingestRagText(
                title: title.isEmpty ? "快速笔记" : title,
                content: content
            )
            ragBanner = res.skipped
                ? "内容未变化，已跳过（\(res.chunkCount) 切片）"
                : "已入库「\(res.document.title)」（\(res.chunkCount) 切片）"
            ragNoteTitle = ""
            ragNoteContent = ""
            showTextIngest = false
            await loadRagDocuments()
        } catch {
            panelError = "文本入库失败：\(error.localizedDescription)"
        }
    }

    private func searchRag() async {
        let q = ragQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        searchingRag = true
        panelError = nil
        defer { searchingRag = false }
        do {
            ragHits = try await store.client.queryRag(query: q, topK: 5)
            ragSearchedOnce = true
        } catch {
            panelError = "知识库检索失败：\(error.localizedDescription)"
        }
    }

    private func deleteRagDocument(_ id: String) async {
        panelError = nil
        do {
            try await store.client.deleteRagDocument(id: id)
            await loadRagDocuments()
        } catch {
            panelError = "删除文档失败：\(error.localizedDescription)"
        }
    }

}
