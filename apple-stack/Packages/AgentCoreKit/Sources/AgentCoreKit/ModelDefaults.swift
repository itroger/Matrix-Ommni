import Foundation

/// Cross-client defaults shared by iOS and macOS. Keep in sync with
/// `ts-stack/packages/shared-types/src/defaults.ts` and `CoreConfig`.
public enum ModelDefaults {
    /// Boot model for the local MLX text channel (`mlx-swift-server text`).
    public static let mlxModel = "mlx-community/gemma-4-12B-it-8bit"

    /// Default routing tier for every mode. Cloud inference must be selected
    /// explicitly by the user and is never an implicit fallback.
    public static let modelTier: ModelTier = .local

    /// Per-mode initial model tier: both chat and code boot with local MLX.
    public static let modelTierByMode: [InteractionMode: ModelTier] = [
        .chat: modelTier,
        .code: modelTier,
    ]
}
