import AgentCoreKit
import SwiftUI

extension MastraInspectorPanel {

    // MARK: - 4. Agent Network Tab

    var networkView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Mastra Agent Network")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("路由协调器自动委派多位专家协作完成任务")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Text("\(networkAgents.count) 专家")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(palette.terracotta)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.terracotta.opacity(0.14), in: Capsule())
                    }

                    if loadingNetwork && networkAgents.isEmpty {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 10)
                    } else {
                        ForEach(networkAgents) { ag in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(ag.name)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                    Spacer()
                                    Text(ag.role)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(palette.inkDim)
                                }
                                Text(ag.capabilities.joined(separator: " · "))
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .padding(8)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Task Runner
                VStack(alignment: .leading, spacing: 8) {
                    Text("发起多智能体协作任务")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    TextEditor(text: $networkTaskInput)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.ink)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .frame(height: 76)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

                    HStack {
                        Text("自动采集 OTel Trace 与 Evals 评分")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                        Spacer()
                        Button {
                            Task { await runNetworkTask() }
                        } label: {
                            Text(runningNetwork ? "协作中..." : "启动协作")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(runningNetwork || networkTaskInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                if let res = networkResult {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(String(format: "总评 %.0f分", res.evaluation.scores.overall * 100))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(palette.sage)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(palette.sage.opacity(0.14), in: Capsule())
                            Text(String(format: "%.1fs · %@", Double(res.durationMs) / 1000.0, String(res.traceId.prefix(8))))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                            Spacer()
                            Button {
                                showNetworkTrace.toggle()
                            } label: {
                                Text(showNetworkTrace ? "收起轨迹" : "委派轨迹 (\(res.delegatedAgents.count))")
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.amber)
                            }
                            .buttonStyle(.wideHitPlain)
                        }

                        if !res.delegatedAgents.isEmpty {
                            HStack(spacing: 6) {
                                ForEach(res.delegatedAgents, id: \.self) { name in
                                    Text(name)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(palette.inkMuted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(palette.canvas, in: Capsule())
                                }
                            }
                        }

                        if showNetworkTrace && !res.interactionSummary.isEmpty {
                            ScrollView {
                                Text(res.interactionSummary)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                                    .padding(8)
                            }
                            .frame(maxHeight: 160)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }

                        ScrollView {
                            Text(res.finalAnswer)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                                .padding(10)
                        }
                        .frame(maxHeight: 280)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                    }
                    .padding(12)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
                }
            }
            .padding(12)
        }
    }
    func loadNetworkAgents() async {
        loadingNetwork = true
        defer { loadingNetwork = false }
        do {
            networkAgents = try await store.client.listNetworkAgents()
        } catch {
            panelError = "加载专家 Agent 失败：\(error.localizedDescription)"
        }
    }

    private func runNetworkTask() async {
        let task = networkTaskInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !task.isEmpty else { return }
        runningNetwork = true
        panelError = nil
        defer { runningNetwork = false }
        do {
            networkResult = try await store.client.runNetworkTask(
                task: task,
                modelTier: store.currentModelTier
            )
        } catch {
            panelError = "多智能体协作失败：\(error.localizedDescription)"
        }
    }

}
