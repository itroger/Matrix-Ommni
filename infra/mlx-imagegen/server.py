"""Local text-to-image / image-edit server backed by mlx-vlm (FLUX 3 Image Klein).

mlx-vlm ships a Python API (`mlx_vlm.models.flux3.pipeline.Flux3Image`) that
consumes the official BFL MLX export layout (mlx-community/flux-3-image-klein-*
repos), so this file wraps it in a small HTTP service the Matrix agent-server
can call. It mirrors the OpenAI-compatible shape of the native MLX Swift servers:
loopback-only, no auth, host-header guard, lazy single-model load, and a
single-flight inference lock.

The model is heavy: `mlx-community/flux-3-image-klein-bf16` needs ~19 GB on
disk (transformer ~11 GB resident in bf16, text encoder ~8 GB evicted after
prompt encoding, VAE ~0.4 GB). It therefore loads lazily on the first request
(set MLX_IMAGE_PRELOAD=1 to load at startup) and must coexist with
the native MLX Swift text server — keep resident weights in mind when both are in use.

Prompts are expanded by the FLUX 3 Klein prompt upsampler (PUP,
`mlx-community/flux-3-image-klein-pup-4bit`, a Qwen3.5-9B VLM fine-tune)
before reaching the image model: short requests become the full scene
caption Klein works best with. The upsampler runs inside mlx-vlm
(`Flux3PromptUpsampler`), which carries BFL's system prompts, decoding
parameters and reference-image preparation. Set MLX_IMAGE_UPSAMPLE=0 to
send prompts as typed, or pass "upsample": false per request. The 4-bit
tier needs ~6.8 GB peak; by default it is unloaded right after upsampling
so the bf16 image model keeps its memory headroom (MLX_IMAGE_PUP_KEEP=1
keeps it resident for faster successive calls).

Environment variables:
  MLX_IMAGE_MODEL            HF repo / local path (default: mlx-community/flux-3-image-klein-bf16)
  MLX_IMAGE_HOST             bind host (default: 127.0.0.1)
  MLX_IMAGE_PORT             bind port (default: 8083)
  MLX_IMAGE_STEPS            default sampling steps (default: 16)
  MLX_IMAGE_MAX_DIMENSION    max width/height in px (default: 2048)
  MLX_IMAGE_OUTPUT_DIR       where PNGs are saved
                             (default: ~/Library/Application Support/matrix-agent/images)
  MLX_IMAGE_PRELOAD          1 loads the model at startup (default: 0, lazy)
  MLX_IMAGE_ALLOWED_HOSTS    comma-separated extra Host header values to accept
                             (loopback hosts are always accepted)
  MLX_IMAGE_MAX_BODY_BYTES   request body size cap (default: 4 MiB)
  MLX_IMAGE_RETURN_BASE64    1 embeds the PNG as base64 `data` in the response
                             so agent tool results can render inline (default: 1)
  MLX_IMAGE_PUP_MODEL        prompt-upsampler repo (default: mlx-community/flux-3-image-klein-pup-4bit)
  MLX_IMAGE_UPSAMPLE         1 upsample prompts before generation/edit (default: 1)
  MLX_IMAGE_PUP_KEEP         1 keeps the upsampler resident between calls (default: 0,
                             unload after each upsampling to free memory for the image model)
  MLX_IMAGE_EVICT_TRANSFORMER 1 unloads the transformer after each generation
                              (default: 0, resident) - trades reload time for peak memory
"""

from __future__ import annotations

import base64
import gc
import os
import re
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, field_validator

# Running this file directly (`python3 server.py`) does not put the repo root on
# sys.path, so import the shared guardrails explicitly.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from infra.common.security import install_guard  # noqa: E402

MODEL_ID = os.environ.get("MLX_IMAGE_MODEL", "mlx-community/flux-3-image-klein-bf16")
PUP_MODEL_ID = os.environ.get("MLX_IMAGE_PUP_MODEL", "mlx-community/flux-3-image-klein-pup-4bit")
UPSAMPLE_DEFAULT = os.environ.get("MLX_IMAGE_UPSAMPLE", "1") == "1"
PUP_KEEP = os.environ.get("MLX_IMAGE_PUP_KEEP", "0") == "1"
# 1 unloads the transformer after each generation so peak memory fits next to
# the MLX Swift text/VLM servers (reload cost per request); 0 keeps it resident.
EVICT_TRANSFORMER = os.environ.get("MLX_IMAGE_EVICT_TRANSFORMER", "0") == "1"
HOST = os.environ.get("MLX_IMAGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("MLX_IMAGE_PORT", "8083"))
DEFAULT_STEPS = int(os.environ.get("MLX_IMAGE_STEPS", "16"))
MAX_DIMENSION = int(os.environ.get("MLX_IMAGE_MAX_DIMENSION", "2048"))
OUTPUT_DIR = Path(
    os.environ.get(
        "MLX_IMAGE_OUTPUT_DIR",
        Path.home() / "Library" / "Application Support" / "matrix-agent" / "images",
    )
).expanduser()
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
THUMBS_DIR = OUTPUT_DIR / "thumbs"
THUMBS_DIR.mkdir(parents=True, exist_ok=True)
THUMB_MAX_EDGE = int(os.environ.get("MLX_IMAGE_THUMB_MAX_EDGE", "384"))

# This server binds to loopback by default and has no auth; DNS rebinding or a
# misconfigured proxy could otherwise route external traffic to it. Only
# requests whose Host header is a loopback address (or explicitly allowlisted)
# are accepted.
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
_EXTRA_ALLOWED_HOSTS = {
    h.strip().lower()
    for h in os.environ.get("MLX_IMAGE_ALLOWED_HOSTS", "").split(",")
    if h.strip()
}
ALLOWED_HOSTS = _LOOPBACK_HOSTS | _EXTRA_ALLOWED_HOSTS
MAX_BODY_BYTES = int(os.environ.get("MLX_IMAGE_MAX_BODY_BYTES", str(4 * 1024 * 1024)))
RETURN_BASE64 = os.environ.get("MLX_IMAGE_RETURN_BASE64", "1") == "1"
MAX_PROMPT_CHARS = 20_000
MAX_REFERENCE_IMAGES = 10
MAX_REFERENCE_FILE_BYTES = int(os.environ.get("MLX_IMAGE_MAX_REF_BYTES", str(50 * 1024 * 1024)))
MAX_IMAGE_PIXELS = int(os.environ.get("MLX_IMAGE_MAX_PIXELS", str(64_000_000)))
_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}
_SAFE_FILENAME = re.compile(r"^[A-Za-z0-9_.-]+$")
_SENSITIVE_DIR_NAMES = {
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    "Keychains",
}
_SENSITIVE_FILE_PREFIXES = (".env", "id_")
_SENSITIVE_FILE_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".p8", ".kdbx")

@asynccontextmanager
async def lifespan(_app: FastAPI):
    _startup_preload()
    yield


app = FastAPI(title="Matrix MLX Image Generation", version="1.0.0", lifespan=lifespan)
install_guard(app, allowed_hosts=ALLOWED_HOSTS, max_body_bytes=MAX_BODY_BYTES)

_flux3 = None  # Flux3Image (mlx-vlm), lazy
_pup = None  # Flux3PromptUpsampler (lazy)
_load_lock = threading.Lock()
# Single-flight generation lock: MLX generation saturates the GPU for tens of
# seconds per image, so concurrent requests are serialized instead of racing
# for unified memory.
_infer_lock = threading.Lock()
_busy: dict = {"active": False, "prompt": None, "since": None}


class PromptUpsamplerUnavailable(RuntimeError):
    """Raised when the PUP model cannot be loaded or run."""


def _ensure_pup():
    """Lazily loads the FLUX 3 Klein prompt upsampler (PUP).

    `Flux3PromptUpsampler` (mlx-vlm) bundles BFL's system prompts, the
    official decoding parameters (greedy, presence penalty 1.5 for t2i / 0
    for edits, enable_thinking=False, <=3584 tokens), bounding-box planning
    and reference-image preparation, so this stays a thin lifecycle wrapper.
    """
    global _pup
    if _pup is not None:
        return _pup
    with _load_lock:
        if _pup is None:
            try:
                from mlx_vlm.models.flux3.upsampler import Flux3PromptUpsampler
            except ImportError as exc:
                raise PromptUpsamplerUnavailable(
                    f"mlx-vlm is required for prompt upsampling: {exc}. "
                    "Install with: uv sync --project infra --extra imagegen"
                ) from exc
            print(f"[mlx-imagegen] loading PUP {PUP_MODEL_ID}...", flush=True)
            started = time.monotonic()
            upsampler = Flux3PromptUpsampler(model=PUP_MODEL_ID, evict_model=False)
            try:
                # Load eagerly here so download / conversion errors surface as
                # PromptUpsamplerUnavailable instead of mid-generation.
                upsampler._load()
            except Exception as exc:
                raise PromptUpsamplerUnavailable(
                    f"failed to load prompt upsampler {PUP_MODEL_ID}: {exc}"
                ) from exc
            _pup = upsampler
            print(
                f"[mlx-imagegen] PUP ready in {time.monotonic() - started:.1f}s",
                flush=True,
            )
    return _pup


def _run_pup(prompt: str, image_paths: List[Path]) -> str:
    """Expands one request into the full caption Klein works best with.

    Unless MLX_IMAGE_PUP_KEEP=1, the upsampler is unloaded afterwards: the
    4-bit tier still peaks at ~6.8 GB of unified memory, which the bf16
    image model would otherwise have to fight for.
    """
    pup = _ensure_pup()
    try:
        if image_paths:
            from PIL import Image

            Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
            images = []
            try:
                for p in image_paths:
                    if p.stat().st_size > MAX_REFERENCE_FILE_BYTES:
                        raise ValueError(f"reference image exceeds {MAX_REFERENCE_FILE_BYTES} bytes: {p}")
                    images.append(Image.open(str(p)))
                return pup(prompt, images)
            finally:
                for image in images:
                    image.close()
        return pup(prompt)
    except PromptUpsamplerUnavailable:
        raise
    except Exception as exc:
        raise PromptUpsamplerUnavailable(f"prompt upsampling failed: {exc}") from exc
    finally:
        if not PUP_KEEP:
            pup.unload()



def _ensure_image_model():
    """Lazily loads the FLUX 3 Image Klein pipeline (mlx-vlm).

    The pipeline reads the official BFL MLX export layout directly; the
    transformer / VAE stay resident after the first generation, while the
    text encoder is evicted after each prompt encoding to leave headroom for
    the resident transformer.
    """
    global _flux3
    if _flux3 is not None:
        return _flux3
    with _load_lock:
        if _flux3 is None:
            from mlx_vlm.models.flux3.pipeline import Flux3Image

            print(f"[mlx-imagegen] loading {MODEL_ID}...", flush=True)
            started = time.monotonic()
            # upsample_prompt=False: this server manages the PUP upsampler
            # itself (MLX_IMAGE_UPSAMPLE / per-request "upsample") so callers
            # keep control and get the final prompt echoed back.
            _flux3 = Flux3Image.from_pretrained(
                MODEL_ID,
                upsample_prompt=False,
                evict_transformer=EVICT_TRANSFORMER,
            )
            print(
                f"[mlx-imagegen] model ready in {time.monotonic() - started:.1f}s",
                flush=True,
            )
    return _flux3


def _preload_model() -> None:
    try:
        _ensure_image_model()
    except Exception as exc:  # keep serving; the request path will surface the error
        print(f"[mlx-imagegen] preload failed: {exc}", flush=True)


def _startup_preload() -> None:
    if os.environ.get("MLX_IMAGE_PRELOAD", "0") == "1":
        threading.Thread(target=_preload_model, name="mlx-imagegen-preload", daemon=True).start()


def _validate_size(width: int, height: int) -> None:
    # FLUX requires multiples of 16; cap the canvas so a single request cannot
    # pin tens of GB of unified memory for the VAE decode.
    for name, value in (("width", width), ("height", height)):
        if value <= 0 or value % 16 != 0:
            raise HTTPException(status_code=400, detail=f"{name} must be a positive multiple of 16")
        if value > MAX_DIMENSION:
            raise HTTPException(status_code=400, detail=f"{name} must be <= {MAX_DIMENSION}")


def _validate_steps(steps: int) -> int:
    if steps < 1 or steps > 50:
        raise HTTPException(status_code=400, detail="steps must be between 1 and 50")
    return steps


def _validate_prompt(prompt: str) -> str:
    prompt = prompt.strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="prompt must not be empty")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise HTTPException(status_code=400, detail=f"prompt exceeds {MAX_PROMPT_CHARS} chars")
    return prompt


def _allowed_reference_roots() -> List[Path]:
    raw_roots = os.environ.get("OMNI_WORKSPACE_ROOTS", "").strip()
    roots: List[Path] = []
    if raw_roots:
        for entry in raw_roots.split(","):
            entry = entry.strip()
            if entry:
                roots.append(Path(entry).expanduser().resolve())
    else:
        roots.append(Path.home().resolve())
    roots.append(OUTPUT_DIR.resolve())
    return roots


def _is_sensitive_path(path: Path) -> bool:
    for part in path.parts:
        if part in _SENSITIVE_DIR_NAMES or part.lower().startswith(".env"):
            return True
    name = path.name.lower()
    if any(name.startswith(prefix) for prefix in _SENSITIVE_FILE_PREFIXES):
        return True
    if any(name.endswith(suffix) for suffix in _SENSITIVE_FILE_SUFFIXES):
        return True
    return False


def _validate_reference_paths(image_paths: List[str]) -> List[Path]:
    if not image_paths:
        raise HTTPException(status_code=400, detail="image_paths must not be empty")
    if len(image_paths) > MAX_REFERENCE_IMAGES:
        raise HTTPException(
            status_code=400,
            detail=f"at most {MAX_REFERENCE_IMAGES} reference images are supported",
        )
    allowed_roots = _allowed_reference_roots()
    try:
        from PIL import Image, UnidentifiedImageError
    except ImportError:
        Image = None
        UnidentifiedImageError = OSError
    if Image is not None:
        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

    resolved = []
    for raw in image_paths:
        try:
            path = Path(raw).expanduser().resolve(strict=True)
        except (OSError, RuntimeError):
            raise HTTPException(status_code=400, detail=f"reference image not found: {raw}")
        if not any(path.is_relative_to(root) for root in allowed_roots):
            raise HTTPException(
                status_code=403,
                detail=f"reference image path is outside allowed roots: {raw}",
            )
        if _is_sensitive_path(path):
            raise HTTPException(
                status_code=403,
                detail=f"reference image path is not allowed: {raw}",
            )
        if not path.is_file():
            raise HTTPException(status_code=400, detail=f"reference image not found: {raw}")
        if path.suffix.lower() not in _IMAGE_SUFFIXES:
            raise HTTPException(status_code=400, detail=f"unsupported image type: {path.suffix}")
        try:
            size_bytes = path.stat().st_size
        except OSError:
            raise HTTPException(status_code=400, detail=f"reference image not readable: {raw}")
        if size_bytes > MAX_REFERENCE_FILE_BYTES:
            raise HTTPException(
                status_code=400,
                detail=f"reference image exceeds {MAX_REFERENCE_FILE_BYTES} bytes: {raw}",
            )
        if Image is not None:
            try:
                with Image.open(str(path)) as img:
                    w, h = img.size
                    if w * h > MAX_IMAGE_PIXELS:
                        raise HTTPException(
                            status_code=400,
                            detail=f"reference image exceeds {MAX_IMAGE_PIXELS} pixels: {raw}",
                        )
            except Image.DecompressionBombError:
                raise HTTPException(
                    status_code=400,
                    detail=f"reference image exceeds pixel limit ({MAX_IMAGE_PIXELS}): {raw}",
                )
            except (UnidentifiedImageError, OSError):
                raise HTTPException(
                    status_code=400,
                    detail=f"invalid reference image: {raw}",
                )
        resolved.append(path)
    return resolved


def _ensure_thumbnail(src_path: Path, filename: str) -> Optional[Path]:
    """Creates a bounded-size thumbnail under THUMBS_DIR for fast inline preview."""
    thumb_path = THUMBS_DIR / filename
    if thumb_path.is_file():
        return thumb_path
    try:
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
        with Image.open(str(src_path)) as img:
            copy = img.copy()
            copy.thumbnail((THUMB_MAX_EDGE, THUMB_MAX_EDGE))
            copy.save(str(thumb_path), format="PNG", optimize=True)
        return thumb_path
    except Exception:
        return None


def _save_result(
    image,
    prompt: str,
    generation_time: Optional[float] = None,
    return_base64: Optional[bool] = None,
) -> dict:
    """Persists a generated PIL image (plus thumbnail) and builds the API response."""
    filename = "{}_{}_{}.png".format(
        datetime.now().strftime("%Y%m%d_%H%M%S"),
        uuid.uuid4().hex[:8],
        "img",
    )
    out_path = OUTPUT_DIR / filename
    image.save(str(out_path))
    _ensure_thumbnail(out_path, filename)
    width, height = image.size
    rounded_time = round(generation_time, 3) if generation_time is not None else None
    payload = {
        "kind": "image",
        "assetId": filename,
        "mimeType": "image/png",
        "filename": filename,
        "path": str(out_path),
        "url": f"/images/{filename}",
        "thumbnailUrl": f"/images/{filename}/thumb",
        "width": width,
        "height": height,
        "prompt": prompt,
        "generation_time": rounded_time,
    }
    include_base64 = RETURN_BASE64 if return_base64 is None else return_base64
    if include_base64:
        # Inline base64 compatibility path; callers migrating to asset
        # references can pass return_base64=false or set MLX_IMAGE_RETURN_BASE64=0.
        payload["data"] = base64.b64encode(out_path.read_bytes()).decode("ascii")
    return payload


def _run_generation(prompt: str, generate) -> dict:
    """Runs one generation under the single-flight lock and returns the
    response payload. `generate` loads the model itself and must be safe to
    call while holding the lock."""
    with _infer_lock:
        _busy.update(active=True, prompt=prompt[:200], since=time.time())
        try:
            return generate()
        finally:
            _busy.update(active=False, prompt=None, since=None)


class GenerationRequest(BaseModel):
    prompt: str
    width: int = 1024
    height: int = 1024
    steps: Optional[int] = None
    # None means "pick a fresh random seed per request" (the service uses a time-based
    # seed when none is given, so each call varies).
    seed: Optional[int] = None
    # None falls back to MLX_IMAGE_UPSAMPLE (default on): expand the prompt
    # with the PUP model before it reaches FLUX 3 Image Klein. True forces
    # upsampling (failures return 503), false sends the prompt as typed.
    upsample: Optional[bool] = None
    return_base64: Optional[bool] = None

    @field_validator("prompt")
    @classmethod
    def validate_prompt(cls, value):
        if not isinstance(value, str):
            raise ValueError("prompt must be a string")
        return value


class EditRequest(GenerationRequest):
    image_paths: List[str]
    width: Optional[int] = None
    height: Optional[int] = None

    @field_validator("image_paths")
    @classmethod
    def validate_image_paths(cls, value):
        if not isinstance(value, list) or not value:
            raise ValueError("image_paths must be a non-empty list")
        return value


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": MODEL_ID,
        "loaded": _flux3 is not None and _flux3.transformer is not None,
        # Transformer eviction can leave the encoder and VAE in unified memory.
        "resident": _flux3 is not None or _pup is not None,
        "upsample": UPSAMPLE_DEFAULT,
        "pup_model": PUP_MODEL_ID if UPSAMPLE_DEFAULT else None,
        "pup_loaded": _pup is not None and getattr(_pup, "model", None) is not None,
        "busy": _busy["active"],
        "busy_prompt": _busy["prompt"],
    }


@app.post("/unload")
def unload_models():
    """Unloads resident FLUX 3 Klein and PUP weights to reclaim Apple Silicon unified memory."""
    global _flux3, _pup
    with _infer_lock:
        with _load_lock:
            unloaded_flux = _flux3 is not None
            unloaded_pup = _pup is not None
            if _pup is not None and hasattr(_pup, "unload"):
                try:
                    _pup.unload()
                except Exception:
                    pass
            _pup = None
            _flux3 = None
    if unloaded_flux or unloaded_pup:
        gc.collect()
        try:
            import mlx.core as mx

            if hasattr(mx, "clear_cache"):
                mx.clear_cache()
        except Exception:
            pass
    return {
        "status": "ok",
        "unloaded_flux": unloaded_flux,
        "unloaded_pup": unloaded_pup,
        "loaded": False,
        "pup_loaded": False,
    }


@app.get("/images/{filename}")
def get_image(filename: str):
    # Only serve files this server wrote: reject anything that is not a plain
    # safe filename (no traversal, no subdirectories).
    if not _SAFE_FILENAME.match(filename) or not filename.endswith(".png"):
        raise HTTPException(status_code=400, detail="invalid filename")
    path = OUTPUT_DIR / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="image not found")
    return FileResponse(path, media_type="image/png")


@app.get("/images/{filename}/thumb")
def get_image_thumb(filename: str):
    if not _SAFE_FILENAME.match(filename) or not filename.endswith(".png"):
        raise HTTPException(status_code=400, detail="invalid filename")
    src_path = OUTPUT_DIR / filename
    if not src_path.is_file():
        raise HTTPException(status_code=404, detail="image not found")
    thumb_path = _ensure_thumbnail(src_path, filename) or src_path
    return FileResponse(thumb_path, media_type="image/png")


class UpsampleRequest(BaseModel):
    prompt: str
    # Optional references switch the upsampler to its editing (i2i) system
    # prompt; the caption then describes the edit grounded in the images.
    image_paths: List[str] = []

    @field_validator("prompt")
    @classmethod
    def validate_prompt(cls, value):
        if not isinstance(value, str):
            raise ValueError("prompt must be a string")
        return value


@app.post("/v1/images/upsample")
def upsample_prompt(req: UpsampleRequest):
    """Expands a short request into the full FLUX 3 Klein caption, standalone.

    Useful for previewing what the image model will receive, or for caching
    captions: the same output feeds `/v1/images/generations` with
    "upsample": false.
    """
    prompt = _validate_prompt(req.prompt)
    references = _validate_reference_paths(req.image_paths) if req.image_paths else []
    with _infer_lock:
        _busy.update(active=True, prompt=prompt[:200], since=time.time())
        try:
            caption = _run_pup(prompt, references)
        except PromptUpsamplerUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        finally:
            _busy.update(active=False, prompt=None, since=None)
    return {
        "model": PUP_MODEL_ID,
        "image_model": MODEL_ID,
        "prompt": prompt,
        "caption": caption,
    }


@app.post("/v1/images/generations")
def create_image(req: GenerationRequest):
    prompt = _validate_prompt(req.prompt)
    width = req.width
    height = req.height
    _validate_size(width, height)
    steps = _validate_steps(req.steps if req.steps is not None else DEFAULT_STEPS)
    seed = req.seed if req.seed is not None else int.from_bytes(os.urandom(4), "big")
    upsample_enabled = UPSAMPLE_DEFAULT if req.upsample is None else req.upsample

    def generate():
        flux3 = _ensure_image_model()
        final_prompt = prompt
        if upsample_enabled:
            try:
                final_prompt = _run_pup(prompt, [])
            except PromptUpsamplerUnavailable as exc:
                raise HTTPException(
                    status_code=503,
                    detail=f"{exc} (send \"upsample\": false to generate with the raw prompt)",
                )
        started = time.perf_counter()
        image = flux3.generate(
            prompt=final_prompt,
            seed=seed,
            steps=steps,
            width=width,
            height=height,
        )
        elapsed = time.perf_counter() - started
        payload = _save_result(
            image,
            prompt,
            generation_time=elapsed,
            return_base64=req.return_base64,
        )
        payload["final_prompt"] = final_prompt
        payload["upsampled"] = upsample_enabled
        return payload

    payload = _run_generation(prompt, generate)
    return {"model": MODEL_ID, "data": [payload]}


@app.post("/v1/images/edits")
def edit_image(req: EditRequest):
    prompt = _validate_prompt(req.prompt)
    references = _validate_reference_paths(req.image_paths)
    steps = _validate_steps(req.steps if req.steps is not None else DEFAULT_STEPS)
    seed = req.seed if req.seed is not None else int.from_bytes(os.urandom(4), "big")
    upsample_enabled = UPSAMPLE_DEFAULT if req.upsample is None else req.upsample
    # FLUX 3 edits default the canvas to the first reference's crop; the
    # request may still override it, but width and height must be set
    # together (the pipeline derives the other axis otherwise).
    width = req.width
    height = req.height
    if width is not None or height is not None:
        if width is None or height is None:
            raise HTTPException(
                status_code=400,
                detail="width and height must be set together for edits",
            )
        _validate_size(width, height)

    def generate():
        flux3 = _ensure_image_model()
        final_prompt = prompt
        if upsample_enabled:
            try:
                # The upsampler sees the references too, so its i2i prompt can
                # ground the editing instruction in what is actually visible.
                final_prompt = _run_pup(prompt, references)
            except PromptUpsamplerUnavailable as exc:
                raise HTTPException(
                    status_code=503,
                    detail=f"{exc} (send \"upsample\": false to edit with the raw prompt)",
                )
        kwargs = {
            "seed": seed,
            "steps": steps,
        }
        if width is not None:
            kwargs["width"] = width
            kwargs["height"] = height
        started = time.perf_counter()
        image = flux3.edit(
            final_prompt,
            [str(p) for p in references],
            **kwargs,
        )
        elapsed = time.perf_counter() - started
        payload = _save_result(
            image,
            prompt,
            generation_time=elapsed,
            return_base64=req.return_base64,
        )
        payload["final_prompt"] = final_prompt
        payload["upsampled"] = upsample_enabled
        return payload

    payload = _run_generation(prompt, generate)
    return {"model": MODEL_ID, "data": [payload]}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
