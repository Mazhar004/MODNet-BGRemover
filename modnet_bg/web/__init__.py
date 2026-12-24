"""Flask application factory.

The native server and tests use create_app() for lazy model loading.
Docker runs create_ready_app() to prepare inference before accepting traffic.
"""

from __future__ import annotations

import logging
import os
import threading

from flask import Flask, jsonify, request

from ..config import Settings, load_settings
from ..errors import (
    BGRemoverError,
    CorruptMediaError,
    JobNotFoundError,
    MediaTooLargeError,
    UnsupportedMediaError,
)
from ..jobs import JobRegistry
from ..pipeline import Pipeline

logger = logging.getLogger(__name__)


def create_ready_app() -> Flask:
    """Docker worker startup. Do not serve traffic with an unusable model."""
    app = create_app()
    app.extensions["modnet"]["pipeline"].resolve_engine("auto")
    return app


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> Flask:
    settings = settings or load_settings()
    app = Flask(__name__)
    app.config.update(
        SECRET_KEY=settings.secret_key,
        MAX_CONTENT_LENGTH=settings.max_upload_bytes,
        MAX_FORM_PARTS=8,
        SESSION_COOKIE_NAME="modnet_session",
        SESSION_COOKIE_SAMESITE="Strict",
        TRUSTED_HOSTS=os.getenv("MODNET_TRUSTED_HOSTS", "localhost,127.0.0.1,[::1]").split(","),
    )

    app.extensions["modnet"] = {
        "settings": settings,
        # Reserve capacity before multipart decoding. The executor alone has
        # an unbounded queue, and a queued image can hold a full RGB background.
        "slots": threading.BoundedSemaphore(settings.max_workers + 2),
        "archives": threading.BoundedSemaphore(1),
        "browser_weights": {},
        "export_lock": threading.Lock(),
        "pipeline": pipeline or Pipeline(settings),
        "registry": JobRegistry(
            max_workers=settings.max_workers, ttl_seconds=settings.job_ttl_seconds
        ),
    }

    from .routes import api, pages

    app.register_blueprint(pages)
    app.register_blueprint(api, url_prefix="/api")

    from .realtime import register_realtime

    register_realtime(app)

    @app.before_request
    def check_origin():
        # Flask checks Host before routing. Check browser origins separately,
        # including WebSocket upgrades, which are not protected by CORS.
        if (
            request.method not in {"GET", "HEAD", "OPTIONS"}
            or request.path == "/ws/realtime"
            or request.endpoint == "api.model"
        ):
            origin = request.headers.get("Origin")
            if request.headers.get("Sec-Fetch-Site") == "cross-site" or (
                origin is not None and origin != request.host_url.rstrip("/")
            ):
                return jsonify(error="Only same-origin requests are allowed."), 403
        if request.path.startswith("/api/jobs"):
            app.extensions["modnet"]["registry"].reap()

    @app.after_request
    def security_headers(response):
        response.headers.update(
            {
                "Content-Security-Policy": (
                    "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; "
                    "connect-src 'self' blob:; worker-src 'self'; "
                    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"
                ),
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
                "Referrer-Policy": "no-referrer",
                "Cross-Origin-Resource-Policy": "same-origin",
                "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
            }
        )
        if request.endpoint not in {"static", "api.model"}:
            response.headers["Cache-Control"] = "private, no-store"
        return response

    _register_error_handlers(app)
    return app


def _register_error_handlers(app: Flask) -> None:
    # Imported here rather than at module scope: routes imports from this
    # module, so a top-level import would be circular.
    from .routes import BadRequest

    status_for: tuple[tuple[type[BGRemoverError], int], ...] = (
        (BadRequest, 400),
        (UnsupportedMediaError, 415),
        (MediaTooLargeError, 413),
        (CorruptMediaError, 422),
        (JobNotFoundError, 404),
    )

    @app.errorhandler(BGRemoverError)
    def _domain_error(exc: BGRemoverError):
        status = next((code for cls, code in status_for if isinstance(exc, cls)), 400)
        return jsonify(error=str(exc)), status

    @app.errorhandler(404)
    def _not_found(_exc):
        return jsonify(error="Not found."), 404

    @app.errorhandler(413)
    def _too_large(_exc):
        limit = app.extensions["modnet"]["settings"].max_upload_bytes // (1024 * 1024)
        return jsonify(error=f"Upload exceeds the {limit}MB limit."), 413

    @app.errorhandler(500)
    def _server_error(exc):
        logger.exception("Unhandled error", exc_info=exc)
        return jsonify(error="Something went wrong on our side."), 500
