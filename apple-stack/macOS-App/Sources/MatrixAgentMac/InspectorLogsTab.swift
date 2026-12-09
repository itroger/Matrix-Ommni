import AgentCoreKit
import SwiftUI

extension SettingsDialog {

    // MARK: - 6. Logs Section (agent-server console output, tailed from
    //          ~/Library/Logs/matrix-agent) — mirrors the Web LogsPanel.

    private static let logStreamLabels: [String: String] = [
        "combined": "全部 (脚本启动)",
        "stdout": "stdout",
        "stderr": "stderr",
    ]

    private static let logLineOptions = [200, 500, 1000, 2000]

    var logsView: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Stream picker + line window + auto-refresh controls
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("agent-server 控制台日志")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text(logsCatalog?.dir ?? "…")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer()

                Picker("日志流", selection: Binding(
                    get: { logsActiveStream ?? "" },
                    set: { newValue in
                        logsActiveStream = newValue.isEmpty ? nil : newValue
                        Task { await loadLogsTail() }
                    }
                )) {
                    ForEach(logsCatalog?.streams ?? [], id: \.id) { stream in
                        Text(Self.logStreamLabels[stream.id] ?? stream.id)
                            .tag(stream.id)
                    }
                }
                .frame(width: 150)
                .disabled(logsCatalog?.streams.isEmpty != false)

                Picker("行数", selection: $logsLineCount) {
                    ForEach(Self.logLineOptions, id: \.self) { option in
                        Text("\(option) 行").tag(option)
                    }
                }
                .frame(width: 90)
                .onChange(of: logsLineCount) { _, _ in
                    Task { await loadLogsTail() }
                }

                Toggle("自动刷新", isOn: $logsAutoRefresh)
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .font(.system(size: 11))

                Button {
                    Task { await loadLogs() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.wideHitPlain)
                .help("重新加载")
            }

            // Tail output — monospace console, follows the newest lines.
            ScrollViewReader { proxy in
                ScrollView {
                    Text(logsTail?.content ?? (loadingLogs ? "加载中…" : "暂无日志"))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(10)
                        .id("logs-tail-bottom")
                }
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                .onChange(of: logsTail?.content) { _, _ in
                    withAnimation { proxy.scrollTo("logs-tail-bottom", anchor: .bottom) }
                }
            }

            if let tail = logsTail {
                Text(
                    "\(tail.stream) · \(tail.lines) 行\(tail.truncated ? " · 已截断" : "") · \(ByteCountFormatter.string(fromByteCount: Int64(tail.sizeBytes), countStyle: .file))"
                )
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(palette.inkDim)
            }
        }
        .padding(12)
        // Background tail polling — keeps the console live without refetching
        // the catalog every tick (same contract as the Web panel).
        .task(id: logsAutoRefresh) {
            guard logsAutoRefresh else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard logsAutoRefresh, let stream = logsActiveStream else { continue }
                await loadLogsTail(stream: stream)
            }
        }
    }

    func loadLogs() async {
        loadingLogs = true
        defer { loadingLogs = false }
        do {
            let catalog = try await store.client.getLogsCatalog()
            logsCatalog = catalog
            if logsActiveStream == nil || !catalog.streams.contains(where: { $0.id == logsActiveStream }) {
                logsActiveStream = catalog.streams.first?.id
            }
            await loadLogsTail()
        } catch {
            panelError = "加载 agent-server 日志失败：\(error.localizedDescription)"
        }
    }

    func loadLogsTail(stream: String? = nil) async {
        guard let stream = stream ?? logsActiveStream else { return }
        do {
            logsTail = try await store.client.getLogTail(stream: stream, lines: logsLineCount)
        } catch {
            // Tail polling failures shouldn't wipe the already-loaded
            // console; catalog/refresh errors surface through `loadLogs`.
        }
    }
}
