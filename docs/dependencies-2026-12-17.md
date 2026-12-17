# Matrix-AI 依赖审计 · 2026-12-17

72 个外部直接依赖中，43 个与上游一致，29 个有新版。另列 7 项配套工具。完整清单见 [CSV](dependencies-2026-12-17.csv)。

## 升级顺序

1. **优先修复 pgvector**。本地 matrix 和 omni_agent 的 installed_version 均为 0.8.0。Homebrew 安装的 0.8.7_1 没有反映在 PostgreSQL 16 的扩展目录。按 [官方安全公告](https://www.postgresql.org/about/news/pgvector-082-released-3245/)，0.8.2 修复并行构建 HNSW 索引的缓冲区溢出。建议先在备份副本用 PG16 对应的 0.8.7 测试升级，核验扩展版本、向量检索和索引，再更新两库与 infra/scripts/bootstrap-macos.sh 第 43 行的回退版本。1.0 单独评估。
2. **近期维护**。Python 先在隔离环境验证 3.13.18 并锁定依赖。Mastra 先测 pg 和 evals 补丁，再测 memory 1.44.0。保留 core 和 zod 的 overrides，执行 mastra:compat，验证历史会话、向量写入与召回、评分，并复查 MatrixPgVector、MatrixTokenLimiter 是否仍需保留。更新 Vite、Turbo、Node 和 React 类型补丁，跑 typecheck、测试和双端构建。
3. **成组验证**。OpenCode CLI 与客户端同步到 2.6.0，测试服务发现、流式事件、审批和取消。OpenTUI 两包同步升级，测试键盘和终端布局。Streamdown 与数学、图表插件一起测 Web 和 WebView。先单测 mlx-vlm 的 FLUX 3 出图，再升级 FastAPI、Pydantic 和 Uvicorn，验证接口和错误响应。
4. **暂缓跨代升级**。当前 @mastra/hono 要求 hono ^4.13.5，@opentui/solid 要求 solid-js ^1.9.12。AI SDK 三包跨两个主版本，需联测本地模型与工具调用。TypeScript 先用 6.0.3 验证 Node、Bun 类型、语音发送和 LSP Worker，再评估 7。swift-huggingface 1.x 超出现有 SwiftPM 范围。其余小版更新按功能需要排期，传递依赖优先由上游包带动。

## 数据口径

npm 直接版本来自 9 份清单对应的本机安装并与 bun.lock 核对。CSV 的 Bun 全锁表含直接包，合并同名包并保留各版本，覆盖 1,420 条外部记录，排除 8 个本地工作区。Swift 取 4 个受版本控制的 Package.resolved。Python 没有项目锁文件和 infra/.venv，按默认 python3 的已安装元数据递归统计当前平台依赖，未启用的额外功能不计入。

上游采用 npm latest、PyPI 当前发布、GitHub 稳定数字标签或正式发布、Homebrew stable。npm 的 latest 可能指向预发布或旧分支。链接指向动态上游，表中为查询当日快照。未做全量漏洞扫描或新版安装回归。

## 配套工具（7）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[pgvector](https://github.com/pgvector/pgvector/tags)|0.8.0|**1.0.0**|两个数据库均为 0.8.0，Homebrew 另装 0.8.7_1|
|[PostgreSQL](https://formulae.brew.sh/formula/postgresql@19)|16.16|**19.0**|16 分支已最新|
|[OpenCode v2](https://www.npmjs.com/package/@opencode/cli)|2.5.1|**2.6.0**|对照 @opencode/cli|
|[Python](https://formulae.brew.sh/formula/python@3.13)|3.13.5|**3.15.3**|项目 ≥3.11 且 <3.14，建议 3.13.18|
|[uv](https://pypi.org/project/uv/)|未找到|**0.13.17**|可选|
|[XcodeGen](https://formulae.brew.sh/formula/xcodegen)|2.44.1|**2.49.1**|Homebrew|
|[Bun](https://www.npmjs.com/package/bun)|1.4.5|1.4.5|packageManager|

## npm 直接（59）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[@ai-sdk/openai-compatible](https://www.npmjs.com/package/@ai-sdk/openai-compatible)|1.0.65|**3.0.107**|core-infra 运行 ^1.0.65|
|[@ai-sdk/provider](https://www.npmjs.com/package/@ai-sdk/provider)|2.0.5|**4.0.42**|core-infra 运行 ^2.0.0|
|[@ast-grep/napi](https://www.npmjs.com/package/@ast-grep/napi)|0.40.5|**0.51.4**|agent-server 运行 0.40.5|
|[@mastra/evals](https://www.npmjs.com/package/@mastra/evals)|1.10.13|**1.10.14**|agent-server 运行 ^1.10.13|
|[@mastra/memory](https://www.npmjs.com/package/@mastra/memory)|1.43.0|**1.44.0**|agent-server 运行 ^1.43.0|
|[@mastra/pg](https://www.npmjs.com/package/@mastra/pg)|1.40.0|**1.40.1**|agent-server 运行 ^1.40.0|
|[@opencode/client](https://www.npmjs.com/package/@opencode/client)|2.5.1|**2.6.0**|agent-server 运行 2.5.1|
|[@opentelemetry/api](https://www.npmjs.com/package/@opentelemetry/api)|1.9.0|**1.10.0**|agent-server 运行 ^1.9.0|
|[@opentui/core](https://www.npmjs.com/package/@opentui/core)|0.9.17|**0.9.18**|cli 运行 0.9.17|
|[@opentui/solid](https://www.npmjs.com/package/@opentui/solid)|0.9.17|**0.9.18**|cli 运行 0.9.17|
|[@streamdown/math](https://www.npmjs.com/package/@streamdown/math)|1.0.4|**1.1.0**|markdown-renderer 运行 ^1.0.4|
|[@streamdown/mermaid](https://www.npmjs.com/package/@streamdown/mermaid)|1.0.4|**1.0.6**|markdown-renderer 运行 ^1.0.4|
|[@types/node](https://www.npmjs.com/package/@types/node)|26.6.11|**26.6.12**|web 开发 ^26.6.11|
|[@types/react](https://www.npmjs.com/package/@types/react)|19.3.3|**19.3.4**|web 开发 ^19.3.3 / webview 开发 ^19.3.3 / markdown-renderer 开发 ^19.1.0|
|[ai](https://www.npmjs.com/package/ai)|5.0.297|**7.1.10**|agent-server 运行 ^5.0.297 / core-infra 运行 ^5.0.297|
|[hono](https://www.npmjs.com/package/hono)|4.13.23|**5.0.3**|agent-server 运行 ^4.7.10|
|[katex](https://www.npmjs.com/package/katex)|0.16.47|**0.19.1**|web 运行 ^0.16.27 / webview 运行 ^0.16.27|
|[lucide-react](https://www.npmjs.com/package/lucide-react)|1.89.0|**1.94.0**|web 运行 ^1.89.0|
|[solid-js](https://www.npmjs.com/package/solid-js)|1.9.20|**2.0.5**|cli 运行 ^1.9.20|
|[streamdown](https://www.npmjs.com/package/streamdown)|2.8.1|**2.8.3**|web 运行 2.8.1 / webview 运行 2.8.1 / markdown-renderer 运行 2.8.1|
|[turbo](https://www.npmjs.com/package/turbo)|2.11.15|**2.11.17**|ts-stack 开发 ^2.11.15|
|[typescript](https://www.npmjs.com/package/typescript)|5.9.3|**7.0.2**|ts-stack 开发 ^5.8.0 / webview 开发 ^5.8.0 / agent-server 运行 5.9.3|
|[vite](https://www.npmjs.com/package/vite)|8.4.2|**8.4.4**|web 开发 ^8.4.2 / webview 开发 ^8.4.2|
|[vscode-languageserver-protocol](https://www.npmjs.com/package/vscode-languageserver-protocol)|3.17.5|**3.18.7**|agent-server 运行 3.17.5|
|[@ast-grep/lang-swift](https://www.npmjs.com/package/@ast-grep/lang-swift)|0.0.9|0.0.9|agent-server 运行 0.0.9|
|[@biomejs/biome](https://www.npmjs.com/package/@biomejs/biome)|2.6.11|2.6.11|ts-stack 开发 ^2.6.11|
|[@huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers)|4.3.2|4.3.2|web 运行 ^4.3.2|
|[@mastra/client-js](https://www.npmjs.com/package/@mastra/client-js)|1.65.0|1.65.0|client-sdk 运行 ^1.65.0|
|[@mastra/core](https://www.npmjs.com/package/@mastra/core)|1.89.0|1.89.0|agent-server 运行 ^1.89.0|
|[@mastra/deployer-cloudflare](https://www.npmjs.com/package/@mastra/deployer-cloudflare)|1.3.3|1.3.3|agent-server 可选 ^1.3.3|
|[@mastra/deployer-netlify](https://www.npmjs.com/package/@mastra/deployer-netlify)|1.2.48|1.2.48|agent-server 可选 ^1.2.48|
|[@mastra/deployer-vercel](https://www.npmjs.com/package/@mastra/deployer-vercel)|1.2.48|1.2.48|agent-server 可选 ^1.2.48|
|[@mastra/hono](https://www.npmjs.com/package/@mastra/hono)|1.7.31|1.7.31|agent-server 运行 ^1.7.31|
|[@mastra/loggers](https://www.npmjs.com/package/@mastra/loggers)|1.3.12|1.3.12|agent-server 运行 ^1.3.12|
|[@mastra/mcp](https://www.npmjs.com/package/@mastra/mcp)|2.13.0|2.13.0|agent-server 运行 ^2.13.0|
|[@mastra/observability](https://www.npmjs.com/package/@mastra/observability)|1.25.1|1.25.1|agent-server 运行 ^1.25.1|
|[@mastra/otel-exporter](https://www.npmjs.com/package/@mastra/otel-exporter)|1.6.5|1.6.5|agent-server 运行 ^1.6.5|
|[@mastra/rag](https://www.npmjs.com/package/@mastra/rag)|2.8.3|2.8.3|agent-server 运行 ^2.8.3|
|[@mastra/voice-openai](https://www.npmjs.com/package/@mastra/voice-openai)|0.13.5|0.13.5|agent-server 运行 ^0.13.5|
|[@mastra/voice-openai-realtime](https://www.npmjs.com/package/@mastra/voice-openai-realtime)|0.14.12|0.14.12|agent-server 运行 ^0.14.12|
|[@monaco-editor/react](https://www.npmjs.com/package/@monaco-editor/react)|4.7.0|4.7.0|web 运行 ^4.7.0|
|[@streamdown/code](https://www.npmjs.com/package/@streamdown/code)|2.0.1|2.0.1|markdown-renderer 运行 ^2.0.1|
|[@tailwindcss/vite](https://www.npmjs.com/package/@tailwindcss/vite)|4.3.5|4.3.5|web 开发 ^4.3.5 / webview 开发 ^4.3.5|
|[@tanstack/react-query](https://www.npmjs.com/package/@tanstack/react-query)|5.108.7|5.108.7|web 运行 ^5.108.7|
|[@types/bun](https://www.npmjs.com/package/@types/bun)|1.4.5|1.4.5|ts-stack 开发 1.4.5|
|[@types/pg](https://www.npmjs.com/package/@types/pg)|8.23.1|8.23.1|core-infra 开发 ^8.11.14|
|[@types/react-dom](https://www.npmjs.com/package/@types/react-dom)|19.3.0|19.3.0|web 开发 ^19.3.0 / webview 开发 ^19.3.0 / markdown-renderer 开发 ^19.1.0|
|[@vitejs/plugin-react](https://www.npmjs.com/package/@vitejs/plugin-react)|6.3.1|6.3.1|web 开发 ^6.3.1 / webview 开发 ^6.3.1|
|[diff](https://www.npmjs.com/package/diff)|9.0.0|9.0.0|agent-server 运行 9.0.0|
|[drizzle-kit](https://www.npmjs.com/package/drizzle-kit)|0.31.11|0.31.11|core-infra 开发 ^0.31.11|
|[drizzle-orm](https://www.npmjs.com/package/drizzle-orm)|0.45.4|0.45.4|core-infra 运行 ^0.45.4|
|[eventsource-parser](https://www.npmjs.com/package/eventsource-parser)|4.1.3|4.1.3|client-sdk 运行 ^4.1.3|
|[mastra](https://www.npmjs.com/package/mastra)|1.43.0|1.43.0|agent-server 开发 ^1.43.0|
|[pg](https://www.npmjs.com/package/pg)|8.23.1|8.23.1|agent-server 运行 ^8.16.0 / core-infra 运行 ^8.16.0|
|[react](https://www.npmjs.com/package/react)|19.3.1|19.3.1|web 运行 ^19.3.1 / webview 运行 ^19.3.1 / markdown-renderer peer ^19.1.0|
|[react-dom](https://www.npmjs.com/package/react-dom)|19.3.1|19.3.1|web 运行 ^19.3.1 / webview 运行 ^19.3.1 / markdown-renderer peer ^19.1.0|
|[tailwindcss](https://www.npmjs.com/package/tailwindcss)|4.3.5|4.3.5|web 开发 ^4.3.5 / webview 开发 ^4.3.5|
|[zod](https://www.npmjs.com/package/zod)|4.6.7|4.6.7|shared-types 运行 ^4.6.7 / agent-server 运行 ^4.6.7 / core-infra 运行 ^4.6.7|
|[zustand](https://www.npmjs.com/package/zustand)|5.1.0|5.1.0|web 运行 ^5.1.0|

## Swift 直接（8）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[swift-huggingface](https://github.com/huggingface/swift-huggingface/tags)|0.13.0|**1.0.2**|≥0.9.0，<1 MLXSwiftServer 0.13.0|
|[eventsource](https://github.com/mattt/EventSource/tags)|1.6.1|1.6.1|≥1.4.0 MLXSwiftServer 1.6.1 / AgentCoreKit 1.6.1 / iOS-App 1.6.1 / macOS-App 1.6.1|
|[mlx-swift](https://github.com/ml-explore/mlx-swift/tags)|0.33.1|0.33.1|0.33.x MLXSwiftServer 0.33.1|
|[mlx-swift-lm](https://github.com/ml-explore/mlx-swift-lm/tags)|3.33.0|3.33.0|3.33.x MLXSwiftServer 3.33.0|
|[swift-openapi-generator](https://github.com/apple/swift-openapi-generator/tags)|1.14.4|1.14.4|≥1.9.0 AgentCoreKit 1.14.4 / iOS-App 1.14.4 / macOS-App 1.14.4|
|[swift-openapi-runtime](https://github.com/apple/swift-openapi-runtime/tags)|1.13.4|1.13.4|≥1.9.0 AgentCoreKit 1.13.4 / iOS-App 1.13.4 / macOS-App 1.13.4|
|[swift-openapi-urlsession](https://github.com/apple/swift-openapi-urlsession/tags)|1.4.0|1.4.0|≥1.4.0 AgentCoreKit 1.4.0 / iOS-App 1.4.0 / macOS-App 1.4.0|
|[swift-transformers](https://github.com/huggingface/swift-transformers/tags)|1.4.0|1.4.0|≥1.3.0 MLXSwiftServer 1.4.0|

## Python 直接（5）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[fastapi](https://pypi.org/project/fastapi/)|0.165.1|**0.168.1**|≥0.115.0|
|[mlx-vlm](https://pypi.org/project/mlx-vlm/)|0.8.2|**0.8.5**|≥0.8.2 可选|
|[pydantic](https://pypi.org/project/pydantic/)|2.11.7|**2.14.4**|≥2.0.0|
|[uvicorn](https://pypi.org/project/uvicorn/)|0.35.0|**0.58.0**|≥0.32.0|
|[pillow](https://pypi.org/project/pillow/)|13.0.0|13.0.0|≥10.0.0|

## Swift 传递（12）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[openapikit](https://github.com/mattpolzin/OpenAPIKit/tags)|6.4.0|**7.0.0**| AgentCoreKit 6.4.0 / iOS-App 6.4.0 / macOS-App 6.4.0|
|[swift-asn1](https://github.com/apple/swift-asn1/tags)|1.8.0|**1.8.1**| MLXSwiftServer 1.8.0|
|[swift-collections](https://github.com/apple/swift-collections/tags)|1.7.7|**1.7.8**| MLXSwiftServer 1.7.7 / AgentCoreKit 1.7.7 / iOS-App 1.7.7 / macOS-App 1.7.7|
|[swift-crypto](https://github.com/apple/swift-crypto/tags)|4.5.2|**5.3.0**| MLXSwiftServer 4.5.2|
|[swift-http-types](https://github.com/apple/swift-http-types/tags)|1.8.0, 1.9.0|**1.9.0**| AgentCoreKit 1.8.0 / iOS-App 1.9.0 / macOS-App 1.8.0|
|[swift-syntax](https://github.com/swiftlang/swift-syntax/tags)|603.0.2|**604.0.0**| MLXSwiftServer 603.0.2|
|[yams](https://github.com/jpsim/Yams/tags)|6.3.1|**6.4.1**| AgentCoreKit 6.3.1 / iOS-App 6.3.1 / macOS-App 6.3.1|
|[swift-algorithms](https://github.com/apple/swift-algorithms/tags)|1.2.1|1.2.1| AgentCoreKit 1.2.1 / iOS-App 1.2.1 / macOS-App 1.2.1|
|[swift-argument-parser](https://github.com/apple/swift-argument-parser/tags)|1.8.2|1.8.2| AgentCoreKit 1.8.2 / iOS-App 1.8.2 / macOS-App 1.8.2|
|[swift-jinja](https://github.com/huggingface/swift-jinja/tags)|3.4.0|3.4.0| MLXSwiftServer 3.4.0|
|[swift-numerics](https://github.com/apple/swift-numerics/tags)|1.1.1|1.1.1| MLXSwiftServer 1.1.1 / AgentCoreKit 1.1.1 / iOS-App 1.1.1 / macOS-App 1.1.1|
|[yyjson](https://github.com/ibireme/yyjson/tags)|0.13.0|0.13.0| MLXSwiftServer 0.13.0|

## Python 传递（61）

|依赖与来源|当前|上游最新|声明或来源|
|---|---|---|---|
|[annotated-doc](https://pypi.org/project/annotated-doc/)|0.0.5|**0.0.7**|当前解释器依赖树|
|[annotated-types](https://pypi.org/project/annotated-types/)|0.7.0|**0.8.0**|当前解释器依赖树|
|[charset-normalizer](https://pypi.org/project/charset-normalizer/)|3.4.2|**3.5.3**|当前解释器依赖树|
|[click](https://pypi.org/project/click/)|8.5.0|**8.5.1**|当前解释器依赖树|
|[cryptography](https://pypi.org/project/cryptography/)|51.0.0|**51.0.1**|当前解释器依赖树|
|[dill](https://pypi.org/project/dill/)|0.4.0|**0.4.1**|当前解释器依赖树|
|[filelock](https://pypi.org/project/filelock/)|4.3.2|**4.6.1**|当前解释器依赖树|
|[hf-xet](https://pypi.org/project/hf-xet/)|1.8.0|**1.8.2**|当前解释器依赖树|
|[httpx](https://pypi.org/project/httpx/)|0.28.1|**0.29.0**|当前解释器依赖树|
|[huggingface-hub](https://pypi.org/project/huggingface-hub/)|1.33.0|**2.7.0**|当前解释器依赖树|
|[idna](https://pypi.org/project/idna/)|3.20|**3.22**|当前解释器依赖树|
|[llguidance](https://pypi.org/project/llguidance/)|1.9.1|**1.10.1**|当前解释器依赖树|
|[markdown-it-py](https://pypi.org/project/markdown-it-py/)|4.2.0|**4.4.0**|当前解释器依赖树|
|[markupsafe](https://pypi.org/project/markupsafe/)|3.0.2|**3.0.4**|当前解释器依赖树|
|[mlx](https://pypi.org/project/mlx/)|0.32.4|**0.32.5**|当前解释器依赖树|
|[mlx-audio](https://pypi.org/project/mlx-audio/)|0.6.9|**0.6.12**|当前解释器依赖树|
|[mlx-metal](https://pypi.org/project/mlx-metal/)|0.32.4|**0.32.5**|当前解释器依赖树|
|[multiprocess](https://pypi.org/project/multiprocess/)|0.70.18|**0.70.19**|当前解释器依赖树|
|[numpy](https://pypi.org/project/numpy/)|2.3.1|**2.5.5**|当前解释器依赖树|
|[opentelemetry-api](https://pypi.org/project/opentelemetry-api/)|1.45.3|**1.46.1**|当前解释器依赖树|
|[packaging](https://pypi.org/project/packaging/)|25.0|**26.4**|当前解释器依赖树|
|[pandas](https://pypi.org/project/pandas/)|2.3.0|**3.1.2**|当前解释器依赖树|
|[pycparser](https://pypi.org/project/pycparser/)|2.22|**3.12**|当前解释器依赖树|
|[pydantic-core](https://pypi.org/project/pydantic-core/)|2.33.2|**2.50.5**|当前解释器依赖树|
|[pygments](https://pypi.org/project/pygments/)|2.19.2|**2.21.0**|当前解释器依赖树|
|[python-dateutil](https://pypi.org/project/python-dateutil/)|2.9.0.post0|**4.0.0**|当前解释器依赖树|
|[python-multipart](https://pypi.org/project/python-multipart/)|0.0.34|**0.0.35**|当前解释器依赖树|
|[pytz](https://pypi.org/project/pytz/)|2025.2|**2026.6**|当前解释器依赖树|
|[pyyaml](https://pypi.org/project/pyyaml/)|6.0.2|**6.0.5**|当前解释器依赖树|
|[regex](https://pypi.org/project/regex/)|2026.9.29|**2026.12.10**|当前解释器依赖树|
|[sentencepiece](https://pypi.org/project/sentencepiece/)|0.2.2|**0.2.3**|当前解释器依赖树|
|[tokenizers](https://pypi.org/project/tokenizers/)|0.23.3|**1.0.0**|当前解释器依赖树|
|[tqdm](https://pypi.org/project/tqdm/)|4.70.1|**4.70.2**|当前解释器依赖树|
|[transformers](https://pypi.org/project/transformers/)|5.22.1|**5.27.1**|当前解释器依赖树|
|[typer](https://pypi.org/project/typer/)|0.27.3|**0.29.4**|当前解释器依赖树|
|[tzdata](https://pypi.org/project/tzdata/)|2025.2|**2026.6**|当前解释器依赖树|
|[urllib3](https://pypi.org/project/urllib3/)|2.8.0|**2.8.1**|当前解释器依赖树|
|[websockets](https://pypi.org/project/websockets/)|15.0.1|**17.4**|当前解释器依赖树|
|[anyio](https://pypi.org/project/anyio/)|4.16.0|4.16.0|当前解释器依赖树|
|[certifi](https://pypi.org/project/certifi/)|2026.11.20|2026.11.20|当前解释器依赖树|
|[cffi](https://pypi.org/project/cffi/)|2.1.1|2.1.1|当前解释器依赖树|
|[datasets](https://pypi.org/project/datasets/)|5.2.0|5.2.0|当前解释器依赖树|
|[fsspec](https://pypi.org/project/fsspec/)|2026.9.0|2026.9.0|当前解释器依赖树|
|[h11](https://pypi.org/project/h11/)|0.16.0|0.16.0|当前解释器依赖树|
|[httpcore](https://pypi.org/project/httpcore/)|1.0.9|1.0.9|当前解释器依赖树|
|[jinja2](https://pypi.org/project/jinja2/)|3.1.6|3.1.6|当前解释器依赖树|
|[mdurl](https://pypi.org/project/mdurl/)|0.1.2|0.1.2|当前解释器依赖树|
|[miniaudio](https://pypi.org/project/miniaudio/)|1.73|1.73|当前解释器依赖树|
|[opencv-python](https://pypi.org/project/opencv-python/)|5.1.0.95|5.1.0.95|当前解释器依赖树|
|[pyarrow](https://pypi.org/project/pyarrow/)|26.0.1|26.0.1|当前解释器依赖树|
|[requests](https://pypi.org/project/requests/)|2.34.2|2.34.2|当前解释器依赖树|
|[rich](https://pypi.org/project/rich/)|15.0.0|15.0.0|当前解释器依赖树|
|[safetensors](https://pypi.org/project/safetensors/)|0.8.0|0.8.0|当前解释器依赖树|
|[scipy](https://pypi.org/project/scipy/)|1.18.1|1.18.1|当前解释器依赖树|
|[shellingham](https://pypi.org/project/shellingham/)|1.5.4|1.5.4|当前解释器依赖树|
|[six](https://pypi.org/project/six/)|1.17.0|1.17.0|当前解释器依赖树|
|[sounddevice](https://pypi.org/project/sounddevice/)|0.5.6|0.5.6|当前解释器依赖树|
|[starlette](https://pypi.org/project/starlette/)|1.10.0|1.10.0|当前解释器依赖树|
|[typing-extensions](https://pypi.org/project/typing-extensions/)|4.16.0|4.16.0|当前解释器依赖树|
|[typing-inspection](https://pypi.org/project/typing-inspection/)|0.4.5|0.4.5|当前解释器依赖树|
|[xxhash](https://pypi.org/project/xxhash/)|4.1.0|4.1.0|当前解释器依赖树|
