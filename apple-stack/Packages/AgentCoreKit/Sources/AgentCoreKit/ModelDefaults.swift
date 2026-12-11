import Foundation

/// Cross-client defaults shared by iOS and macOS. Keep in sync with
/// `ts-stack/packages/shared-types/src/defaults.ts` and `CoreConfig`.
public enum ModelDefaults {
    /// Boot model for the local MLX text channel (`mlx_lm.server`).
    public static let mlxModel = "mlx-community/gemma-4-12B-it-8bit"
}
