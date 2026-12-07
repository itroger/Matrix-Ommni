# iOS App (`apple-stack/iOS-App`)

基于 Swift 6 + SwiftUI + `AgentCoreKit` 的 iPhone 客户端：

- 端侧语音输入（设备端识别，`SpeechInputController`）与流式对话
- `ActivityKit` 灵动岛 / 锁屏实时活动（`MatrixLiveActivityWidget` Widget Extension）
- APNs 锁屏高危工具审批通知扩展（Notification Content / Actionable Notification，规划中）
- Tailscale / 局域网远端访问 `agent-server`

## 工程结构

| 路径 | 作用 |
| --- | --- |
| `Package.swift` | SPM 编译描述（`swift build` 用于 CI 类型检查；SPM 无法产出 .app/.appex） |
| `project.yml` | XcodeGen 工程描述：App target + **Widget Extension target**（灵动岛必需） |
| `Resources/Info.plist` | App 权限文案、`NSSupportsLiveActivities`、ATS 明文 HTTP 例外（Tailscale 100.x） |
| `Resources/WidgetExtensionInfo.plist` | `com.apple.widgetkit-extension` 扩展点声明 |
| `Sources/MatrixAgentIOS` | App 本体 |
| `Sources/MatrixActivityShared` | App 与 Widget Extension 共享的 `ActivityAttributes` / `MatrixLiveActivityManager` |
| `Sources/MatrixLiveActivityWidget` | 灵动岛 / 锁屏 Live Activity 渲染（`@main` WidgetBundle） |

## 构建

```bash
# 生成 .xcodeproj（含 Widget Extension target）
brew install xcodegen
cd apple-stack/iOS-App && xcodegen generate

# Xcode 构建运行
open MatrixAgentIOS.xcodeproj

# 或仅做 Swift 6 类型检查（iOS 模拟器目标）
swift build --triple arm64-apple-ios18.0-simulator \
  -Xswiftc -sdk -Xswiftc "$(xcrun -sdk iphonesimulator -show-sdk-path)"
```

## Tailscale 远端访问（三步解锁）

后端（Mac）侧，三个阻断需要逐一解除：

```bash
# 1. 监听所有接口 + 强制鉴权 token
export OMNI_HOST=0.0.0.0
export OMNI_AUTH_TOKEN="<非占位 token>"

# 2. 允许手机访问时携带的 Host（Mac 的 Tailscale IP 或 MagicDNS 主机名）
tailscale ip -4          # 例如 100.64.12.7
export OMNI_ALLOWED_HOSTS="100.64.12.7,mac-mini.tailnet-name.ts.net"

# 3. 如浏览器端也要跨机器访问，把 origin 一并加入
export OMNI_ALLOWED_ORIGINS="http://localhost:3000,http://100.64.12.7:3000"
```

iOS 侧（App 内「服务器设置」已持久化保存，重启 App 自动重连）：

1. 打开「…」→「服务器设置」，填 `http://100.64.12.7:3000` 与后端 `OMNI_AUTH_TOKEN`；
2. 保存即写入 UserDefaults（`ServerConnectionSettings`），重启后自动使用；
3. ATS 明文例外已在 `Resources/Info.plist` 声明（Tailscale 100.x 为裸 IP，无法用
   `NSExceptionDomains` 按域排除，故使用 `NSAllowsArbitraryLoads`；tailnet 外流量仍会被
   后端 Host 白名单 + Bearer token 拦截）。

> 注意：`OMNI_ALLOWED_HOSTS` 只接受具体的 IP / 主机名，不接受通配符——这是 DNS
> rebinding 防线的刻意设计。
