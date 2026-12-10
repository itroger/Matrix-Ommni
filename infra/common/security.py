"""Shared ASGI guardrails for the bundled loopback-only MLX services.

Both `infra/mlx-embeddings/server.py` and `infra/mlx-imagegen/server.py` bind to
loopback and have no authentication, so they need the same two protections:

* a Host allowlist (Starlette's `TrustedHostMiddleware`) against DNS rebinding;
* a request-body cap that also covers chunked bodies without `Content-Length`.

The body cap is implemented as a pure ASGI middleware: it wraps `receive` and
counts bytes as the application reads them, so it never touches Starlette's
private `Request._body` attribute and never buffers a second copy of the body.
"""

from __future__ import annotations

import json
from typing import Iterable

from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_BODY_METHODS = frozenset({"POST", "PUT", "PATCH"})


class _BodyTooLarge(Exception):
    """Raised internally when the streamed request body exceeds the cap."""


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return None


async def _send_json(
    send: Send, status_code: int, payload: dict[str, str]
) -> None:
    body = json.dumps(payload).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": status_code,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


class BodySizeLimitMiddleware:
    """Rejects oversized request bodies without pre-reading them.

    The wrapped application consumes the body normally; this middleware only
    observes the chunks flowing through `receive` and aborts once the total
    exceeds `max_body_bytes`.
    """

    def __init__(self, app: ASGIApp, max_body_bytes: int) -> None:
        self.app = app
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope.get("method") not in _BODY_METHODS:
            await self.app(scope, receive, send)
            return

        declared = _header(scope, b"content-length")
        if declared is not None:
            try:
                declared_bytes = int(declared)
            except ValueError:
                await _send_json(send, 400, {"error": "invalid content-length"})
                return
            if declared_bytes > self.max_body_bytes:
                await _send_json(
                    send,
                    413,
                    {"error": f"request body exceeds {self.max_body_bytes} bytes"},
                )
                return

        total = 0
        response_started = False

        async def limited_receive() -> Message:
            nonlocal total
            message = await receive()
            if message["type"] == "http.request":
                total += len(message.get("body", b""))
                if total > self.max_body_bytes:
                    raise _BodyTooLarge
            return message

        async def tracked_send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracked_send)
        except _BodyTooLarge:
            if not response_started:
                await _send_json(
                    send,
                    413,
                    {"error": f"request body exceeds {self.max_body_bytes} bytes"},
                )


def install_guard(
    app,
    *,
    allowed_hosts: Iterable[str],
    max_body_bytes: int,
) -> None:
    """Installs the shared Host allowlist and body cap on a FastAPI app."""

    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=sorted({host for host in allowed_hosts if host}),
    )
    app.add_middleware(BodySizeLimitMiddleware, max_body_bytes=max_body_bytes)
