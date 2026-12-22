# 本地模型运行指南

从仓库根目录运行以下脚本。配置见 [.env.example](../.env.example)，在本机 `.env` 修改。单独编译 Swift 服务可运行 `./infra/scripts/build-mlx-swift.sh`。

| 服务 | 默认端口 | 配置 | 单独重启 |
|---|---:|---|---|
| 文本 | 8080 | `MLX_DEFAULT_MODEL`、`MLX_MODELS`、`MLX_BASE_URL` | `./infra/scripts/restart-mlx.sh` |
| 视觉 | 8083 | `MLX_VLM_MODEL`、`MLX_VLM_BASE_URL` | `./infra/scripts/restart-vlm.sh <mlx-model-id>` |
| 嵌入 | 8081 | `MLX_EMBEDDING_MODEL`、`EMBEDDING_BASE_URL` | `./infra/scripts/restart-embeddings.sh` |
| 图片生成与编辑 | 8082 | `MLX_IMAGE_UPSAMPLE`、`MLX_IMAGE_PUP_KEEP` | `./infra/scripts/restart-imagegen.sh` |

本地对话上传图片或音频时，视觉服务（8083）加载当前选择的模型，未指定时使用默认对话模型。请选择支持相应输入的模型。只有显式选择「图片」模式时，才使用 `MLX_VLM_MODEL`（默认 FLUX 3 Klein PUP）扩写提示词。

默认本地模型是 `mlx-community/gemma-4-26b-a4b-it-4bit`，纯文本请求使用 8080。可选的 `mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit`是图文模型，`mlx-swift-lm` 只通过 `VLMModelFactory` 提供支持，因此即使它写在 `MLX_DEFAULT_MODEL` / `MLX_MODELS` 中，也会自动路由到视觉服务（8083），由 `restart-vlm.sh <model-id>` 加载；`MLX_VLM_MODEL` 仍专用于「图片」模式的 FLUX 3 Klein PUP。`restart-mlx.sh` 收到这类模型时会自动转交给 `restart-vlm.sh`。

## 模型注册与统一内存

调用 `GET /health` 可查看 `services.modelRegistry`。每个条目由服务类型 `kind` 和 `modelId` 标识。注册中心复用 [ModelRouter](../ts-stack/packages/core-infra/src/llm/model-router.ts) 的能力档案，列出能力、上下文窗口、端点、量化方式、估算内存和切换策略。量化方式从型号推断。内存按工作负载下限和可识别的参数量、位宽估算，实际峰值还受上下文、图像尺寸和系统负载影响。

- `downloadStatus` 检查本地目录与 Hugging Face 快照。发现配置和非空权重时显示 `cached`，文件不全时显示 `partial`，无法确认时显示 `unknown`。检查不校验文件哈希，也不会触发下载。
- `runtimeStatus` 依据服务上报的型号与权重状态显示 `loaded`、`unloaded` 或 `unknown`。远程端点标记为 `external`，不参与本机卸载。
- `switchPolicy` 为 `exclusive` 的文本、视觉、图片服务共用一个大模型位置。嵌入采用 `budget` 策略，合计估算值在队列预算（默认物理内存的 75%）内时可与一个大模型共存。预算用于决定是否保留其他权重，单个模型仍可能超过机器容量。

整套启动时预热 `MLX_DEFAULT_MODEL` 所在服务（Muse-Glimmer 经视觉服务 8083，文本模型经文本服务 8080），另一路模型与嵌入按需加载。单独运行 `restart-vlm.sh` 仍执行生成验证，加 `--lazy` 作为型号后的第二个参数可只检查服务。Matrix 在队列内向已识别的本机服务发送 `POST /unload`，确认释放后才执行新任务。服务忙碌或明确卸载失败会中止切换。无法识别或探测的服务不会被强制停止。直接调用各模型端口、手动预加载或同时运行多个 Agent Server 会绕过同一进程的队列。

## 文本与视觉

使用 `mlx-swift-lm` 加载 Apple Silicon 模型，优先复用 `~/.cache/huggingface/hub` 中的快照。模型选择器读取配置的型号，切换模型时按需重启对应进程（网关按模型自动选择文本 8080 或视觉 8083）。使用 `./infra/scripts/restart-mlx.sh <mlx-model-id>` 可临时指定型号（图文模型会转交 `restart-vlm.sh`）。视觉服务使用独立端口，`MLX_VLM_AUTO_IMAGE` 控制图片输入的自动路由。

[MLXSerialQueue](../ts-stack/packages/core-infra/src/llm/mlx-queue.ts) 协调共享统一内存的任务。初始优先级依次为聊天、编程、图片、嵌入、后台记忆和后台评估。等待过久的任务可以提升优先级。本地聊天使用 `MLX_CHAT_FIRST_TOKEN_TIMEOUT_MS`，本地编程使用 `MLX_CODE_FIRST_TOKEN_TIMEOUT_MS`，两者默认均为 300000 毫秒。从调用 Mastra 流接口前到每步输出首个非空文字、思考或工具调用，超时取对应配置和 `MLX_TIMEOUT_MS` 中的较大值。开始输出后恢复 `MLX_TIMEOUT_MS` 的空闲超时。排查超时时，分别记录排队、首次加载与热启动推理耗时，再调整 `MLX_TIMEOUT_MS` 和生成上限。

## 嵌入与索引

服务端的 `MLX_EMBEDDING_MODEL`、`MLX_EMBEDDING_DIMENSIONS` 必须与调用端的 `EMBEDDING_MODEL`、`EMBEDDING_DIMENSIONS` 匹配。示例使用 2304 维 EmbeddingGemma，向量索引采用 halfvec HNSW。切换模型前备份数据库，即便维度相同也需要[重新生成向量](migration.md)。

## 图片服务

先运行 `uv sync --project infra --locked --extra imagegen`。可通过 `MATRIX_PYTHON` 指定已有解释器。图片服务是唯一需要 Python 的本地 MLX 服务。

`infra/mlx-imagegen/server.py` 在 `:8082` 暴露 `/v1/images/generations`、`/v1/images/edits` 与 `/v1/images/upsample`，基于 `mlx-vlm` Flux3 Pipeline 运行 `mlx-community/flux-3-image-klein-bf16`（FLUX 3 Image Klein，约 20 GB 权重、首次使用需在 Hugging Face 接受 FLUX Kommunity License）。生成/编辑默认先经 **FLUX 3 Klein Prompt Upsampler（PUP，`mlx-community/flux-3-image-klein-pup-4bit`，Qwen3.5-9B VLM 微调，Apache-2.0、约 5.6 GB）** 把简短请求扩写成 Klein 最佳的完整场景描述（mlx-vlm 内置官方 system prompts、贪心解码、t2i 1.5 / i2i 0 presence penalty、bbox 规划与参考图预处理；编辑请求会把参考图一并交给 PUP 生成有依据的编辑指令）；4-bit PUP 每次扩写后自动卸载（`MLX_IMAGE_PUP_KEEP=1` 可驻留），`MLX_IMAGE_UPSAMPLE=0` 或请求级 `upsample: false` 可关闭，响应会同时返回原始 `prompt`、实际送入模型的 `final_prompt` 与 `upsampled` 标志。Agent 通过 `image.generate` / `image.edit` MCP 工具调用（短小生动的请求即可，1024² 约 1–3 分钟），结果 PNG 落盘 `~/Library/Application Support/matrix-agent/images` 并默认以 base64 内联到工具结果，Web / macOS 端 Transcript 直接渲染图片。

## 验证

在 `ts-stack` 执行 `bun run bench:local-models` 检查离线基准。模型服务启动后再加 `--live`。比较时保持模型、输入和生成上限一致，分开记录冷启动和重复请求。端到端验证见[已知问题](known-issues.md)。
