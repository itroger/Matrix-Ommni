"""Minimal OpenAI-compatible embedding server backed by mlx-embeddings.

mlx-embeddings only ships a Python API, so this file wraps it in the
`POST /v1/embeddings` shape the Matrix agent-server expects. It is intentionally
small and dependency-light (fastapi + uvicorn + mlx-embeddings).

Environment variables:
  MLX_EMBEDDING_MODEL       HF repo / local path (default: multilingual-e5-small-mlx)
  MLX_EMBEDDING_HOST        bind host (default: 127.0.0.1)
  MLX_EMBEDDING_PORT        bind port (default: 8081)
  MLX_EMBEDDING_MAX_LENGTH  token truncation length (default: 512)
  MLX_EMBEDDING_DIMENSIONS  optional fixed output size (pad/truncate to match)
"""

from __future__ import annotations

import os
import threading
from typing import List, Union

import numpy as np
from fastapi import FastAPI
from pydantic import BaseModel

MODEL_ID = os.environ.get("MLX_EMBEDDING_MODEL", "mlx-community/multilingual-e5-small-mlx")
HOST = os.environ.get("MLX_EMBEDDING_HOST", "127.0.0.1")
PORT = int(os.environ.get("MLX_EMBEDDING_PORT", "8081"))
MAX_LENGTH = int(os.environ.get("MLX_EMBEDDING_MAX_LENGTH", "512"))
TARGET_DIMENSIONS = os.environ.get("MLX_EMBEDDING_DIMENSIONS")

app = FastAPI(title="Matrix MLX Embeddings", version="1.0.0")

_model = None
_tokenizer = None
_load_lock = threading.Lock()
_infer_lock = threading.Lock()


def _ensure_model():
    global _model, _tokenizer
    if _model is not None and _tokenizer is not None:
        return _model, _tokenizer
    with _load_lock:
        if _model is None or _tokenizer is None:
            from mlx_embeddings.utils import load

            model, tokenizer = load(MODEL_ID)
            _model, _tokenizer = model, tokenizer
    return _model, _tokenizer


def _preload_model() -> None:
    try:
        print(f"[mlx-embeddings] preloading {MODEL_ID}...", flush=True)
        _ensure_model()
        print("[mlx-embeddings] model ready", flush=True)
    except Exception as exc:  # keep serving; the request path will surface the error
        print(f"[mlx-embeddings] preload failed: {exc}", flush=True)


@app.on_event("startup")
def _startup_preload() -> None:
    # Downloading/loading weights can take a while; do it in the background so
    # `/health` answers immediately and `start-all.sh` does not block.
    if os.environ.get("MLX_EMBEDDING_PRELOAD", "1") != "0":
        threading.Thread(target=_preload_model, name="mlx-embedding-preload", daemon=True).start()


def _fit_dimensions(vec: np.ndarray, target: int) -> np.ndarray:
    if vec.shape[0] == target:
        return vec
    if vec.shape[0] > target:
        return vec[:target]
    padded = np.zeros(target, dtype=np.float32)
    padded[: vec.shape[0]] = vec
    return padded


def _normalize(matrix: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return matrix / norms


def embed_texts(texts: List[str]) -> tuple[List[List[float]], int]:
    import mlx.core as mx

    model, tokenizer = _ensure_model()
    with _infer_lock:
        inputs = tokenizer.batch_encode_plus(
            texts,
            return_tensors="mlx",
            padding=True,
            truncation=True,
            max_length=MAX_LENGTH,
        )
        outputs = model(inputs["input_ids"], attention_mask=inputs["attention_mask"])

        embeds = getattr(outputs, "text_embeds", None)
        if embeds is None:
            embeds = outputs.last_hidden_state[:, 0, :]
        mx.eval(embeds)

        matrix = np.array(embeds.tolist(), dtype=np.float32)
        attention = np.array(inputs["attention_mask"].tolist())
        token_count = int(attention.sum())

    if TARGET_DIMENSIONS:
        target = int(TARGET_DIMENSIONS)
        matrix = np.stack([_fit_dimensions(row, target) for row in matrix])

    matrix = _normalize(matrix)
    return matrix.tolist(), token_count


class EmbeddingRequest(BaseModel):
    input: Union[str, List[str]]
    model: str | None = None
    dimensions: int | None = None
    encoding_format: str | None = None


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": MODEL_ID,
        "loaded": _model is not None,
    }


@app.get("/v1/models")
def list_models():
    return {
        "object": "list",
        "data": [
            {
                "id": MODEL_ID,
                "object": "model",
                "owned_by": "mlx-embeddings",
            }
        ],
    }


@app.post("/v1/embeddings")
def create_embeddings(req: EmbeddingRequest):
    texts = [req.input] if isinstance(req.input, str) else list(req.input)
    if not texts:
        return {"object": "list", "data": [], "model": MODEL_ID, "usage": {"prompt_tokens": 0, "total_tokens": 0}}

    vectors, token_count = embed_texts(texts)
    return {
        "object": "list",
        "data": [
            {"object": "embedding", "index": i, "embedding": vector}
            for i, vector in enumerate(vectors)
        ],
        "model": MODEL_ID,
        "usage": {"prompt_tokens": token_count, "total_tokens": token_count},
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
