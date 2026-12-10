"""Minimal OpenAI-compatible embedding server backed by mlx-embeddings.

mlx-embeddings only ships a Python API, so this file wraps it in the
`POST /v1/embeddings` shape the Matrix agent-server expects. It is intentionally
small and dependency-light (fastapi + uvicorn + mlx-embeddings).

Environment variables:
  MLX_EMBEDDING_MODEL       HF repo / local path (default: embeddinggemma-2-8bit)
  MLX_EMBEDDING_HOST        bind host (default: 127.0.0.1)
  MLX_EMBEDDING_PORT        bind port (default: 8081)
  MLX_EMBEDDING_MAX_LENGTH  token truncation length (default: 512)
  MLX_EMBEDDING_DIMENSIONS  optional fixed output size (pad/truncate to match)
  MLX_EMBEDDING_ALLOWED_HOSTS
                            comma-separated extra Host header values to accept
                            (loopback hosts are always accepted)
  MLX_EMBEDDING_MAX_BODY_BYTES
                            request body size cap (default: 2 MiB)
  MLX_EMBEDDING_MAX_INPUTS  max texts per request (default: 64)
"""

from __future__ import annotations

import os
import threading
from contextlib import asynccontextmanager
from typing import List, Union

import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, field_validator

MODEL_ID = os.environ.get("MLX_EMBEDDING_MODEL", "mlx-community/embeddinggemma-2-8bit")
HOST = os.environ.get("MLX_EMBEDDING_HOST", "127.0.0.1")
PORT = int(os.environ.get("MLX_EMBEDDING_PORT", "8081"))
MAX_LENGTH = int(os.environ.get("MLX_EMBEDDING_MAX_LENGTH", "512"))
TARGET_DIMENSIONS = os.environ.get("MLX_EMBEDDING_DIMENSIONS")

# This server binds to loopback by default and has no auth; DNS rebinding or a
# misconfigured proxy could otherwise route external traffic to it. Only
# requests whose Host header is a loopback address (or explicitly allowlisted)
# are accepted.
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
_EXTRA_ALLOWED_HOSTS = {
    h.strip().lower()
    for h in os.environ.get("MLX_EMBEDDING_ALLOWED_HOSTS", "").split(",")
    if h.strip()
}
ALLOWED_HOSTS = _LOOPBACK_HOSTS | _EXTRA_ALLOWED_HOSTS
MAX_BODY_BYTES = int(os.environ.get("MLX_EMBEDDING_MAX_BODY_BYTES", str(2 * 1024 * 1024)))
MAX_INPUTS = int(os.environ.get("MLX_EMBEDDING_MAX_INPUTS", "64"))
MAX_TEXT_CHARS = 200_000

@asynccontextmanager
async def lifespan(_app: FastAPI):
    _startup_preload()
    yield


app = FastAPI(title="Matrix MLX Embeddings", version="1.0.0", lifespan=lifespan)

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


def _startup_preload() -> None:
    # Downloading/loading weights can take a while; do it in the background so
    # `/health` answers immediately and `start-all.sh` does not block.
    if os.environ.get("MLX_EMBEDDING_PRELOAD", "1") != "0":
        threading.Thread(target=_preload_model, name="mlx-embedding-preload", daemon=True).start()


def _host_without_port(host: str) -> str:
    """Strips `:port` from a Host header, keeping IPv6 brackets intact."""
    host = host.strip().lower()
    if host.startswith("["):
        return host.split("]", 1)[0] + "]"
    return host.rsplit(":", 1)[0] if ":" in host else host


@app.middleware("http")
async def guard_request(request: Request, call_next):
    # Host check: reject DNS-rebinding / non-loopback origins. This server is
    # unauthenticated and should never be reachable via a public hostname.
    host = _host_without_port(request.headers.get("host") or "")
    if host not in ALLOWED_HOSTS:
        return JSONResponse(
            status_code=421,
            content={"error": f"host {host!r} is not allowed"},
        )

    # Body size check: reject declared oversized bodies up front so a rogue
    # client cannot exhaust memory before validation runs.
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            declared = int(content_length)
        except ValueError:
            return JSONResponse(status_code=400, content={"error": "invalid content-length"})
        if declared > MAX_BODY_BYTES:
            return JSONResponse(
                status_code=413,
                content={"error": f"request body exceeds {MAX_BODY_BYTES} bytes"},
            )

    # Also enforce MAX_BODY_BYTES on the actual streamed body so chunked
    # Transfer-Encoding requests without Content-Length cannot bypass the cap.
    if request.method in ("POST", "PUT", "PATCH"):
        chunks: list[bytes] = []
        total_bytes = 0
        async for chunk in request.stream():
            total_bytes += len(chunk)
            if total_bytes > MAX_BODY_BYTES:
                return JSONResponse(
                    status_code=413,
                    content={"error": f"request body exceeds {MAX_BODY_BYTES} bytes"},
                )
            chunks.append(chunk)
        request._body = b"".join(chunks)

    return await call_next(request)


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


def embed_texts(texts: List[str], dimensions: int | None = None) -> tuple[List[List[float]], int]:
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

    if dimensions is not None:
        native_dim = matrix.shape[1]
        if dimensions <= 0 or dimensions > native_dim:
            raise HTTPException(
                status_code=400,
                detail=f"dimensions must be between 1 and {native_dim}",
            )
        if dimensions < native_dim:
            matrix = matrix[:, :dimensions]

    matrix = _normalize(matrix)
    return matrix.tolist(), token_count


class EmbeddingRequest(BaseModel):
    input: Union[str, List[str]]
    model: str | None = None
    dimensions: int | None = None
    encoding_format: str | None = None

    @field_validator("input")
    @classmethod
    def validate_input(cls, value):
        # Backstop for chunked bodies that skipped the Content-Length check:
        # cap both the number of texts and their total size.
        texts = [value] if isinstance(value, str) else value
        if len(texts) > MAX_INPUTS:
            raise ValueError(f"too many inputs: {len(texts)} > {MAX_INPUTS}")
        total_chars = sum(len(t) if isinstance(t, str) else 0 for t in texts)
        if total_chars > MAX_INPUTS * MAX_TEXT_CHARS:
            raise ValueError("input texts exceed the total size limit")
        if any(not isinstance(t, str) for t in texts):
            raise ValueError("every input item must be a string")
        return value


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
    if req.dimensions is not None and req.dimensions <= 0:
        raise HTTPException(status_code=400, detail="dimensions must be a positive integer")
    texts = [req.input] if isinstance(req.input, str) else list(req.input)
    if not texts:
        return {"object": "list", "data": [], "model": MODEL_ID, "usage": {"prompt_tokens": 0, "total_tokens": 0}}

    vectors, token_count = embed_texts(texts, dimensions=req.dimensions)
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
