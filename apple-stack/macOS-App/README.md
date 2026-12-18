# macOS App (`apple-stack/macOS-App`)

基于 Swift 6 Strict Concurrency + SwiftUI + AppKit + `AgentCoreKit` 的 macOS 桌面客户端。

## 功能

- **主窗口 + 全局悬浮窗双形态**：Dock 中提供完整工作台，菜单栏常驻并支持 `⌥Space` / `⌥⇧Space` 全局呼出毛玻璃 `NSPanel` 悬浮窗；悬浮窗使用独立 `OmniSessionStore` 与 WKWebView bridge，不干扰主窗口会话。
- **原生工作台**：`MainWorkbenchView` 负责会话、Turn 模式切换、模型/工作区选择；`LauncherView` 通过 `AXUIElement` 捕获前台应用与选中文本并发送快捷请求。两者共享 `WorkbenchShared.swift` 中的 Hero、审批/错误/表单横幅、快捷提示、Transcript WKWebView 回调与工作区选择逻辑。
- **Chat / Code 模式面板**：`SettingsDialog` 提供 Memory、Workflows、RAG、Network、Voice、MCP、Observability、Logs 能力面板；Code 模式提供 `CodeInspectorPanel` 展示 Diff 与工具状态。
- **静态资源与渲染**：`LocalAssetSchemeHandler` 通过 `app://local` 离线伺服打包进 `Resources/WebAssets` 的 WKWebView 渲染包；transcript 复用 `AgentCoreKit` 的 `MarkdownSessionWebView` / `MarkdownWebBridge`。
- **本地服务连接**：默认连接 `http://127.0.0.1:3000`，Bearer token 从 macOS 钥匙串读取；也支持 Tailscale / 局域网地址。

## 工程结构

| 路径 | 作用 |
| --- | --- |
| `Package.swift` | SwiftPM 可执行目标 `MatrixAgentMac` 描述 |
| `Sources/MatrixAgentMac/MatrixAgentMacApp.swift` | App / MenuBarExtra / AppDelegate 与两个独立 `OmniSessionStore` |
| `Sources/MatrixAgentMac/MainWorkbenchView.swift` | 主窗口工作台 |
| `Sources/MatrixAgentMac/LauncherView.swift` | 悬浮窗入口 |
| `Sources/MatrixAgentMac/WorkbenchShared.swift` / `WorkbenchHeroView.swift` | 主窗口与悬浮窗共享的 UI、WebView 表面与工作区选择 |
| `Sources/MatrixAgentMac/ClaudeComposer.swift` / `ClaudeTheme.swift` | 输入框、附件/语音、模型选择器与主题令牌 |
| `Sources/MatrixAgentMac/SettingsDialog.swift` / `Inspector*Tab.swift` | 设置面板与各能力页签 |
| `Sources/MatrixAgentMac/FloatingPanelController.swift` / `GlobalHotKeyManager.swift` | 悬浮 NSPanel 与全局快捷键 |
| `Sources/MatrixAgentMac/ActiveAppContextReader.swift` | 前台应用/选中文本上下文采集 |
| `Sources/MatrixAgentMac/QuestionFormBanner.swift` | 问答表单 UI（表单状态/校验复用 `AgentCoreKit.FormAnswerDraft`） |
| `Sources/MatrixAgentMac/Resources/WebAssets` | Vite 构建产物（git-ignore，由构建脚本生成） |

## 构建与运行

```bash
# 先构建 WKWebView 渲染包并同步到 SPM 资源目录
./infra/scripts/build-webview-bundle.sh

# 开发构建 / 运行（在仓库根目录）
swift build --package-path apple-stack/macOS-App
swift run --package-path apple-stack/macOS-App

# 打包 .app（可选安装到 /Applications）
./infra/scripts/package-macos-app.sh
./infra/scripts/package-macos-app.sh --install
open "apple-stack/macOS-App/dist/Matrix Agent.app"
```

`start-all.sh` 会在 Swift/webview 源码更新时自动重新构建并拉起 macOS App；`MATRIX_MACOS_REBUILD=1` 可强制重新构建。修改 `apps/webview` 或 `packages/markdown-renderer` 后需先运行 `build-webview-bundle.sh`，否则 App 仍内嵌旧渲染包。
