#if os(iOS)
import AgentCoreKit
import Foundation
import UserNotifications

/// Registers Lock-Screen Actionable Notifications (`APPROVE_ONCE` / `APPROVE_SESSION` / `DENY`)
/// so high-risk OpenCode / Mastra tool approvals can be resolved directly from the iPhone lock screen.
///
/// Delivery architecture: while the app is foreground/connected the SSE bus drives in-app state and
/// this manager mirrors new approvals into local notifications; when the app is suspended the server
/// delivers the same category over APNs instead (device token registration happens via the agent
/// server's push registration endpoint — see `MatrixAgentIOSApp`).
///
/// Reliability: the action handler keeps the process alive only while it is awaited, so
/// `didReceive` awaits the HTTP submit directly (no fire-and-forget `Task`) and retries transient
/// failures. Any decision that could not be confirmed is persisted to an on-disk outbox and re-sent
/// on next launch/foreground via `drainOutbox()`.
private enum ApprovalNotificationIDs {
    static let categoryIdentifier = "MATRIX_TOOL_APPROVAL"
    static let approveOnceActionID = "APPROVE_ONCE"
    static let approveSessionActionID = "APPROVE_SESSION"
    static let denyActionID = "DENY"
}

@MainActor
final class ApprovalNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    private weak var store: OmniSessionStore?
    private let outbox: ApprovalDecisionOutbox

    // MARK: - APNs token plumbing

    /// Latest APNs device token (nil until registration succeeds).
    private(set) var currentDeviceToken: Data?
    /// Latest live-activity push token, delivered via `onLiveActivityToken`.
    private(set) var currentLiveActivityToken: Data?
    /// Fired whenever a live-activity push token (re)appears, so the app can
    /// upload the pair to the agent server.
    var onLiveActivityToken: ((Data) -> Void)?

    /// Extra attempts (beyond the first) inside a single notification action handler.
    private static let inHandlerRetryCount = 2

    init(outbox: ApprovalDecisionOutbox = ApprovalDecisionOutbox()) {
        self.outbox = outbox
        super.init()
    }

    /// Called by `AppDelegate.didRegisterForRemoteNotificationsWithDeviceToken`.
    /// Keeps the token and uploads it to the agent server.
    func registerDeviceToken(_ token: Data) {
        currentDeviceToken = token
        uploadTokens()
    }

    /// Called by the live-activity manager when its push token becomes
    /// available (activity (re)started with `pushType: .push`).
    func registerLiveActivityToken(_ token: Data) {
        currentLiveActivityToken = token
        onLiveActivityToken?(token)
    }

    func uploadTokens() {
        guard let store, let deviceToken = currentDeviceToken else { return }
        Task {
            try? await store.client.registerPushTokens(
                deviceToken: deviceToken,
                liveActivityToken: currentLiveActivityToken
            )
        }
    }

    func configure(store: OmniSessionStore) {
        self.store = store
        if currentDeviceToken != nil {
            uploadTokens()
        }
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let approveOnce = UNNotificationAction(
            identifier: ApprovalNotificationIDs.approveOnceActionID,
            title: "允许一次",
            options: [.authenticationRequired]
        )
        let approveSession = UNNotificationAction(
            identifier: ApprovalNotificationIDs.approveSessionActionID,
            title: "本次会话信任",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: ApprovalNotificationIDs.denyActionID,
            title: "拒绝",
            options: [.destructive]
        )

        let category = UNNotificationCategory(
            identifier: ApprovalNotificationIDs.categoryIdentifier,
            actions: [approveOnce, approveSession, deny],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        center.setNotificationCategories([category])

        Task {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
    }

    // MARK: - Local notification mirroring (foreground / SSE-connected path)

    func postApprovalNotification(for request: ApprovalRequest) {
        let content = UNMutableNotificationContent()
        content.title = "Matrix Agent 需要审批"
        content.subtitle = "\(request.toolName) · 风险等级: \(request.riskLevel.rawValue.uppercased())"
        content.body = request.summary
        content.sound = .default
        content.categoryIdentifier = ApprovalNotificationIDs.categoryIdentifier
        content.userInfo = ["approvalId": request.id]

        let notificationRequest = UNNotificationRequest(
            identifier: "approval-\(request.id)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(notificationRequest)
    }

    /// Removes delivered notifications whose approval is no longer pending
    /// (resolved from any client, expired, or aborted).
    func clearDeliveredNotifications(
        forPendingApprovals approvals: [ApprovalRequest]
    ) {
        let pendingIDs = Set(approvals.map { $0.id })
        let center = UNUserNotificationCenter.current()
        Task {
            guard let delivered = try? await center.deliveredNotifications() else { return }
            let stale = delivered
                .map(\.request.identifier)
                .compactMap { identifier -> String? in
                    guard identifier.hasPrefix("approval-") else { return nil }
                    let approvalId = String(identifier.dropFirst("approval-".count))
                    return pendingIDs.contains(approvalId) ? nil : identifier
                }
            guard !stale.isEmpty else { return }
            center.removeDeliveredNotifications(withIdentifiers: stale)
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// The delegate's presence would silently suppress foreground banners by
    /// default; explicitly present them so the SSE-driven local notification
    /// is visible while the user is in the app (the in-app approval sheet is
    /// only shown for the active session; other sessions' approvals surface
    /// through the banner).
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        guard notification.request.content.categoryIdentifier == ApprovalNotificationIDs.categoryIdentifier else {
            return [.list, .sound]
        }
        return [.banner, .list, .sound]
    }

    /// Awaited end-to-end: the system grants the handler a short execution
    /// window only while this function has not returned. The decision is
    /// durably outboxed first, so even if every attempt fails (or the
    /// process is suspended mid-handler), the decision is replayed on next
    /// launch/foreground instead of being lost.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        guard let approvalId = response.notification.request.content.userInfo["approvalId"] as? String else {
            return
        }

        let decision: ApprovalDecision?
        switch response.actionIdentifier {
        case ApprovalNotificationIDs.approveOnceActionID:
            decision = .approveOnce
        case ApprovalNotificationIDs.approveSessionActionID:
            decision = .approveSession
        case ApprovalNotificationIDs.denyActionID:
            decision = .deny
        default:
            // Plain tap (UNNotificationDefaultActionIdentifier) or custom
            // dismiss: open the app's approval UI, no decision to submit.
            decision = nil
        }

        guard let decision else { return }

        await MainActor.run {
            self.outbox.record(approvalId: approvalId, decision: decision)
        }
        await self.drainOutbox(attemptLimit: Self.inHandlerRetryCount)
    }

    // MARK: - Outbox drain

    /// Replays every recorded-but-unconfirmed decision. `attemptLimit`
    /// bounds the in-handler retries (the notification action window is
    /// short); foreground drains use a single attempt per pending entry.
    func drainOutbox(attemptLimit: Int = 1) async {
        guard let store else { return }
        for entry in outbox.pendingEntries() {
            var confirmed = false
            for attempt in 0...max(0, attemptLimit - 1) {
                do {
                    _ = try await store.replyApprovalChecked(
                        entry.approvalId,
                        decision: entry.decision
                    )
                    confirmed = true
                    break
                } catch {
                    // 404/409: the server already resolved this request
                    // (another client, timeout, or abort). Confirmed either way.
                    if let apiError = error as? OmniAPIError,
                       apiError.statusCode == 404 || apiError.statusCode == 409 {
                        confirmed = true
                        break
                    }
                    if attempt < max(0, attemptLimit - 1) {
                        try? await Task.sleep(nanoseconds: 400_000_000)
                    }
                }
            }
            if confirmed {
                outbox.remove(approvalId: entry.approvalId)
            }
        }
    }
}

// MARK: - Durable outbox

/// Persists unconfirmed approval decisions so a notification action taken
/// right before the process is suspended is never silently lost. One JSON
/// file under Application Support; decisions are removed once the server
/// confirms them (2xx) or the request is already resolved (404/409).
struct ApprovalDecisionOutbox {
    struct Entry: Codable {
        let approvalId: String
        let decision: ApprovalDecision
        let recordedAt: Date
    }

    private let fileURL: URL

    init(filename: String = "approval-decision-outbox.json") {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?
            .appendingPathComponent("MatrixAgentIOS", isDirectory: true)
        if let dir {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        self.fileURL = dir?.appendingPathComponent(filename)
            ?? URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(filename)
    }

    func record(approvalId: String, decision: ApprovalDecision) {
        var entries = load()
        entries.removeAll { $0.approvalId == approvalId }
        entries.append(Entry(approvalId: approvalId, decision: decision, recordedAt: Date()))
        persist(entries)
    }

    func remove(approvalId: String) {
        var entries = load()
        let before = entries.count
        entries.removeAll { $0.approvalId == approvalId }
        if entries.count != before {
            persist(entries)
        }
    }

    func pendingEntries() -> [Entry] {
        // Drop entries older than the server-side approval timeout horizon:
        // after that the request is expired server-side and replay is moot.
        let horizon = Date().addingTimeInterval(-10 * 60)
        return load().filter { $0.recordedAt > horizon }
    }

    private func load() -> [Entry] {
        guard let data = try? Data(contentsOf: fileURL) else { return [] }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode([Entry].self, from: data)) ?? []
    }

    private func persist(_ entries: [Entry]) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        if let data = try? encoder.encode(entries) {
            try? data.write(to: fileURL, options: .atomic)
        }
    }
}
#endif
