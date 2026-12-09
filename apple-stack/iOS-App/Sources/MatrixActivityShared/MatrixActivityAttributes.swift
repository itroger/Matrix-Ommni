#if os(iOS)
import ActivityKit
import AgentCoreKit
import Foundation
import SwiftUI

/// ActivityKit attributes for Matrix Agent Dynamic Island & Lock Screen Live Activity.
public struct MatrixActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var statusLabel: String
        public var activeTool: String?
        public var requiresApproval: Bool
        public var mode: String

        public init(
            statusLabel: String,
            activeTool: String? = nil,
            requiresApproval: Bool = false,
            mode: String = "chat"
        ) {
            self.statusLabel = statusLabel
            self.activeTool = activeTool
            self.requiresApproval = requiresApproval
            self.mode = mode
        }
    }

    public var sessionTitle: String

    public init(sessionTitle: String) {
        self.sessionTitle = sessionTitle
    }
}

@MainActor
public final class MatrixLiveActivityManager {
    private var currentActivity: Activity<MatrixActivityAttributes>?
    private var pushTokenTask: Task<Void, Never>?

    /// Live-activity APNs token handed to the agent server so Dynamic Island /
    /// lock-screen updates can be delivered while the app is suspended
    /// (the SSE stream only lives in the foreground).
    public var onPushTokenAvailable: ((Data) -> Void)?

    public init() {}

    public func startOrUpdate(
        sessionTitle: String,
        statusLabel: String,
        activeTool: String? = nil,
        requiresApproval: Bool = false,
        mode: InteractionMode
    ) async {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        let state = MatrixActivityAttributes.ContentState(
            statusLabel: statusLabel,
            activeTool: activeTool,
            requiresApproval: requiresApproval,
            mode: mode.displayName
        )

        if let activity = currentActivity {
            // `Activity.update` is `@concurrent`; the stored activity value
            // is only ever touched from the main actor, so opt out of the
            // region-isolation transfer check explicitly.
            nonisolated(unsafe) let unsafeActivity = activity
            await unsafeActivity.update(ActivityContent(state: state, staleDate: nil))
        } else {
            let attributes = MatrixActivityAttributes(sessionTitle: sessionTitle)
            if let activity = try? Activity.request(
                attributes: attributes,
                content: ActivityContent(state: state, staleDate: nil),
                // Push-backed activity: the token below lets the agent server
                // update the Dynamic Island over APNs while the app is
                // suspended; foreground SSE still drives local updates.
                pushType: PushType.token
            ) {
                currentActivity = activity
                observePushTokenUpdates(for: activity)
            }
        }
    }

    private func observePushTokenUpdates(for activity: Activity<MatrixActivityAttributes>) {
        pushTokenTask?.cancel()
        if let token = activity.pushToken {
            onPushTokenAvailable?(token)
        }
        nonisolated(unsafe) let unsafeActivity = activity
        pushTokenTask = Task { @MainActor [weak self] in
            for await token in unsafeActivity.pushTokenUpdates {
                guard !Task.isCancelled else { break }
                self?.onPushTokenAvailable?(token)
            }
        }
    }

    public func end(finalStatus: String = "已完成") async {
        pushTokenTask?.cancel()
        pushTokenTask = nil
        guard let activity = currentActivity else { return }
        let finalState = MatrixActivityAttributes.ContentState(
            statusLabel: finalStatus,
            activeTool: nil,
            requiresApproval: false,
            mode: "Matrix"
        )
        // Same `@concurrent` opt-out as in `startOrUpdate`.
        nonisolated(unsafe) let unsafeActivity = activity
        await unsafeActivity.end(
            ActivityContent(state: finalState, staleDate: nil),
            dismissalPolicy: .after(.now.addingTimeInterval(10))
        )
        currentActivity = nil
    }
}
#endif
