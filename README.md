# Matrix Agent

个人全栈多端 AI Agent 系统，CLI、Web、macOS、iPhone 的 Chat 和 Code 普通消息统一由 **Mastra** 编排，**OpenCode 2.x** 作为可选执行器。

---

## 核心特性

- **本地 + 云端混合推理路由**
  - **本地推理（MLX Swift 原生）**：`apple-stack/MLXSwiftServer` 使用 `mlx-swift-lm` 在进程内原生运行 Apple Silicon MLX 推理，统一提供文本（`:8080`）、VLM（`:8083`）与嵌入（`:8081`）OpenAI 兼容服务，上述三个服务不再依赖 Python `mlx-lm` / `mlx-embeddings` / `mlx-vlm`。文本默认 `mlx-community/gemma-4-12B-it-8bit`，另支持 `gemma-4-26b-a4b-it-4bit` 与 `gemma-4-e4b-it-OptiQ-4bit`；所有已配置模型都会出现在模型选择器中，切换模型时按需重启 Swift 进程加载权重，内置 `MLXSerialQueue` 串行队列锁防止统一内存 OOM。直接复用 `~/.cache/huggingface/hub` 中已有快照，不会重复下载权重。
  - **本地嵌入（MLX Swift）**：MLX Swift 嵌入服务在 `:8081` 暴露 OpenAI 兼容 `/v1/embeddings`，默认模型 `mlx-community/embeddinggemma-2-8bit`（原生 2304 维，与 pgvector `vector(2304)` 一致）；模型不可用时自动回落本地哈希。
  - **本地文生图 / 图片编辑（mlx-imagegen，唯一保留的 Python MLX 服务）**：`infra/mlx-imagegen/server.py` 在 `:8082` 暴露 `/v1/images/generations`、`/v1/images/edits` 与 `/v1/images/upsample`，基于 `mlx-vlm` Flux3 Pipeline 运行 `mlx-community/flux-3-image-klein-bf16`（FLUX 3 Image Klein，约 20 GB 权重、首次使用需在 Hugging Face 接受 FLUX Kommunity License；`MLX_IMAGE_QUANTIZE` 可选 4/6/8bit 省内存）。生成/编辑默认先经 **FLUX 3 Klein Prompt Upsampler（PUP，`mlx-community/flux-3-image-klein-pup-4bit`，Qwen3.5-9B VLM 微调，Apache-2.0、约 5.6 GB）** 把简短请求扩写成 Klein 最佳的完整场景描述（mlx-vlm 内置官方 system prompts、贪心解码、t2i 1.5 / i2i 0 presence penalty、bbox 规划与参考图预处理；编辑请求会把参考图一并交给 PUP 生成有依据的编辑指令）；4-bit PUP 每次扩写后自动卸载（`MLX_IMAGE_PUP_KEEP=1` 可驻留），`MLX_IMAGE_UPSAMPLE=0` 或请求级 `upsample: false` 可关闭，响应会同时返回原始 `prompt`、实际送入模型的 `final_prompt` 与 `upsampled` 标志。Agent 通过 `image.generate` / `image.edit` MCP 工具调用（短小生动的请求即可，1024² 约 1–3 分钟），结果 PNG 落盘 `~/Library/Application Support/matrix-agent/images` 并以 base64 内联到工具结果，Web / macOS 端 Transcript 直接渲染图片。
  - **云端直连（DeepSeek）**：DeepSeek 官方直连 `https://api.deepseek.com/v1`（`DEEPSEEK_API_KEY`，`DEEPSEEK_MODEL=deepseek-flash`），不再经过任何 AI Gateway 中转。
  - **云端模型固定为默认配置**：云端推理始终使用 `.env` 配置的默认模型（DeepSeek `DEEPSEEK_MODEL`）、`/api/mastra/matrix/models` 不返回 `cloudModels` 列表、`SendMessageRequest.cloudModelId` 已废弃（服务端忽略），Code 模式的 `deepseek-direct` provider 也只注册默认模型。模型选择器仅保留本地 MLX 型号与「云端」档位的选择。
  - **默认模型策略统一为本地**：Chat / Code 四端、所有工作流、RAG 重排与抽取、Agent Network、护栏与评估裁判均默认 `local`，仅使用显式选择的本地/云端模型；即使配置了 `DEEPSEEK_API_KEY`，也不会在后台自动触发云端推理，只有用户显式选择 `cloud-fast`（或通过接口传入 `modelTier: "cloud-fast"`）才会外发。
  - **统一对话**：同一会话可交替聊天、编程和生成图片。Web、macOS、iOS 在输入框的「+」中选择编程并绑定项目目录。CLI 可使用 `/chat`、`/code`、`@chat`、`@code` 指定本轮，或 `@opencode` 请求委派。API 使用 `turnMode`，缺省为聊天。

- **Mastra 主控后端（`ts-stack/packages/agent-server`）**
  - **回合与记忆**：Chat 与 Code 使用同一 Mastra 线程、Working Memory 和按配置开启的 Observational Memory。图片回合不注入对话记忆。模型网关统一选择 MLX、视觉通道或云端模型，委派沿用父回合的选择。消息元数据的 `turnId` 对应回合的 SSE messageId。
  - **代码结构分析**：编程时可要求「列出 src/app.ts 的声明和调用位置」。只读工具 `project_structure` 使用 ast-grep 解析 JS、TS、JSX、TSX 和 Swift，支持按名称过滤，返回从 1 起算的行号；每次一个文件（≤512 KiB），最多 80 项。它不做跨文件类型推断。
  - **跨文件定位**：可要求「在 main.ts 和 lib.ts 中查找 answer 的定义和引用」。Mastra 的只读工具 `project_lsp` 在 Bun Worker 内通过 LSP 调用 TypeScript 语言服务，支持 JS、TS、JSX、TSX 的定义和引用（含声明）。`path` 和 `related` 指定全部参与文件，`line` 和 UTF-16 `column` 从 1 起算。只解析所提供源码间的相对导入，不读取项目配置、插件、依赖或标准库。缺少关联文件时结果可能不完整。单文件最多 512 KiB，每次最多 32 个文件、合计 2 MiB，最多返回 80 处，超时 10 秒。同回合最多缓存 16 项，每次重新校验权限和内容。
  - **验证**：在 `ts-stack/packages/agent-server` 下运行 `bun run bench:lsp` 比较 21 个文件的冷查询与重复查询，各预热一次并采样 20 次。运行 `MATRIX_LIVE_MLX=1 MATRIX_LIVE_OPENCODE=1 bun test tests/mastra-engine-singleton-structured.test.ts -t live` 分别验证 Mastra 经 MLX 调用 LSP 和 OpenCode SDK 的独立任务、命令与技能。可单独设置任一开关。前者使用本机 8080 端口和内存存储，后者要求本机已注册 OpenCode 服务并配置 `mlx-local`，测试结束后清理临时任务与目录。
  - **执行状态**：四端区分排队、审批、问答、代码分析、编辑、命令执行与委派；原生编辑的有界统一补丁通过 `code.diff` 推送并随回复保存。
  - **Bun + Hono（`:3000`）**：全局 SSE 事件总线（支持 `Last-Event-ID` 断点续传与跨端实时同步）。
  - **Chat 内核（Mastra 全栈能力）**：
    - **Native Runtime + Memory**：真实 `Mastra` + `Agent.stream()` 运行时，内置持久化 `Working Memory`（用户画像）与 PostgreSQL 19 `pgvector`（2304 维本地嵌入）跨会话语义召回，提供 `memory_update_working_memory` / `memory_save_fact` / `memory_recall` 原生工具。
    - **vNext Workflows（`suspend/resume`）**：基于 `createWorkflow` / `createStep` 实现 `daily-briefing`（并行采集日历/Notes/记忆/Git → 生成晨报 → 挂起等待人工确认写入 Apple Notes）与 `workspace-audit`（项目架构与健康度巡检）。
    - **本地知识库 RAG（`@mastra/rag`）**：使用 `MDocument` 切片 + SHA-256 增量去重 + `pgvector` 混合语义/关键词检索，支持单文件、目录递归与纯文本入库。
    - **Agent Network 多智能体协作**：基于 `@mastra/core/network` 编排 `Research Agent`、`Workspace Agent`、`Writer Agent` 动态委派协作并返回完整交互轨迹。
    - **Evals & Observability 观测**：基于 `@mastra/evals` 预置与自定义 Scorers 对相关性/完整性/安全性/忠实度自动打分，基于 `@mastra/observability`（配合 `@mastra/otel-exporter`）采集全链路 Span（支持可选 OTLP 导出）。
    - **macOS MCP 工具集**：内置 7 个 macOS AppleScript / 浏览器 / 应用 / Calendar / Notes / Git MCP 工具（支持外接 stdio MCP Server）。
  - **Code 模式职责划分**：Mastra Coding Agent 负责意图理解、任务规划、上下文读取和工具调用；原生工作区提供文件读取、目录浏览、`project_structure` 与 `project_lsp`。`project_edit` 仅保留轻量单文件新建/精确替换能力，`project_test` 仅运行有界验证命令；每轮硬限制为最多修改 3 个文件、累计 400,000 字符变更、最多执行 3 条命令。
  - **OpenCode 委派能力**：多文件重构、复杂编码、自动诊断和测试修复循环交给 OpenCode。经审批的高级任务通过现有 OpenCode SDK 新建临时会话，传递任务文本或命令、技能参数、工作区及模型选择，不自动附加对话历史或附件；完成或取消后尝试删除远端会话。旧命令和技能接口仍使用原生会话。
  - **Antigravity 风格执行折叠（四端 Code 模式）**：连续的 reasoning / tool 步骤折叠为可展开的「已工作 / Worked for …」执行组，默认收起、仅保留标题（执行中标题显示「正在执行…」，完成后显示耗时），点击即可展开；文字回答始终在折叠组外可见，避免中间步骤淹没最终答案。
  - **高危权限审批门控（`ApprovalGate`）**：支持 CLI、Web、macOS、iPhone 任意一端远程审批放行或拒绝。

- **四端原生客户端**
  - **Web 工作台（`ts-stack/apps/web`）**：Vite + React 19 + Tailwind CSS v4 + **Streamdown**（内置 `@streamdown/code` Shiki 亮/暗双主题代码高亮）+ **Monaco DiffEditor**。参考 Claude Code 打造暖羊皮纸浅色 / 暖黑曜石深色双主题，支持左侧栏模式切换与按时间分组检索历史（`⋯` 菜单重命名/弹窗确认删除）、Chat 堆叠卡片（附件粘贴/拖入 + 工具行）vs Code 多行差异化输入框、Code 模式项目目录浏览器（支持原生 macOS Finder 选择）、用户提示词复制/撤回/原地编辑重做、模型回答复制/重做；右侧抽屉按模式隔离展示（**Chat 模式**：`记忆 / 工作流 / 知识库 / 协作 / 观测 / MCP`；**Code 模式**：`Diff / MCP`）。消息渲染默认折叠思考过程与执行步骤，正文使用 Streamdown 排版，提问以卡片呈现（选项单选/多选、开关、必填校验、答案精确高亮）。**语音输入双引擎**：Chrome 优先用原生 Web Speech API；Safari / Firefox 自动回退 **端侧 Whisper**（`@huggingface/transformers`，Web Worker 内 WebGPU/WASM 推理，首次下载后模型常驻浏览器 Cache Storage，此后完全离线；下载进度实时显示在麦克风按钮上，静音幻觉输出自动清洗）。
  - **终端 CLI（`ts-stack/apps/cli`）**：OpenTUI（`@opentui/solid`）原生终端界面，可编译为单文件独立二进制 `dist/matrix-agent`。
  - **macOS 桌面端（`apple-stack/macOS-App`）**：Swift 6 Strict Concurrency + SwiftUI + AppKit，**主窗口 + 全局悬浮窗双形态**（Dock 完整工作台 + 菜单栏常驻 + `⌥Space` / `⌥⇧Space` 随时呼出毛玻璃 `NSPanel` 悬浮窗 + `AXUIElement` 捕获前台应用与选中文本），Chat 模式内置原生 `记忆 / 工作流 / 知识库（含 NSOpenPanel 目录选择）/ 协作 / 观测` 右侧抽屉，配套一键 `.app` 打包脚本。
  - **iOS 18 移动端（`apple-stack/iOS-App`）**：Swift 6 + SwiftUI + 端侧语音输入（`Speech`）+ 锁屏可交互审批通知（`UserNotifications`）+ 灵动岛与锁屏实时活动（`ActivityKit`）。

- **WKWebView 渲染包与共享渲染内核（`ts-stack/apps/webview` + `ts-stack/packages/markdown-renderer`）**
  - Apple 端内嵌 WKWebView 使用**纯 React SPA**（Vite + React + TypeScript）渲染会话流：Swift `MarkdownWebBridge` 通过 `window.NativeBridge.dispatch` 推送 `setMessages / upsertMessage / setTheme` 命令，JS 侧回发 `ready / copyCode / openLink / fileAction / contentHeightChanged / scrollBottomChanged / error` 事件，协议版本化（`v: 1`）双侧同步演进。
  - **`packages/markdown-renderer` 是 Web 工作台与渲染包共用的渲染内核**：Streamdown 排版（Shiki 亮/暗双主题）、折叠式思考 / Antigravity 风格执行折叠 / 工具调用行、Claude 暖色双主题 token 与 `claude-streamdown` 排版样式全部只维护一份，四端观感一致。
  - `infra/scripts/build-webview-bundle.sh` 直接调用独立 Vite 构建（不经过 Turborepo / SwiftPM 插件）并将产物打包同步到 `macOS-App/Sources/MatrixAgentMac/Resources/WebAssets`（**纯构建产物，已 git-ignore，不入库**）；该脚本按输入文件时间戳增量跳过，改了 `markdown-renderer`/webview 源码后需先运行它再执行 `swift build`/`swift run`；`package-macos-app.sh` 与 `start-all.sh` 会自动调用并拷贝到 `.app/Contents/Resources/WebAssets`，由 `LocalAssetSchemeHandler` 以 `app://local` 自定义 scheme 离线伺服（开发态 `swift run` 从 SPM resource bundle 回退加载）。

---

## 仓库目录结构

```text
.
├── contracts/                      # 跨语言契约中心 (JSON Schema)
├── ts-stack/                       # Bun Workspaces Monorepo
│   ├── packages/
│   │   ├── shared-types/           # 四端共享类型与 Zod Schema
│   │   ├── client-sdk/             # HTTP/SSE 客户端与断线重连状态机
│   │   ├── core-infra/             # ModelRouter、MLXSerialQueue、Drizzle ORM 业务持久层、pgvector 嵌入/RAG 目录
│   │   ├── markdown-renderer/      # 共享聊天渲染内核（Streamdown 排版 + WKWebView 桥接协议），Web 与 WebView 复用
│   │   └── agent-server/           # Hono 网关 + Mastra (Memory/Workflows/RAG/Network/Evals/OTel) + OpenCode 2.x 可选执行器
│   └── apps/
│       ├── cli/                    # OpenTUI 终端应用 (dist/matrix-agent)
│       ├── web/                    # Vite + React 19 + Streamdown + Shiki + Monaco 工作台
│       └── webview/                # WKWebView 渲染包（Vite + React 纯 SPA，离线打进 .app）
├── apple-stack/                    # Swift 6 Apple 原生双端
│   ├── Packages/AgentCoreKit/      # Swift 6 共享核心库 (OpenAPI 生成 REST 客户端、SSE 解析、@Observable 状态机)
│   ├── MLXSwiftServer/             # 原生 MLX Swift OpenAI 兼容服务 (文本 / VLM / 嵌入)
│   ├── macOS-App/                  # 主窗口 + NSPanel 悬浮窗 + .app 产物 (dist/Matrix Agent.app)
│   └── iOS-App/                    # 语音输入、锁屏审批通知、ActivityKit 灵动岛
└── infra/
    ├── postgres/001_init.sql       # PostgreSQL 19 + pgvector 扩展引导（业务表由 Drizzle migration 管理）
    ├── launchd/                    # macOS launchd 后台守护配置
    └── scripts/                    # 环境引导、全栈启停、服务端重启、macOS .app 打包脚本
```

---

## 快速开始

### 1. 初始化环境与数据库

```bash
# 安装基础依赖（Homebrew、Bun、PostgreSQL 19 + pgvector、构建 MLX Swift 服务；FLUX 3 图片服务可选安装 mlx-vlm）
./infra/scripts/bootstrap-macos.sh

# 单独构建 / 更新原生 MLX Swift 推理服务（文本 :8080 / VLM :8083 / 嵌入 :8081）
./infra/scripts/build-mlx-swift.sh

# 配置环境变量（填写 DATABASE_URL、DEEPSEEK_API_KEY 等）
cp .env.example .env

# 安装 TypeScript Monorepo 依赖
cd ts-stack && bun install

# 初始化 PostgreSQL 19 + pgvector 扩展，并应用 Matrix 业务表版本化 migration
psql "$DATABASE_URL" -f ../infra/postgres/001_init.sql
bun run --cwd packages/core-infra db:migrate
```

### 安全默认值

- 默认仅监听 `127.0.0.1`；绑定 `0.0.0.0` / Tailscale 前必须设置非空 `OMNI_AUTH_TOKEN`，否则服务拒绝启动。
- 所有请求都会校验 `Host` 只能是 `127.0.0.1` / `localhost` / `[::1]`（或显式配置的绑定地址），用于阻断 DNS rebinding；浏览器跨域仅允许 `OMNI_ALLOWED_ORIGINS` 中的来源（默认 `localhost` / `127.0.0.1` 的 3000、3001）。
- 通过 Tailscale / 局域网访问（`OMNI_HOST=0.0.0.0`）时，还需用 `OMNI_ALLOWED_HOSTS` 显式列出手机实际访问的地址（逗号分隔的 IP / 主机名，如 `100.64.12.7`），否则手机请求携带的 `Host: 100.x.x.x:3000` 会被 403 拦截；该列表不接受通配符，避免把 DNS rebinding 防线整体打开。
- 本地模式也会生成 Bearer token：首次启动写入 macOS 钥匙串（service `com.matrix-agent.server`，account `local-api-token`），`/api/*` 与 SSE 均需携带；CLI/Web/macOS 会自动读取，也可用非空 `OMNI_AUTH_TOKEN` 覆盖。token 只从钥匙串读取，不再回退到旧的 `~/Library/Logs/matrix-agent/auth-token` 明文文件。
- 工作区目录浏览器与 Code 模式会话的工作目录默认只能访问 `$HOME` 及其子目录；外部项目盘需配置 `OMNI_WORKSPACE_ROOTS`（逗号分隔，支持 `~/...`），符号链接逃逸会被拒绝。
- RAG 入库与工作区浏览器共用同一套允许目录（`OMNI_WORKSPACE_ROOTS`，默认 `$HOME`），没有独立的 RAG 白名单；`.env*`、`*.pem`、`id_*` 等敏感文件会被拒绝入库，防止私密内容经检索泄露。
- Mastra 工作流（晨报、workspace-audit）、内置 `git.status` MCP 工具与 `GET /api/mastra/matrix/opencode/mcp?workspace=...` 同样受 `OMNI_WORKSPACE_ROOTS` 约束：白名单外的目录会被 403 / 工具报错拒绝，未配置 roots 时 `git.status` 直接拒绝执行（fail closed）。
- 切换嵌入模型（例如从本地哈希切到 MLX Swift 嵌入服务）后需重建索引：`POST /api/mastra/matrix/rag/reindex` 会用当前 `EmbeddingProvider` 重新计算 `matrix_rag_chunks` 的向量，避免新旧模型向量混用。若配置了神经嵌入端点但当前不可达（Provider 回落到本地哈希），reindex 会拒绝执行并返回 503，全部行更新在同一事务内完成，绝不会把哈希向量静默覆写进神经索引。新库的向量索引由 `@mastra/pg` 在首次使用时创建（2304 维 halfvec HNSW），Matrix 业务表由 Drizzle Schema 与 `packages/core-infra/drizzle/` 版本化 migration 管理。
- 长期记忆、工作流快照、eval 运行与遥测数据统一由 `@mastra/pg` `PostgresStore`（经 `MatrixMemoryEngine`）持久化；自建的 `memory_entries` / `eval_runs` 双轨表已删除。
- `OPENCODE_ENABLED=true` 为默认值。设为 `false` 后，一键启动会跳过 OpenCode，Agent Server 会停止服务探测和远端同步，原生接口返回 503。需要撤回既有 OpenCode 原生回合时，请先重新启用服务。删除本地会话不会清理已禁用服务中的远端记录。
- Code 模式默认由 Mastra 完成意图理解、规划、上下文读取和有界轻量编辑/验证；超出单轮文件数、累计修改量或命令次数限制时明确拒绝，并提示使用 OpenCode。`OPENCODE_DELEGATION=auto` 允许模型为复杂工程任务提出一次委派；`manual` 仅接受 `@opencode 进行跨模块重构` 形式的显式请求；`off` 不提供委派工具，不影响独立的 OpenCode 原生接口。
- Mastra 的 `delegate_opencode`、`opencode_command`、`opencode_skill` 共用每回合一次的审批和委派额度。显式 `@opencode` 只开放任务工具。服务可用性探测结果缓存 5 秒，执行前再次检查。OpenCode 不可用时，自动模式仅保留受限轻量工具并在提示中明确说明能力限制，显式请求会报错并停止；Matrix 禁止自行构建或模拟替代编码引擎。旧版原生执行 API 继续使用持久会话。新版客户端的项目补全和发送走 Matrix。
- 编辑、运行命令和委派均通过 ApprovalGate。命令仅在检测到 macOS Seatbelt 或 Linux bubblewrap 时开放，禁网，不降级为宿主 shell。命令可访问项目内容，请审核命令和任务范围，不要把主目录设为项目目录。OpenCode 是独立进程，需单独配置其服务隔离和权限策略。
- 同一服务进程内，重叠工作区的编程工具写入、命令及 OpenCode 委派互斥；不协调外部编辑器或多进程部署。撤回对话不会回滚原生文件编辑和已销毁的委派会话，请使用版本控制。
- **APNs 推送桥**（`packages/agent-server/src/push/apns-sender.ts`）：iOS 端挂起后 SSE 断开，服务端通过 `bus.subscribe(null, ...)` 镜像 `approval.requested` / `approval.resolved` 到所有注册设备——锁屏可操作通知（允许一次 / 本次会话信任 / 拒绝）与灵动岛实时活动（push token 模式）都能在后台送达；审批被任一端解决后，以同一 `apns-collapse-id` 顶替原横幅并结束 Live Activity。配置 `OMNI_APNS_KEY_PATH / KEY_ID / TEAM_ID / TOPIC`（可加 `OMNI_APNS_ENVIRONMENT=production`）后启用，留空则完全关闭推送（审批只走前台 SSE）。`POST /api/mastra/matrix/push/device-token`（受 Bearer 保护）用于 iOS 注册 device / live-activity token；iOS 端动作回执采用「先落盘 outbox、`didReceive` 内同步 await 重试、回前台补发」的三段式，杜绝锁屏点按被进程挂起吞掉。
- Matrix 内置工具的路径校验与 shell 只读白名单（`path-guard`）仍用于 Matrix 侧工具与 RAG。
- 默认不自动启动 OpenCode。需要委派、原生命令、技能或 OpenCode 文件接口时，在 `.env` 设置 `OPENCODE_AUTOSTART=true` 后运行一键启动脚本，或自行启动服务。委派失败不会自动重试。

#### Matrix 项目命令、技能与引用

选择项目目录后，Matrix 通过 `GET /api/mastra/matrix/capabilities/{commands,skills,references,fs/list,fs/find}?workspace=...` 提供补全。`fs/find` 还需 `query` 参数。设置 `OPENCODE_ENABLED=false` 仍可使用。聊天技能沿用共享 Chat Workspace，CLI 的会话管理命令仍由客户端处理。

| 输入 | 项目内的来源（同名条目优先使用靠前的目录） |
| --- | --- |
| `/review` | `.matrix/commands/review.md`、`.opencode/commands/review.md` |
| `/skill audit` | 在 `.matrix/skills`、`skills`、`.agents/skills`、`.mastra/skills`、`.opencode/skills` 下查找 `audit/SKILL.md` |
| `@entry` | `.matrix/references.json` 中指向现有项目文件或目录的别名 |
| `@文件名` | Matrix 直接搜索工作区，跳过隐藏项、敏感文件、符号链接和 node_modules |

Markdown 可以用 YAML 前置元数据指定 `name` 和 `description`，省略名称时取命令文件名或技能目录名。单份文档上限 64 KiB。例如在 `.matrix/commands/review.md` 写入以下内容。

```markdown
---
description: 审查指定模块
---
检查 $ARGUMENTS 的错误处理和测试覆盖情况。
```

在 `.matrix/references.json` 中配置本地别名，例如 `[{"name":"entry","path":"src/main.ts","description":"应用入口"}]`。在编程模式发送 `/review @entry` 后，Mastra 会收到展开的命令和路径映射。技能正文和引用只用于当前请求的用户输入，引用不会自动加载文件正文。项目模板不执行 shell 插值。只在信任的项目中使用这些模板。

OpenCode 服务中的全局命令、插件、远程 Git 引用不会自动导入。迁移时应将需要的提示词和技能放到上述目录，为已检出的文件建立本地别名。旧版 `/opencode/*` 和原生执行接口保留兼容性，需要单独启用 OpenCode。

### 2. 启动后端与各端客户端

#### 一键启动全栈（PostgreSQL + MLX + 可选 OpenCode + Agent Server + Web + macOS + CLI）
```bash
./infra/scripts/start-all.sh
```

- 一次拉起后端、Web 工作台、macOS 原生 App 和 CLI：Web 在 `http://localhost:3001` 以开发模式启动并自动打开浏览器；macOS App 首次会先执行 Release 构建与打包，之后直接启动；CLI 最后在当前终端前台运行，按 `Ctrl+C` 只会退出 CLI，后台服务与 macOS App 保持运行。
- 每次启动都是最新代码：agent-server 与 Web 会先停掉旧进程再从当前源码重新拉起（bun 直接执行 src/）；macOS App 会在 Swift 或 webview 源码比现有 bundle 更新时自动重新构建，并先退出旧实例再启动新构建；CLI 直接从源码运行。
- `MATRIX_SKIP_CLI=1 ./infra/scripts/start-all.sh`：拉起后端 + Web + macOS，不开 CLI。
- `MATRIX_SKIP_WEB=1 ./infra/scripts/start-all.sh`：拉起后端 + macOS + CLI，不开 Web。
- `MATRIX_SKIP_MACOS=1 ./infra/scripts/start-all.sh`：不开 macOS App。
- `MATRIX_OPEN_WEB=0 ./infra/scripts/start-all.sh`：照常启动 Web，但不自动打开浏览器。
- `MATRIX_MACOS_REBUILD=1 ./infra/scripts/start-all.sh`：强制重新构建 macOS App。
- 自定义端口：`WEB_PORT=3005 ./infra/scripts/start-all.sh`（需同步把该来源加入 `OMNI_ALLOWED_ORIGINS`）。
- 停止后台服务（含 Web 端与 macOS App）：`./infra/scripts/stop-all.sh`。
- 单独重启本地图像生成服务（`mlx-vlm` Flux3 Pipeline / FLUX 3 Image Klein + PUP 提示词扩写，:8082）：`./infra/scripts/restart-imagegen.sh`（推荐先执行 `uv sync --project infra --extra imagegen` 使用锁定在 `infra/uv.lock` 的隔离环境 `infra/.venv`；旧版 `pip3 install -r infra/mlx-imagegen/requirements.txt` 仅作回退。未装 `mlx-vlm` 时 start-all 会跳过该服务并在 Web 侧栏显示 IMG: standby）。这是目前唯一仍使用 Python 的 MLX 服务，因为 MLX Swift 尚无 FLUX 3 扩散管线原生实现。
- 单独重启本地嵌入服务（MLX Swift，:8081）：`./infra/scripts/restart-embeddings.sh`。

#### 分端启动与常用命令
```bash
# 重启双核后端 (http://127.0.0.1:3000)
./infra/scripts/restart-server.sh

# 重启本地 MLX Swift 文本服务（Metal OOM / 长时间未响应时使用）
./infra/scripts/restart-mlx.sh
# 也可临时指定启动模型：./infra/scripts/restart-mlx.sh <mlx-model-id>
# 单独重启 VLM 服务（:8083）：./infra/scripts/restart-vlm.sh <mlx-vlm-model-id>

# 启动 Web 工作台 (http://localhost:3001)
cd ts-stack && bun run --cwd apps/web dev -- --port 3001

# 浏览器预览 WKWebView 渲染包（非原生宿主时自动播放演示流）
cd ts-stack && bun run dev:webview

# 构建 WKWebView 渲染包并同步到 macOS-App 资源目录（.app 打包脚本会自动调用）
cd ts-stack && bun run build:webview
./infra/scripts/build-webview-bundle.sh

# 启动或编译 CLI 独立二进制
cd ts-stack && bun run dev:cli
cd ts-stack && bun run build:cli
./ts-stack/apps/cli/dist/matrix-agent

# 打包并安装 macOS 原生桌面端 (Matrix Agent.app)
./infra/scripts/package-macos-app.sh             # 生成 apple-stack/macOS-App/dist/Matrix Agent.app
./infra/scripts/package-macos-app.sh --install   # 同时安装到 /Applications/Matrix Agent.app
open "apple-stack/macOS-App/dist/Matrix Agent.app"

# 停止所有后台服务
./infra/scripts/stop-all.sh
```

---

## 常用快捷键

| 端 | 快捷键 | 功能 |
| :--- | :--- | :--- |
| **Web** | `⌘N` / `⌘B` / `⌘⇧D` | 新建对话 / 折叠侧边栏 / 切换右侧面板（Chat 能力面板或 Code Diff） |
| **Web** | `Enter` / `Shift+Enter` / `Esc` | 发送 / 换行 / 中断流式生成 |
| **CLI** | `Ctrl+K` / `Ctrl+S` / `Ctrl+N` | 选择模型 / 切换历史会话 / 新建对话 |
| **macOS** | `Option + Space` / `Option + Shift + Space` | 全局呼出统一悬浮窗（`Esc` 隐藏） |

---

## REST API（`MASTRA_API_PREFIX`，默认 `/api/mastra`）

服务端只暴露两个命名空间：`@mastra/hono` MastraServer 的**原生 Mastra 路由**（`{MASTRA_API_PREFIX}/*`）与自定义 **Matrix 路由**（`{MASTRA_API_PREFIX}/matrix/*`），旧的 `/api/v1` 命名空间已删除。

| 模块 | 接口 | 说明 |
| :--- | :--- | :--- |
| **Agents** | `POST /api/mastra/agents/matrixChat/generate` · `POST .../stream` | 原生 Mastra agent 生成与非流式/SSE 流式回答 |
| **Memory** | `/api/mastra/memory/*`（原生） | Working Memory 用户画像、`pgvector` 长期记忆检索与线程管理 |
| **Workflows** | `GET /api/mastra/workflows` · `POST /api/mastra/workflows/*` | 运行工作流并恢复 `suspend()` 人工审批节点 |
| **RAG** | `GET /api/mastra/matrix/rag/documents` · `POST /api/mastra/matrix/rag/ingest` · `POST /api/mastra/matrix/rag/query` · `DELETE .../rag/documents/:id` · `POST .../rag/reindex` | `@mastra/rag` 文档切片入库、混合语义检索与索引重建 |
| **Network** | `GET /api/mastra/matrix/network/agents` · `POST /api/mastra/matrix/network/run` · `POST /api/mastra/agents/networkSupervisor/network`（原生流） | 专家列表与多智能体协同任务执行（非流式 + `@mastra/client-js` 原生 `agent.network()` 流） |
| **Evals / Scorers** | `GET /api/mastra/matrix/evals` · `GET /api/mastra/scores/scorers` | Mastra Evals 质量汇总与原生 scorers 能力 |
| **Observability** | `GET /api/mastra/observability/traces` · `GET /api/mastra/matrix/observability/summary` · `GET /api/mastra/logs` | 原生 Observability 链路追踪（`@mastra/observability`，Studio 可视化，可选 OTLP 导出）与日志查询 |
| **Sessions / Approvals / Events** | `POST /api/mastra/matrix/sessions/:id/messages` · `POST .../abort` · `GET /api/mastra/matrix/events`（SSE） | 会话、审批门控与全局 SSE 事件总线 |
| **A2A** | `GET /api/mastra/.well-known/:agentId/agent-card.json` · `/api/mastra/a2a/:agentId` | 原生 Agent-to-Agent 协议端点 |
| **Studio / Hono** | `GET /api/mastra/openapi.json` · `bun run studio`（`:4111`） | `@mastra/hono` 适配器（受同一 Host / Origin / Bearer 鉴权保护），Mastra Studio 调试台由官方 CLI 独立启动并连接 |
| **Deployers** | `MASTRA_DEPLOYER=none\|vercel\|cloudflare\|netlify` · `bun run mastra:build` | 通过 `src/mastra/index.ts` 与 `@mastra/deployer-vercel` / `-cloudflare` / `-netlify` 打包部署（默认自建 Bun + Hono） |

---

## 会话回合与中断语义

- 同一会话的请求按 **FIFO 串行**执行：上一回合结束前，`POST /api/mastra/matrix/sessions/:id/messages` 返回 `202` 并进入队列，避免同一会话的并发输出互相干扰。
- **OpenCode 原生命令和技能回合使用远端权威回复**：回合结束后读取 `session.context`，把 `content[]` 映射为有序 `text / reasoning / tool` parts，随 `message.completed.parts` 下发并持久化；SSE delta 仅用于实时预览，不再作为最终文本来源。没有文本回答时不再写入占位符，而是保留 parts 并标记 `finish / error / interrupted`。
- **撤回与重做**：按消息来源同步 Mastra 历史与 OpenCode 远端回合。图片回合及派发前被拒绝的委派请求不计入对话记忆。临时委派只计入父级 Mastra 回合。原生命令和技能的请求、回复共享 `turnId`，以 `engine=opencode` 和 `executionScope=persistent` 标记。
- **实时 parts 流式渲染**：服务端在回合进行中发送 `message.part.started / delta / updated`，四端按 `partId` 增量渲染 `reasoning / tool / text` 的真实顺序；OpenCode 原生回合结束时使用远端 `parts` 校准。
- **会话删除清理远端**：删除 Matrix Code 会话时 best-effort 调用 OpenCode `session.remove`，避免遗留孤儿会话。
- `POST /api/mastra/matrix/sessions/:id/abort` 会中断当前回合并**丢弃尚未开始的排队消息**；中断期间新的发送/截断/删除请求返回 `409 SESSION_BUSY`，完成后再重试。
- 删除或截断会话会先停止当前回合并等待其落盘，再执行破坏性操作；删除/截断不会把中断产生的半成品答案写回会话。
- SSE 断点续传只使用可回放的真实事件 ID；心跳帧不再携带 SSE `id`，避免覆盖客户端 `Last-Event-ID`。

## 校验与构建

```bash
# Biome 静态检查与代码格式化
cd ts-stack && bun run lint
cd ts-stack && bun run format       # 写入格式化（format:check 仅检查，check:fix 格式化+自动修复）

# 全仓 TypeScript 类型检查（Turborepo 并行 + 本地缓存）
cd ts-stack && bun run typecheck

# 全仓测试（Turborepo 并行 + 本地缓存）
cd ts-stack && bun run test

# 全仓构建（CLI + Web + WebView，Turborepo 本地缓存）
cd ts-stack && bun run build

# Swift 单元测试（AgentCoreKit）
cd ts-stack && bun run test:swift

# 按需单独构建 Web / WKWebView 渲染包
cd ts-stack && bun run build:web
cd ts-stack && bun run build:webview

# Swift 6 严格并发构建（AgentCoreKit + macOS App）
# 先独立构建并打包 WebView 资源（SPM 不再内嵌构建插件）
./infra/scripts/build-webview-bundle.sh
swift build --package-path apple-stack/macOS-App
```
