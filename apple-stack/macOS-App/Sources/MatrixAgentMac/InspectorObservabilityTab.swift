import AgentCoreKit
import SwiftUI

extension SettingsDialog {

    // MARK: - 5. Observability Tab (Evals + OTel)

    var observabilityView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                // Evals Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Mastra Evals 质量评估")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("累计评估 \(evalsSummary?.totalRuns ?? 0) 次")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Button {
                            Task { await loadObservability() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                    }

                    if loadingObservability && evalsSummary == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 10)
                    } else {
                        let avg = evalsSummary?.averages
                        HStack(spacing: 6) {
                            metricTile("综合", value: avg?.overall ?? 0)
                            metricTile("相关性", value: avg?.relevancy ?? 0)
                            metricTile("完整性", value: avg?.completeness ?? 0)
                            metricTile("安全性", value: avg?.safety ?? 0)
                        }

                        if let recent = evalsSummary?.recent, !recent.isEmpty {
                            VStack(spacing: 6) {
                                ForEach(recent.prefix(6)) { item in
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack {
                                            Text(item.source)
                                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                                .foregroundStyle(item.source == "network" ? palette.terracotta : palette.inkMuted)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(palette.surfaceHover, in: Capsule())
                                            Text(String(format: "综合 %.0f%%", item.scores.overall * 100))
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(palette.sage)
                                            Spacer()
                                            Text(String(format: "相关 %.0f%% · 完整 %.0f%%", item.scores.relevancy * 100, item.scores.completeness * 100))
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(palette.inkDim)
                                        }
                                        Text(item.inputPreview)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkMuted)
                                            .lineLimit(1)
                                    }
                                    .padding(8)
                                    .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                                }
                            }
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // OTel Telemetry Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("OpenTelemetry 链路追踪")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("\(telemetrySummary?.totalSpans ?? 0) Spans · 均耗 \(telemetrySummary?.avgDurationMs ?? 0)ms · 错误 \(telemetrySummary?.errorCount ?? 0)")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Text(telemetrySummary?.otlpEndpoint != nil ? "OTLP" : "Local OTel")
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(palette.sage)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.sage.opacity(0.14), in: Capsule())
                    }

                    if telemetrySpans.isEmpty {
                        Text("暂无链路记录，发起对话或协作后自动采集")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    } else {
                        VStack(spacing: 6) {
                            ForEach(telemetrySpans.prefix(12)) { span in
                                HStack {
                                    Circle()
                                        .fill(span.status == "success" ? palette.sage : palette.crimson)
                                        .frame(width: 6, height: 6)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(span.name)
                                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Text("trace \(String(span.traceId.prefix(12)))")
                                            .font(.system(size: 9.5, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                    }
                                    Spacer()
                                    Text("\(Int(span.durationMs))ms")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(palette.amber)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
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

    private func metricTile(_ label: String, value: Double) -> some View {
        VStack(spacing: 2) {
            Text(String(format: "%.0f%%", value * 100))
                .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(palette.ink)
            Text(label)
                .font(.system(size: 10))
                .foregroundStyle(palette.inkDim)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
    }
    func loadObservability() async {
        loadingObservability = true
        defer { loadingObservability = false }
        do {
            async let evalsReq = store.client.getEvalsSummary(limit: 20)
            async let tracesReq = store.client.getTelemetryTraces(limit: 30)
            evalsSummary = try await evalsReq
            let traces = try await tracesReq
            telemetrySummary = traces.summary
            telemetrySpans = traces.spans
        } catch {
            panelError = "加载观测数据失败：\(error.localizedDescription)"
        }
    }

}
