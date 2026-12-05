import AgentCoreKit
import SwiftUI

extension MastraInspectorPanel {

    // MARK: - 2. Workflows Tab

    var workflowsView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if loadingWorkflows && workflows.isEmpty {
                    ProgressView("加载 Mastra 工作流...")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                } else {
                    ForEach(workflows) { wf in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(wf.name)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(palette.ink)
                                        if wf.supportsSuspendResume {
                                            Text("审批挂起")
                                                .font(.system(size: 10, weight: .medium))
                                                .foregroundStyle(palette.amber)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(palette.amber.opacity(0.14), in: Capsule())
                                        }
                                    }
                                    Text(wf.description)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(palette.inkDim)
                                }
                                Spacer(minLength: 8)
                                Button {
                                    Task { await runWorkflow(wf) }
                                } label: {
                                    Text(runningWorkflowId == wf.id ? "运行中..." : "运行")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                                }
                                .buttonStyle(.wideHitPlain)
                                .disabled(runningWorkflowId != nil || resumingWorkflow)
                            }
                        }
                        .padding(12)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
                    }
                }

                if let run = lastWorkflowRun {
                    workflowResultCard(run)
                }
            }
            .padding(12)
        }
    }

    @ViewBuilder
    private func workflowResultCard(_ run: WorkflowRunResult) -> some View {
        let isSuspended = run.status == "suspended"
        let isFailed = run.status == "failed"
        let previewText = run.suspendPayload?.briefingPreview
            ?? run.result?.briefingMarkdown
            ?? run.result?.reportMarkdown

        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(run.workflowId)
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.ink)
                Text(isSuspended ? "等待人工确认" : (isFailed ? "执行失败" : "已完成"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(isSuspended ? palette.amber : (isFailed ? palette.crimson : palette.sage))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        (isSuspended ? palette.amber : (isFailed ? palette.crimson : palette.sage)).opacity(0.14),
                        in: Capsule()
                    )
                Spacer()
                Text(String(run.runId.prefix(8)))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
            }

            if isSuspended {
                VStack(alignment: .leading, spacing: 8) {
                    Text(run.suspendPayload?.message ?? "工作流已挂起，请确认是否继续执行下一步。")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.ink)

                    TextField("Apple Notes 标题", text: $customNoteTitle)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                    HStack(spacing: 8) {
                        Button {
                            Task { await resumeWorkflow(approved: true) }
                        } label: {
                            Text(resumingWorkflow ? "恢复中..." : "确认写入 Apple Notes")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(resumingWorkflow)

                        Button {
                            Task { await resumeWorkflow(approved: false) }
                        } label: {
                            Text("仅保留预览")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(resumingWorkflow)
                    }
                }
                .padding(10)
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.amber.opacity(0.45), lineWidth: 1))
            }

            if let output = run.result, run.status == "success" {
                HStack(spacing: 8) {
                    if let savedNotes = output.savedToNotes {
                        Text("Apple Notes: \(savedNotes ? "已写入" : "未写入")")
                            .font(.system(size: 10.5))
                            .foregroundStyle(savedNotes ? palette.sage : palette.inkDim)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.canvas, in: Capsule())
                    }
                    if let savedMem = output.savedToMemory {
                        Text("长期记忆: \(savedMem ? "已归档" : "未归档")")
                            .font(.system(size: 10.5))
                            .foregroundStyle(savedMem ? palette.sage : palette.inkDim)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.canvas, in: Capsule())
                    }
                }
            }

            if let err = run.error {
                Text(err)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.crimson)
            }

            if let preview = previewText, !preview.isEmpty {
                ScrollView {
                    Text(preview)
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
        }
        .padding(12)
        .background(isSuspended ? palette.amber.opacity(0.06) : palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(isSuspended ? palette.amber.opacity(0.5) : palette.border, lineWidth: 1)
        )
    }
    func loadWorkflows() async {
        loadingWorkflows = true
        defer { loadingWorkflows = false }
        do {
            workflows = try await store.client.listWorkflows()
        } catch {
            panelError = "加载工作流失败：\(error.localizedDescription)"
        }
    }

    private func runWorkflow(_ wf: WorkflowSummary) async {
        runningWorkflowId = wf.id
        panelError = nil
        defer { runningWorkflowId = nil }
        do {
            let res = try await store.client.runWorkflow(
                id: wf.id,
                modelTier: store.currentModelTier,
                autoSave: wf.id == "daily-briefing" ? false : nil,
                workspacePath: wf.id == "workspace-audit" && !store.workspacePath.isEmpty ? store.workspacePath : nil
            )
            lastWorkflowRun = res
            if let suggested = res.suspendPayload?.suggestedTitle {
                customNoteTitle = suggested
            }
        } catch {
            panelError = "执行工作流失败：\(error.localizedDescription)"
        }
    }

    private func resumeWorkflow(approved: Bool) async {
        guard let run = lastWorkflowRun else { return }
        resumingWorkflow = true
        panelError = nil
        defer { resumingWorkflow = false }
        let stepId = run.suspendedSteps?.first?.first ?? "save-to-notes"
        let title = customNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            lastWorkflowRun = try await store.client.resumeWorkflow(
                id: run.workflowId,
                runId: run.runId,
                stepId: stepId,
                approved: approved,
                customTitle: title.isEmpty ? nil : title
            )
        } catch {
            panelError = "恢复工作流失败：\(error.localizedDescription)"
        }
    }

}
