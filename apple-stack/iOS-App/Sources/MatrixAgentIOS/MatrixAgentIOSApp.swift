#if os(iOS)
import AgentCoreKit
#if canImport(MatrixActivityShared)
import MatrixActivityShared
#endif
import SwiftUI

@main
struct MatrixAgentIOSApp: App {
    @State private var store = OmniSessionStore(
        configuration: ServerConnectionSettings.launchConfiguration,
        platform: .ios
    )
    @State private var liveActivity = MatrixLiveActivityManager()
    @State private var notifications = ApprovalNotificationManager()

    var body: some Scene {
        WindowGroup {
            MatrixIOSWorkbenchView(store: store, liveActivity: liveActivity)
                .onAppear {
                    notifications.configure(store: store)
                    store.start()
                }
                .onChange(of: store.pendingApprovals) { _, approvals in
                    if let latest = approvals.last {
                        notifications.postApprovalNotification(for: latest)
                        Task {
                            await liveActivity.startOrUpdate(
                                sessionTitle: store.activeSession?.title ?? "Matrix Agent",
                                statusLabel: "等待审批：\(latest.toolName)",
                                activeTool: latest.toolName,
                                requiresApproval: true,
                                mode: store.mode
                            )
                        }
                    }
                }
        }
    }
}
#endif
