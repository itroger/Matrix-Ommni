import Foundation

/// Cross-client defaults shared by iOS and macOS. Keep in sync with
/// `ts-stack/packages/shared-types/src/defaults.ts` and `CoreConfig`.
public enum ModelDefaults {
    /// Default local MLX model. Image-text models such as Muse-Glimmer are
    /// served by the MLX Swift VLM channel (`mlx-swift-server vlm`).
    public static let mlxModel = "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit"

    /// Default routing tier for every mode. Cloud inference must be selected
    /// explicitly by the user and is never an implicit fallback.
    public static let modelTier: ModelTier = .local

    /// Per-mode initial model tier: both chat and code boot with local MLX.
    public static let modelTierByMode: [InteractionMode: ModelTier] = [
        .chat: modelTier,
        .code: modelTier,
    ]
}
