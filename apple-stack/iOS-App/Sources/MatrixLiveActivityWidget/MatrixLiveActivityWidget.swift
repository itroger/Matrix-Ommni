#if os(iOS)
import ActivityKit
#if canImport(MatrixActivityShared)
import MatrixActivityShared
#endif
import SwiftUI
import WidgetKit

/// Live Activity / Dynamic Island renderer. Compiled into the
/// `MatrixLiveActivityWidget` Widget Extension target (see project.yml) —
/// ActivityKit presentation requires the extension to be embedded in the
/// host app's .app bundle.
struct MatrixLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: MatrixActivityAttributes.self) { context in
            // Lock Screen / StandBy banner.
            HStack(spacing: 12) {
                Image(systemName: context.state.requiresApproval
                    ? "exclamationmark.shield.fill"
                    : "cpu")
                    .foregroundStyle(context.state.requiresApproval  ? .orange : Color.blue)
                    .font(.title3)
                VStack(alignment: .leading, spacing: 2) {
                    Text(context.attributes.sessionTitle)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(context.state.statusLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                Text(context.state.mode)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(.quaternary, in: Capsule())
            }
            .padding(14)
            .activityBackgroundTint(.black.opacity(0.4))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: context.state.requiresApproval
                        ? "exclamationmark.shield.fill"
                        : "cpu")
                        .foregroundStyle(context.state.requiresApproval  ? .orange : Color.blue)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.statusLabel)
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if let tool = context.state.activeTool {
                        Text(tool)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        Text(context.attributes.sessionTitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer()
                        Text(context.state.mode)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.tertiary)
                    }
                }
            } compactLeading: {
                Image(systemName: "cpu")
                    .foregroundStyle(Color.blue)
            } compactTrailing: {
                if context.state.requiresApproval {
                    Image(systemName: "exclamationmark.shield.fill")
                        .foregroundStyle(.orange)
                } else {
                    Image(systemName: "waveform")
                        .foregroundStyle(.secondary)
                }
            } minimal: {
                Image(systemName: "cpu")
                    .foregroundStyle(Color.blue)
            }
        }
    }
}

@main
struct MatrixLiveActivityWidgetBundle: WidgetBundle {
    var body: some Widget {
        MatrixLiveActivityWidget()
    }
}
#endif
