import Foundation

public enum LocalMlxChannel: String, Sendable, Equatable {
    case text = "mlx"
    case vlm = "mlx-vlm"
}

/// Mirrors `ts-stack/packages/shared-types/src/local-mlx.ts` so Web, CLI and
/// Apple clients agree on which local models are served by the text (:8080)
/// or VLM (:8083) MLX channel.
public enum LocalMlxStatus {
    public static func requiresVlmChannel(_ modelId: String) -> Bool {
        modelId.range(
            of: "muse[-_ ]?glimmer",
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    public static func channel(
        for modelId: String,
        modelRegistry: [OmniModelRegistryEntry]?
    ) -> LocalMlxChannel {
        if modelRegistry?.contains(where: { $0.kind == "vlm" && $0.modelId == modelId }) == true {
            return .vlm
        }
        return requiresVlmChannel(modelId) ? .vlm : .text
    }

    public static func channelLabel(localReady: Bool, vlmReady: Bool) -> String {
        if localReady && vlmReady { return "text+VLM" }
        if vlmReady { return "VLM" }
        if localReady { return "text" }
        return "none"
    }
}

public extension OmniHealthStatus.Services {
    var mlxLocalReady: Bool { mlxLocal.ok }
    var mlxVlmReady: Bool { mlxVlm?.ok == true }
    var isMlxReady: Bool { mlxLocalReady || mlxVlmReady }

    var mlxChannelLabel: String {
        LocalMlxStatus.channelLabel(localReady: mlxLocalReady, vlmReady: mlxVlmReady)
    }

    func localMlxChannel(for modelId: String) -> LocalMlxChannel {
        LocalMlxStatus.channel(for: modelId, modelRegistry: modelRegistry)
    }

    func isLocalMlxModelReady(_ modelId: String) -> Bool {
        switch localMlxChannel(for: modelId) {
        case .text: mlxLocalReady
        case .vlm: mlxVlmReady
        }
    }
}
