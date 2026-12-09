#if os(iOS)
import AgentCoreKit
#if canImport(MatrixActivityShared)
import MatrixActivityShared
#endif
import SwiftUI
import UIKit

/// APNs registration lifecycle for the SwiftUI app: registers for remote
/// notifications at launch and forwards tokens to the shared notification
/// manager, which uploads them to the agent server. The server delivers
/// approval events (and live-activity updates) over APNs while the app is
/// suspended and the SSE stream is gone.
@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate {
    private var pendingDeviceToken: Data?

    var notifications: ApprovalNotificationManager? {
        didSet {
            if let token = pendingDeviceToken, let notifications {
                pendingDeviceToken = nil
                notifications.registerDeviceToken(token)
            }
        }
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        application.registerForRemoteNotifications()
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        if let notifications {
            notifications.registerDeviceToken(deviceToken)
        } else {
            pendingDeviceToken = deviceToken
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // No Apple Push certificate / simulator: SSE + local notifications
        // keep working in the foreground; the limitation is surfaced by the
        // server-side push registration just never happening.
        NSLog("APNs registration failed: \(error.localizedDescription)")
    }
}

@main
struct MatrixAgentIOSApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var store = OmniSessionStore(
        configuration: ServerConnectionSettings.launchConfiguration,
        platform: .ios
    )
    @State private var liveActivity = MatrixLiveActivityManager()
    @State private var notifications = ApprovalNotificationManager()

    var body: some Scene {
        WindowGroup {
            MatrixIOSWorkbenchView(
                store: store,
                liveActivity: liveActivity,
                onServerReconfigured: {
                    notifications.uploadTokens()
                }
            )
                .onAppear {
                    notifications.configure(store: store)
                    appDelegate.notifications = notifications
                    notifications.onLiveActivityToken = { token in
                        uploadPushTokens(liveActivityToken: token)
                    }
                    liveActivity.onPushTokenAvailable = { token in
                        notifications.registerLiveActivityToken(token)
                    }
                    store.start()
                    Task { await notifications.drainOutbox() }
                }
                .onChange(of: store.pendingApprovals) { _, approvals in
                    // Mirror the authoritative approval list into the
                    // notification center: post a banner for the newest
                    // request, and retract banners whose approvals were
                    // resolved (from any client), expired or aborted.
                    notifications.clearDeliveredNotifications(forPendingApprovals: approvals)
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
                    } else {
                        Task {
                            await liveActivity.startOrUpdate(
                                sessionTitle: store.activeSession?.title ?? "Matrix Agent",
                                statusLabel: "空闲",
                                activeTool: nil,
                                requiresApproval: false,
                                mode: store.mode
                            )
                        }
                    }
                }
                .onChange(of: scenePhase) { _, phase in
                    // Returning to the foreground is the main outbox drain
                    // opportunity: anything a suspended notification handler
                    // could not confirm gets replayed here.
                    if phase == .active {
                        Task { await notifications.drainOutbox() }
                    }
                }
        }
    }

    /// Uploads (or refreshes) the APNs tokens with the agent server. Failures
    /// are non-fatal: the next token refresh or foreground activation retries.
    private func uploadPushTokens(liveActivityToken: Data? = nil) {
        guard let deviceToken = notifications.currentDeviceToken else { return }
        Task {
            try? await store.client.registerPushTokens(
                deviceToken: deviceToken,
                liveActivityToken: liveActivityToken ?? notifications.currentLiveActivityToken
            )
        }
    }
}
#endif
