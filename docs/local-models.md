# 本地模型运行指南

从仓库根目录运行以下脚本。配置见 [.env.example](../.env.example)，在本机 `.env` 修改。单独编译 Swift 服务可运行 `./infra/scripts/build-mlx-swift.sh`。

| 服务 | 默认端口 | 配置 | 单独重启 |
|---|---:|---|---|
| 文本 | 8080 | `MLX_DEFAULT_MODEL`、`MLX_MODELS`、`MLX_BASE_URL` | `./infra/scripts/restart-mlx.sh` |
| 视觉 | 8083 | `MLX_VLM_MODEL`、`MLX_VLM_BASE_URL` | `./infra/scripts/restart-vlm.sh <mlx-model-id>` |
| 嵌入 | 8081 | `MLX_EMBEDDING_MODEL`、`EMBEDDING_BASE_URL` | `./infra/scripts/restart-embeddings.sh` |
| 图片生成与编辑 | 8082 | `MLX_IMAGE_UPSAMPLE`、`MLX_IMAGE_PUP_KEEP` | `./infra/scripts/restart-imagegen.sh` |

## 文本与视觉

使用 `mlx-swift-lm` 加载 Apple Silicon 模型，优先复用 `~/.cache/huggingface/hub` 中的快照。模型选择器读取配置的型号，切换文本模型时按需重启进程。使用 `./infra/scripts/restart-mlx.sh <mlx-model-id>` 可临时指定型号。视觉服务使用独立端口，`MLX_VLM_AUTO_IMAGE` 控制图片输入的自动路由。

[MLXSerialQueue](../ts-stack/packages/core-infra/src/llm/mlx-queue.ts) 协调共享统一内存的任务。初始优先级依次为聊天、编程、图片、嵌入、后台记忆和后台评估。等待过久的任务可以提升优先级。排查超时时，分别记录排队、首次加载与热启动推理耗时，再调整 `MLX_TIMEOUT_MS` 和生成上限。

## 嵌入与索引

服务端的 `MLX_EMBEDDING_MODEL`、`MLX_EMBEDDING_DIMENSIONS` 必须与调用端的 `EMBEDDING_MODEL`、`EMBEDDING_DIMENSIONS` 匹配。示例使用 2304 维 EmbeddingGemma，向量索引采用 halfvec HNSW。切换模型前备份数据库，即便维度相同也需要[重新生成向量](migration.md)。

## 图片服务

先运行 `uv sync --project infra --locked --extra imagegen`。可通过 `MATRIX_PYTHON` 指定已有解释器。图片服务是唯一需要 Python 的本地 MLX 服务。

`infra/mlx-imagegen/server.py` 在 `:8082` 暴露 `/v1/images/generations`、`/v1/images/edits` 与 `/v1/images/upsample`，基于 `mlx-vlm` Flux3 Pipeline 运行 `mlx-community/flux-3-image-klein-bf16`（FLUX 3 Image Klein，约 20 GB 权重、首次使用需在 Hugging Face 接受 FLUX Kommunity License）。生成/编辑默认先经 **FLUX 3 Klein Prompt Upsampler（PUP，`mlx-community/flux-3-image-klein-pup-4bit`，Qwen3.5-9B VLM 微调，Apache-2.0、约 5.6 GB）** 把简短请求扩写成 Klein 最佳的完整场景描述（mlx-vlm 内置官方 system prompts、贪心解码、t2i 1.5 / i2i 0 presence penalty、bbox 规划与参考图预处理；编辑请求会把参考图一并交给 PUP 生成有依据的编辑指令）；4-bit PUP 每次扩写后自动卸载（`MLX_IMAGE_PUP_KEEP=1` 可驻留），`MLX_IMAGE_UPSAMPLE=0` 或请求级 `upsample: false` 可关闭，响应会同时返回原始 `prompt`、实际送入模型的 `final_prompt` 与 `upsampled` 标志。Agent 通过 `image.generate` / `image.edit` MCP 工具调用（短小生动的请求即可，1024² 约 1–3 分钟），结果 PNG 落盘 `~/Library/Application Support/matrix-agent/images` 并默认以 base64 内联到工具结果，Web / macOS 端 Transcript 直接渲染图片。

## 验证

在 `ts-stack` 执行 `bun run bench:local-models` 检查离线基准。模型服务启动后再加 `--live`。比较时保持模型、输入和生成上限一致，分开记录冷启动和重复请求。端到端验证见[已知问题](known-issues.md)。
