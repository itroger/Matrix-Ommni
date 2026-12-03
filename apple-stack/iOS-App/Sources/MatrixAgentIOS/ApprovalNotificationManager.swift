#if os(iOS)
import AgentCoreKit
import Foundation
import UserNotifications

/// Registers Lock-Screen Actionable Notifications (`APPROVE_ONCE` / `APPROVE_SESSION` / `DENY`)
/// so high-risk OpenCode / Mastra tool approvals can be resolved directly from the iPhone lock screen.
@MainActor
public final class ApprovalNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    public static let categoryIdentifier = "MATRIX_TOOL_APPROVAL"
    public static let approveOnceActionID = "APPROVE_ONCE"
    public static let approveSessionActionID = "APPROVE_SESSION"
    public static let denyActionID = "DENY"

    private weak var store: OmniSessionStore?

    public func configure(store: OmniSessionStore) {
        self.store = store
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let approveOnce = UNNotificationAction(
            identifier: Self.approveOnceActionID,
            title: "允许一次",
            options: [.authenticationRequired]
        )
        let approveSession = UNNotificationAction(
            identifier: Self.approveSessionActionID,
            title: "本次会话信任",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: Self.denyActionID,
            title: "拒绝",
            options: [.destructive]
        )

        let category = UNNotificationCategory(
            identifier: Self.categoryIdentifier,
            actions: [approveOnce, approveSession, deny],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        center.setNotificationCategories([category])

        Task {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
    }

    public func postApprovalNotification(for request: ApprovalRequest) {
        let content = UNMutableNotificationContent()
        content.title = "Matrix Agent 需要审批"
        content.subtitle = "\(request.toolName) · 风险等级: \(request.riskLevel.rawValue.uppercased())"
        content.body = request.summary
        content.sound = .default
        content.categoryIdentifier = Self.categoryIdentifier
        content.userInfo = ["approvalId": request.id]

        let notificationRequest = UNNotificationRequest(
            identifier: "approval-\(request.id)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(notificationRequest)
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        guard let approvalId = response.notification.request.content.userInfo["approvalId"] as? String else {
            return
        }

        let decision: ApprovalDecision?
        switch response.actionIdentifier {
        case Self.approveOnceActionID:
            decision = .approveOnce
        case Self.approveSessionActionID:
            decision = .approveSession
        case Self.denyActionID:
            decision = .deny
        default:
            decision = nil
        }

        if let decision {
            await MainActor.run {
                guard let store = self.store else { return }
                Task {
                    await store.replyApproval(approvalId, decision: decision)
                }
            }
        }
    }
}
#endif
