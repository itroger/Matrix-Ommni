import Foundation
import PackagePlugin

/// Runs `build-webview-bundle.sh` before every build of the MatrixAgentMac
/// executable so the WKWebView render bundle (Resources/WebAssets) is always
/// in sync with the shared markdown-renderer / webview sources.
///
/// WebAssets is a pure build artifact (git-ignored); without this hook a
/// fresh clone would fail to build and source changes would silently keep
/// serving a stale bundle. The script itself is incremental and exits
/// immediately when nothing changed.
@main
struct WebViewBundlePlugin: BuildToolPlugin {
    func createBuildCommands(context: PluginContext, target: Target) throws -> [Command] {
        // Only hook the app executable target (the sole consumer of WebAssets).
        guard let sourceTarget = target as? SourceModuleTarget,
              sourceTarget.name == "MatrixAgentMac"
        else { return [] }

        let packageRoot = context.package.directoryURL
        // The wrapper script resolves the repo root from its own location,
        // so no working directory is needed here.
        return [
            .prebuildCommand(
                displayName: "Syncing WKWebView render bundle (WebAssets)",
                executable: URL(fileURLWithPath: "/bin/bash"),
                arguments: [packageRoot
                    .appending(path: "Plugins/build-webview-bundle.sh")
                    .path(percentEncoded: false)],
                environment: [:],
                outputFilesDirectory: context.pluginWorkDirectoryURL
            )
        ]
    }
}
