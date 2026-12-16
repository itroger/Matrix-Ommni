# MLX Swift 原生推理迁移报告

## 目标

将 Matrix Agent 的本地 MLX 推理从 Python 独立服务迁移到 Apple Silicon 原生 MLX Swift，消除文本 / VLM / 嵌入服务的 Python 运行时依赖，同时保持现有 OpenAI 兼容 HTTP 协议、端口与 TS 侧调用方不变。

## 实现

- 新增 `apple-stack/MLXSwiftServer` Swift Package（依赖 `mlx-swift-lm 3.33.0`、`mlx-swift 0.33.x`、`swift-huggingface`、`swift-transformers`），提供单一可执行文件 `mlx-swift-server`：
  - `mlx-swift-server text --model <id> --host 127.0.0.1 --port 8080`
  - `mlx-swift-server vlm --model <id> --host 127.0.0.1 --port 8083`
  - `mlx-swift-server embeddings --model <id> --host 127.0.0.1 --port 8081`
- HTTP/1.1 + SSE 服务基于 Network.framework 实现（支持 Content-Length、chunked、`100-continue`、Host 校验、流式 chunked 响应）。
- OpenAI 兼容接口：
  - `GET /health`（含 `engine: "mlx-swift"` 与 `loaded` 标记）
  - `GET /v1/models`（返回 `loaded`、`context_window`、`max_output_tokens`、模态与工具能力）
  - `POST /v1/chat/completions`（流式/非流式、system/user/assistant/tool 消息、工具调用、图片/音频 data URL、停止词、reasoning_content、usage）
  - `POST /v1/embeddings`（单条/批量输入、维度截断、L2 归一化、usage）
  - `POST /unload`（释放权重）
- 直接解析 `~/.cache/huggingface/hub` 已有 MLX 快照，不重复下载；不存在的模型才通过 `swift-huggingface` 下载。
- 模型加载异步进行，`/health` 与 `/v1/models` 立即可用；进程内串行门锁保证单模型单请求生成。
- 为 FLUX 3 Klein PUP 等 `preprocessor_config.json` 缺少 `processor_class` 的 VLM 快照创建轻量 symlink overlay，合并 `processor_config.json` 中的声明，不复制权重。
- 新增 `infra/scripts/build-mlx-swift.sh`、`restart-embeddings.sh`，改写 `restart-mlx.sh` / `restart-vlm.sh` / `start-all.sh` / `bootstrap-macos.sh` / `launchd` / `stop-all.sh` / `install-launchd.sh`。
- 删除 `infra/mlx-embeddings/server.py` 与相关 Python 依赖；`infra/pyproject.toml` 仅保留 FLUX 3 `imagegen` extra。

## 保留的 Python 例外

FLUX 3 扩散管线（`infra/mlx-imagegen/server.py`，`:8082`）暂时保留 Python `mlx-vlm`，因为 `mlx-swift-lm` 与 mlx-swift 生态目前没有 FLUX 3 原生 Swift 实现。文本、VLM、嵌入三个 Python MLX 服务已全部替换为 MLX Swift。

## 验证

- `cd apple-stack/MLXSwiftServer && swift test`：8 项测试通过。
- `swift build -c release`：通过。
- 真实模型端到端验证：
  - 嵌入：`mlx-community/embeddinggemma-2-8bit`，2 条输入返回 2304 维单位向量。
  - 文本：`mlx-community/gemma-4-e4b-it-OptiQ-4bit`，非流式与流式 SSE (`include_usage`) 均正常。
  - VLM：`mlx-community/flux-3-image-klein-pup-4bit`，本地快照加载与生成正常。
- `python3 -m py_compile infra/common/security.py infra/mlx-imagegen/server.py && python3 -m unittest discover -s infra/tests -v`。
- `bash -n infra/scripts/*.sh`。
